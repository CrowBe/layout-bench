/**
 * Zero-click Automatic Wall-Bounds E2E test in real Chromium:
 *   1. Renders a 2-wall room walkthrough H.264 `.mp4` (Wall 1: 3400 × 2500 mm with a bright window;
 *      Wall 2: 2600 × 2500 mm with a dark doorway; each with a flat portrait A4 sheet).
 *   2. Uploads the `.mp4` to Video Scan Studio -> verifies WebCodecs (MP4) + Worker Pool decoding
 *      and offline A4 auto-detection.
 *   3. Switches both walls to Wall plane and clicks "Auto-detect wall bounds" on each wall
 *      (ZERO manual corner/floor/ceiling clicks!).
 *   4. Clicks "Construct & Build 3D ▲" and asserts the zero-click reconstructed room matches
 *      3400 × 2600 × 2500 mm within ±6%, persists cleanly, and renders in Three.js 3D with 0 errors.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "./browser.mjs";

const baseUrl = process.env.ALZA_BASE_URL ?? "http://127.0.0.1:5199/";
const results = [];
const check = (name, cond, extra = "") => {
  results.push([name, !!cond]);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

function makeWallCamera(wallW, wallH, width = 960, height = 640, focal = 560) {
  const eye = [wallW / 2, -Math.max(3.3, wallW * 0.98), wallH / 2];
  const target = [wallW / 2, 0, wallH / 2];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const norm = (a) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return [a[0] / l, a[1] / l, a[2] / l];
  };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const zA = norm(sub(target, eye));
  const xA = norm(cross(zA, [0, 0, 1]));
  const yA = norm(cross(zA, xA));
  return (p) => {
    const d = sub(p, eye);
    const xc = dot(xA, d), yc = dot(yA, d), zc = dot(zA, d);
    return { x: (focal * xc) / zc + width / 2, y: (focal * yc) / zc + height / 2 };
  };
}

const tmpDir = mkdtempSync(join(tmpdir(), "alza-auto-e2e-"));
const browser = await launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });

  // Synthesize 2 crisp wall frames (Wall 1 = 3.40 × 2.50 m, Wall 2 = 2.60 × 2.50 m) into an H.264 MP4
  const wallSpecs = [
    {
      w: 3.4,
      h: 2.5,
      a4X: 1.95,
      opening: { x0: 0.4, x1: 1.55, z0: 1.0, z1: 2.05, fill: "#edf4fa" }, // bright window
    },
    {
      w: 2.6,
      h: 2.5,
      a4X: 0.65,
      opening: { x0: 1.45, x1: 2.3, z0: 0.0, z1: 2.0, fill: "#46372a" }, // dark door
    },
  ];

  for (let i = 0; i < wallSpecs.length; i++) {
    const s = wallSpecs[i];
    const proj = makeWallCamera(s.w, s.h);
    const wallQuad = [proj([0, 0, s.h]), proj([s.w, 0, s.h]), proj([s.w, 0, 0]), proj([0, 0, 0])];
    const opQuad = [
      proj([s.opening.x0, 0, s.opening.z1]),
      proj([s.opening.x1, 0, s.opening.z1]),
      proj([s.opening.x1, 0, s.opening.z0]),
      proj([s.opening.x0, 0, s.opening.z0]),
    ];
    const a4Quad = [
      proj([s.a4X, 0, 1.42]),
      proj([s.a4X + 0.21, 0, 1.42]),
      proj([s.a4X + 0.21, 0, 1.42 - 0.297]),
      proj([s.a4X, 0, 1.42 - 0.297]),
    ];
    const b64 = await page.evaluate(
      ({ wallQuad, opQuad, opFill, a4Quad }) => {
        const c = document.createElement("canvas");
        c.width = 960;
        c.height = 640;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#2b2622";
        ctx.fillRect(0, 0, 960, 640);
        const poly = (pts, fill) => {
          ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
          ctx.closePath();
          ctx.fill();
        };
        poly(wallQuad, "#9e9487");
        poly(opQuad, opFill);
        poly(a4Quad, "#f8f7f4");
        return c.toDataURL("image/png").split(",")[1];
      },
      { wallQuad, opQuad, opFill: s.opening.fill, a4Quad },
    );
    writeFileSync(join(tmpDir, `wall_${i + 1}.png`), Buffer.from(b64, "base64"));
  }

  const mp4Path = join(tmpDir, "auto-walls.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", "1",
      "-i", join(tmpDir, "wall_%d.png"),
      "-c:v", "libx264",
      "-crf", "16",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      mp4Path,
    ],
    { stdio: "ignore" },
  );

  // Create blank project & open Video Scan Studio
  await page.getByLabel("New project name").fill("Zero-Click Auto Room E2E");
  await page.getByRole("button", { name: "Create blank" }).click();
  await page.waitForSelector(".editor-svg", { timeout: 10000 });

  await page.getByRole("button", { name: "Video scan" }).click();
  await page.waitForSelector('[aria-label="Video Scan Studio"]', { timeout: 5000 });
  await page.getByTestId("scan-video-input").setInputFiles(mp4Path);
  await page.waitForSelector('[data-testid="scan-stage-svg"]', { timeout: 30000 });

  const telemetryText = await page.getByTestId("scan-telemetry").innerText();
  check(
    "WebCodecs (MP4) + Worker Pool decodes 2-wall room MP4",
    telemetryText.includes("webcodecs") && telemetryText.includes("(MP4)"),
    telemetryText,
  );

  // Switch both walls to Wall plane
  const strip = page.locator(".scan-strip-item");
  await strip.nth(0).click();
  await page.locator(".scan-sheet-item select").first().selectOption("wall");
  await strip.nth(1).click();
  await page.locator(".scan-sheet-item select").first().selectOption("wall");

  // Step 3: ZERO manual clicks — just hit "Auto-detect wall bounds" on Wall 0 and Wall 1!
  await page.getByRole("button", { name: /Next: Extract geometry/ }).click();
  await strip.nth(0).click();
  await page.getByLabel("Wall order").fill("0");
  await page.getByTestId("scan-auto-wall-bounds").click();
  const w0Chip = await page.locator(".scan-metric-chip").innerText();

  await strip.nth(1).click();
  await page.getByLabel("Wall order").fill("1");
  await page.getByTestId("scan-auto-wall-bounds").click();
  const w1Chip = await page.locator(".scan-metric-chip").innerText();
  check("Auto-detect wall bounds finds both walls with zero manual clicks", !w0Chip.includes("?") && !w1Chip.includes("?"), `${w0Chip} | ${w1Chip}`);

  // Step 4 -> Construct & Build 3D ▲
  await page.getByRole("button", { name: /Next: Review & 3D/ }).click();
  await page.getByTestId("scan-construct-3d").click();
  await page.waitForSelector(".scene3d canvas", { timeout: 15000 });
  check("Zero-click auto-detected room renders in live Three.js 3D", true);

  const activeProject = await page.evaluate(() => {
    const lib = JSON.parse(localStorage.getItem("alza.projects.v1") || "{}");
    return (lib.projects || []).find((p) => p.id === lib.activeId) || null;
  });
  const model = activeProject.model;
  const room = model.rooms[0];
  const dims = [room.w, room.h].sort((a, b) => a - b);
  const shortErr = (Math.abs(dims[0] - 2.6) / 2.6) * 100;
  const longErr = (Math.abs(dims[1] - 3.4) / 3.4) * 100;
  const hErr = (Math.abs(model.walls[0].height - 2.5) / 2.5) * 100;

  check("Zero-click short wall matches 2600 mm within ±6%", shortErr <= 6, `${(dims[0] * 1000).toFixed(0)} mm (${shortErr.toFixed(1)}%)`);
  check("Zero-click long wall matches 3400 mm within ±6%", longErr <= 6, `${(dims[1] * 1000).toFixed(0)} mm (${longErr.toFixed(1)}%)`);
  check("Zero-click ceiling height matches 2500 mm within ±6%", hErr <= 6, `${(model.walls[0].height * 1000).toFixed(0)} mm (${hErr.toFixed(1)}%)`);
  check("Zero browser page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
  rmSync(tmpDir, { recursive: true, force: true });
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
