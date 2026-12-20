/**
 * Temporal Pyramidal KLT Glare-Recovery E2E test in real Chromium:
 *   1. Synthesizes a 3-frame room-floor H.264 `.mp4` panning smoothly over a flat A4 sheet:
 *        - Frame 1 (0.0s): crisp unobstructed A4 sheet -> direct offline detection.
 *        - Frame 2 (1.0s): camera pans (+10 px, -6 px) AND a heavy dark shadow bar falls
 *          across the middle of the A4 sheet, splitting its bright connected component so
 *          single-frame `detectA4Sheets` returns 0 detections — while all 4 outer corners
 *          remain visible.
 *        - Frame 3 (2.0s): camera pans (+20 px, -12 px), shadow clears -> direct detection.
 *   2. Uploads the MP4 into Video Scan Studio in real Chromium.
 *   3. Asserts:
 *        - WebCodecs (MP4) + Worker Pool zero-copy decode/analysis succeeds.
 *        - Telemetry reports `KLT-tracked` (`propagatedA4Frames >= 1`), proving Frame 2's
 *          missing A4 sheet was recovered automatically via 3-level pyramidal Lucas-Kanade!
 *        - All 3 keyframes have calibrated A4 quads (`1 A4` badge on every frame).
 *        - 0 browser page errors.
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

const tmpDir = mkdtempSync(join(tmpdir(), "alza-klt-glare-e2e-"));
const browser = await launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });

  // Synthesize 3 frames: Frame 1 & 3 clean A4 sheet, Frame 2 panned + shadow bar cutting across center
  const frames = [
    { dx: 0, dy: 0, shadowBar: false },
    { dx: 10, dy: -6, shadowBar: true },
    { dx: 20, dy: -12, shadowBar: false },
  ];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const b64 = await page.evaluate(({ dx, dy, shadowBar }) => {
      const c = document.createElement("canvas");
      c.width = 960;
      c.height = 640;
      const ctx = c.getContext("2d");

      // Textured warm timber floor background so optical flow has clean floor contrast
      ctx.fillStyle = "#5c4d3f";
      ctx.fillRect(0, 0, 960, 640);
      ctx.strokeStyle = "#4d4033";
      ctx.lineWidth = 2;
      for (let y = 0; y < 640; y += 36) {
        ctx.beginPath();
        ctx.moveTo(0, y + dy);
        ctx.lineTo(960, y + dy);
        ctx.stroke();
      }

      // Perspective-projected A4 sheet (aspect ~ 297:210 = 1.414)
      const q = [
        { x: 350 + dx, y: 240 + dy },
        { x: 562 + dx, y: 244 + dy },
        { x: 580 + dx, y: 392 + dy },
        { x: 332 + dx, y: 386 + dy },
      ];
      ctx.fillStyle = "#f7f5f0";
      ctx.beginPath();
      ctx.moveTo(q[0].x, q[0].y);
      ctx.lineTo(q[1].x, q[1].y);
      ctx.lineTo(q[2].x, q[2].y);
      ctx.lineTo(q[3].x, q[3].y);
      ctx.closePath();
      ctx.fill();

      if (shadowBar) {
        // Heavy shadow band cutting horizontally across the middle of the sheet, splitting the
        // bright blob into two thin non-A4 strips while leaving all 4 outer corners intact for KLT.
        ctx.fillStyle = "#3a3128";
        ctx.beginPath();
        ctx.moveTo(260 + dx, 276 + dy);
        ctx.lineTo(660 + dx, 282 + dy);
        ctx.lineTo(660 + dx, 354 + dy);
        ctx.lineTo(260 + dx, 348 + dy);
        ctx.closePath();
        ctx.fill();
      }

      return c.toDataURL("image/png").split(",")[1];
    }, f);
    writeFileSync(join(tmpDir, `klt_${i + 1}.png`), Buffer.from(b64, "base64"));
  }

  const mp4Path = join(tmpDir, "klt-glare.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", "1",
      "-i", join(tmpDir, "klt_%d.png"),
      "-c:v", "libx264",
      "-crf", "16",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      mp4Path,
    ],
    { stdio: "ignore" },
  );

  // Create blank project & open Video Scan Studio
  await page.getByLabel("New project name").fill("KLT Glare Recovery E2E");
  await page.getByRole("button", { name: "Create blank" }).click();
  await page.waitForSelector(".editor-svg", { timeout: 10000 });

  await page.getByRole("button", { name: "Video scan" }).click();
  await page.waitForSelector('[aria-label="Video Scan Studio"]', { timeout: 5000 });
  await page.getByTestId("scan-video-input").setInputFiles(mp4Path);
  await page.waitForSelector('[data-testid="scan-stage-svg"]', { timeout: 30000 });

  const telemetryText = await page.getByTestId("scan-telemetry").innerText();
  check(
    "WebCodecs (MP4) + Worker Pool zero-copy pipeline decodes 3-frame video",
    telemetryText.includes("webcodecs") && telemetryText.includes("(MP4)"),
    telemetryText,
  );
  check(
    "Pyramidal KLT recovers shadowed Frame 2 A4 sheet automatically",
    telemetryText.includes("KLT-tracked"),
    telemetryText,
  );

  const stripCount = await page.locator(".scan-strip-item").count();
  check("All 3 keyframes extracted", stripCount === 3, `count=${stripCount}`);

  const a4Badges = await page.locator(".scan-strip-item").allInnerTexts();
  const calibratedCount = a4Badges.filter((t) => t.includes("1 A4")).length;
  check(
    "All 3 keyframes show 1 calibrated A4 sheet (including shadowed Frame 2)",
    calibratedCount === 3,
    `badges=${JSON.stringify(a4Badges.map((s) => s.replace(/\s+/g, " ").trim()))}`,
  );

  // Select Frame 2 and verify its quad sits right over the panned A4 corners (~360..590, 234..386)
  await page.locator(".scan-strip-item").nth(1).click();
  const quadPoints = await page.locator('[data-testid="scan-stage-svg"] polygon').first().getAttribute("points");
  const pts = (quadPoints ?? "")
    .trim()
    .split(/\s+/)
    .map((pair) => pair.split(",").map(Number));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const cx = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const cy = ys.reduce((a, b) => a + b, 0) / Math.max(1, ys.length);
  // Expected Frame 2 A4 center: avg([360, 572, 590, 342]) = 466, avg([234, 238, 386, 380]) = 309.5
  const errPx = Math.hypot(cx - 466, cy - 309.5);
  check(
    "Shadowed Frame 2 KLT-tracked A4 quad center matches ground truth within 6 px",
    pts.length === 4 && errPx <= 6,
    `center=(${cx.toFixed(1)}, ${cy.toFixed(1)}) expected=(466.0, 309.5) err=${errPx.toFixed(2)}px`,
  );

  check("No browser page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
  rmSync(tmpDir, { recursive: true, force: true });
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
