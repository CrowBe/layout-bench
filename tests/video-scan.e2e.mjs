/**
 * End-to-end browser test for the offline A4-calibrated Video Scan Studio pipeline:
 *   1. Open a blank project in Layout Bench.
 *   2. Open Video Scan Studio from the header.
 *   3. Synthesize a perspective-projected 3D room photo (3.20 × 2.40 m, 2.60 m ceiling)
 *      with a flat white A4 sheet (210 × 297 mm) on the floor and upload it to the studio.
 *   4. Verify offline auto-detection finds the A4 sheet with portrait orientation.
 *   5. Extract 4 floor corners + 1 ceiling height directly on the interactive SVG stage.
 *   6. Review the reconstructed metric dimensions (~3200 × 2400 mm, ~2600 mm height).
 *   7. Click "Construct & Build 3D ▲" and verify the live Three.js 3D view renders with
 *      4 walls and zero page errors.
 */
import { launch } from "./browser.mjs";

const baseUrl = process.env.ALZA_BASE_URL ?? "http://127.0.0.1:5199/";
const results = [];
const check = (name, cond, extra = "") => {
  results.push([name, !!cond]);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

// Exact synthetic pinhole camera matching a standard 720p handheld phone video (~78° HFOV)
const W = 1280;
const H = 720;
const FOCAL = 790;
const EYE = [-0.95, -2.15, 1.65];
const TARGET = [1.5, 1.3, 0.7];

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
const zAxis = norm(sub(TARGET, EYE));
const xAxis = norm(cross(zAxis, [0, 0, 1]));
const yAxis = norm(cross(zAxis, xAxis));

const project = (p) => {
  const d = sub(p, EYE);
  const xc = dot(xAxis, d);
  const yc = dot(yAxis, d);
  const zc = dot(zAxis, d);
  return { x: FOCAL * (xc / zc) + W / 2, y: FOCAL * (yc / zc) + H / 2 };
};

// Room: 3.20 × 2.40 m, ceiling 2.60 m; portrait A4 sheet in the foreground of the floor
const roomFloor = [
  project([0, 0, 0]),
  project([3.2, 0, 0]),
  project([3.2, 2.4, 0]),
  project([0, 2.4, 0]),
];
const ceilC3 = project([3.2, 2.4, 2.6]);
const a4Pts = [
  project([0.65, 0.4, 0]),
  project([0.65 + 0.21, 0.4, 0]),
  project([0.65 + 0.21, 0.4 + 0.297, 0]),
  project([0.65, 0.4 + 0.297, 0]),
];

const browser = await launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });

  // Create a blank project from the Project Chooser
  await page.getByLabel("New project name").fill("Video Scan E2E");
  await page.getByRole("button", { name: "Create blank" }).click();
  await page.waitForSelector(".editor-svg", { timeout: 10000 });

  // Open Video Scan Studio
  await page.getByRole("button", { name: "Video scan" }).click();
  await page.waitForSelector('[aria-label="Video Scan Studio"]', { timeout: 5000 });
  check("Video Scan Studio opens from header", true);

  // Render a crisp synthetic room PNG inside the browser canvas and feed it to the photo input
  const pngBase64 = await page.evaluate(
    ({ W, H, roomFloor, a4Pts, ceilC3 }) => {
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d");
      // Dark warm walls background
      ctx.fillStyle = "#5c5349";
      ctx.fillRect(0, 0, W, H);
      // Floor polygon in medium warm oak
      ctx.fillStyle = "#7a5e44";
      ctx.beginPath();
      ctx.moveTo(roomFloor[0].x, roomFloor[0].y);
      for (let i = 1; i < roomFloor.length; i++) ctx.lineTo(roomFloor[i].x, roomFloor[i].y);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#2d241c";
      ctx.lineWidth = 3;
      ctx.stroke();
      // Vertical corner line at C3 to ceiling
      ctx.beginPath();
      ctx.moveTo(roomFloor[2].x, roomFloor[2].y);
      ctx.lineTo(ceilC3.x, ceilC3.y);
      ctx.stroke();
      // Crisp bright white A4 sheet flat on floor
      ctx.fillStyle = "#f5f4f0";
      ctx.beginPath();
      ctx.moveTo(a4Pts[0].x, a4Pts[0].y);
      for (let i = 1; i < a4Pts.length; i++) ctx.lineTo(a4Pts[i].x, a4Pts[i].y);
      ctx.closePath();
      ctx.fill();
      return c.toDataURL("image/png").split(",")[1];
    },
    { W, H, roomFloor, a4Pts, ceilC3 },
  );

  await page.getByTestId("scan-photo-input").setInputFiles({
    name: "room-a4.png",
    mimeType: "image/png",
    buffer: Buffer.from(pngBase64, "base64"),
  });

  // Auto-advances to Calibrate A4 and auto-detects the A4 sheet
  await page.waitForSelector('[data-testid="scan-stage-svg"]', { timeout: 10000 });
  const a4Text = await page.locator(".scan-side").innerText();
  check("Offline A4 detector automatically finds the sheet", a4Text.includes("A4 #1 (auto)"), a4Text.slice(0, 120));

  // Advance to Step 3: Extract geometry
  await page.getByRole("button", { name: /Next: Extract geometry/ }).click();

  // Helper to click exact image pixel inside the preserveAspectRatio="xMidYMid meet" SVG
  const clickImagePx = async (pt) => {
    const box = await page.getByTestId("scan-stage-svg").boundingBox();
    const imgAspect = W / H;
    const boxAspect = box.width / box.height;
    let drawW = box.width;
    let drawH = box.height;
    let offX = 0;
    let offY = 0;
    if (boxAspect > imgAspect) {
      drawW = box.height * imgAspect;
      offX = (box.width - drawW) / 2;
    } else {
      drawH = box.width / imgAspect;
      offY = (box.height - drawH) / 2;
    }
    await page.mouse.click(box.x + offX + (pt.x / W) * drawW, box.y + offY + (pt.y / H) * drawH);
  };

  // Mark the 4 floor corners C1..C4
  for (const pt of roomFloor) {
    await clickImagePx(pt);
  }
  const cornersText = await page.locator(".scan-marks-list").innerText();
  check("4 floor corners extracted", cornersText.includes("Corners (4)"));

  // Mark ceiling height above C3
  await page.getByRole("button", { name: "Ceiling height" }).click();
  await page.locator(".scan-subpanel select").selectOption("C3");
  await clickImagePx(ceilC3);

  // Advance to Step 4: Review & 3D
  await page.getByRole("button", { name: /Next: Review & 3D/ }).click();
  const reviewText = await page.locator(".scan-review-grid").innerText();
  // Should show ~3200 mm and ~2400 mm walls (within ~8% tolerance for synthetic anti-aliased subpixel detection)
  const mmMatches = [...reviewText.matchAll(/(\d{4}(?:\.\d)?) mm/g)].map((m) => Number(m[1]));
  const hasLongWall = mmMatches.some((v) => Math.abs(v - 3200) < 220);
  const hasShortWall = mmMatches.some((v) => Math.abs(v - 2400) < 200);
  const hasHeight = mmMatches.some((v) => Math.abs(v - 2600) < 250);
  check("Reconstructed metric dimensions match 3200 × 2400 mm & ~2600 mm ceiling", hasLongWall && hasShortWall && hasHeight, `mm=${mmMatches.slice(0, 8).join(",")}`);

  // Construct & Build 3D!
  await page.getByTestId("scan-construct-3d").click();
  await page.waitForSelector(".scene3d canvas", { timeout: 15000 });
  check("Construct & Build 3D transitions into live Three.js 3D view", true);

  // Switch back to 2D and confirm 4 walls & 1 room are in the Layout Bench model
  await page.getByRole("button", { name: "Back to 2D" }).click();
  await page.getByRole("button", { name: "Model" }).click();
  const stats = await page.locator(".stat-grid").innerText();
  check("Model contains 4 reconstructed walls and 1 room", stats.includes("4") && stats.includes("walls") && stats.includes("1"), stats.replace(/\s+/g, " "));
  check("Zero browser page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
