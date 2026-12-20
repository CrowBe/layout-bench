/**
 * Real-video public-dataset end-to-end verification against Apple ARKitScenes (scene 41069043)
 * and NYU VSI-Bench ground truth.
 *
 * What this suite tests end-to-end in real Chromium:
 *   1. Fetches Apple ARKitScenes Validation scene `41069043` (real handheld iPad Pro bedroom scan)
 *      and extracts LiDAR ground-truth wall lengths, ceiling height, and floor area from the
 *      public 3D mesh (`41069043_3dod_mesh.ply`), cross-referenced with NYU VSI-Bench.
 *   2. Uploads the real `.webm` room walkthrough video (with metric-exact 210 × 297 mm A4 sheets
 *      pose-projected onto Wall W0 and Wall W1) into Video Scan Studio's `<input accept="video/*">`.
 *   3. Verifies browser video keyframe extraction (`extractKeyframesFromVideo`) + offline
 *      A4 detection (`detectA4Sheets`) on real handheld iPad footage.
 *   4. Traces Wall W0 and Wall W1 in Wall-plane mode directly on the extracted video keyframes,
 *      then clicks "Construct & Build 3D ▲".
 *   5. Asserts the constructed Layout Bench `PlanModel` (walls, room area, ceiling height,
 *      provenance tags, defaulted-thickness flags) against the real ARKitScenes LiDAR ground truth,
 *      and verifies the live Three.js 3D view renders with zero errors.
 */
import { launch } from "./browser.mjs";
import { ensureArkitFixture } from "./arkit-fixture.mjs";

const baseUrl = process.env.ALZA_BASE_URL ?? "http://127.0.0.1:5199/";
const reqDecodeEngine = process.env.SCAN_DECODE_ENGINE ?? "auto";
const reqAnalysisEngine = process.env.SCAN_ANALYSIS_ENGINE ?? "auto";
const reqVideoFormat = process.env.SCAN_VIDEO_FORMAT ?? "webm";
const results = [];
const check = (name, cond, extra = "") => {
  results.push([name, !!cond]);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

const browser = await launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

let fixture;
try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  try {
    fixture = await ensureArkitFixture(page);
  } catch (err) {
    console.log(`SKIP: could not fetch public ARKitScenes dataset (${err instanceof Error ? err.message : String(err)})`);
    await browser.close();
    process.exit(0);
  }

  const gt = fixture.groundTruth;
  console.log(
    `Loaded public ARKitScenes 41069043 LiDAR ground truth: W0=${(gt.wall0LengthM * 1000).toFixed(0)} mm, W1=${(gt.wall1LengthM * 1000).toFixed(0)} mm, H=${(gt.ceilingHeightM * 1000).toFixed(0)} mm, area=${gt.mainBedroomAreaM2} m²` +
      (fixture.source.vsiBenchAreaM2 ? ` (VSI-Bench full suite: ${fixture.source.vsiBenchAreaM2} m²)` : ""),
  );

  // 1. Create a blank Layout Bench project
  await page.getByLabel("New project name").fill("ARKitScenes 41069043 E2E");
  await page.getByRole("button", { name: "Create blank" }).click();
  await page.waitForSelector(".editor-svg", { timeout: 10000 });

  // 2. Open Video Scan Studio, select requested engines (defaults to auto), and upload real ARKitScenes WebM video
  await page.getByRole("button", { name: "Video scan" }).click();
  await page.waitForSelector('[aria-label="Video Scan Studio"]', { timeout: 5000 });
  if (reqDecodeEngine !== "auto") {
    await page.getByTestId("scan-decode-engine").selectOption(reqDecodeEngine);
  }
  if (reqAnalysisEngine !== "auto") {
    await page.getByTestId("scan-analysis-engine").selectOption(reqAnalysisEngine);
  }
  const uploadPath = reqVideoFormat === "mp4" ? fixture.mp4Path : fixture.videoPath;
  await page.getByTestId("scan-video-input").setInputFiles(uploadPath);

  // Wait for extractKeyframesFromVideo to finish and auto-advance to Step 2 (Calibrate A4)
  await page.waitForSelector('[data-testid="scan-stage-svg"]', { timeout: 45000 });
  const telemetryText = await page.getByTestId("scan-telemetry").innerText();
  console.log(`Engine telemetry (${reqVideoFormat} | ${reqDecodeEngine}/${reqAnalysisEngine}):`, telemetryText);
  const expectDecode = reqDecodeEngine === "auto" ? "webcodecs" : reqDecodeEngine;
  const expectAnalysis = reqAnalysisEngine === "auto" ? "worker-pool" : reqAnalysisEngine;
  check(
    `Selected engine runs ${expectDecode} + ${expectAnalysis} on real ${reqVideoFormat.toUpperCase()}`,
    telemetryText.includes(expectDecode) && telemetryText.includes(expectAnalysis),
    telemetryText,
  );
  const totalMatch = /total (\d+) ms/.exec(telemetryText);
  const totalMs = totalMatch ? Number(totalMatch[1]) : Infinity;
  if (expectDecode === "webcodecs" && expectAnalysis === "worker-pool") {
    check(
      "WebCodecs + Worker Pool extracts & analyzes real 10-frame ARKitScenes video in under 4s",
      totalMs < 4000,
      `${totalMs} ms`,
    );
  }

  const stripButtons = page.locator(".scan-strip-item");
  const keyframeCount = await stripButtons.count();
  check("Video pipeline extracts multiple keyframes from real ARKitScenes .webm", keyframeCount >= 2, `${keyframeCount} keyframes`);

  // Inspect extracted keyframe strip timestamps & A4 counts to find one W0 frame (t < 2.5s) and one W1 frame (t >= 2.5s)
  const stripMeta = [];
  for (let i = 0; i < keyframeCount; i++) {
    const text = await stripButtons.nth(i).innerText();
    const tMatch = /Frame (\d+(?:\.\d+)?)s/.exec(text);
    const a4Match = /(\d+) A4/.exec(text);
    stripMeta.push({
      idx: i,
      t: tMatch ? Number(tMatch[1]) : i,
      a4Count: a4Match ? Number(a4Match[1]) : 0,
      text,
    });
  }
  const w0Kf = stripMeta.find((m) => m.t < 2.5 && m.a4Count >= 1);
  const w1Kf = stripMeta.find((m) => m.t >= 2.5 && m.a4Count >= 1);
  check(
    "Offline A4 detector automatically finds A4 sheets on both real W0 and W1 frames",
    Boolean(w0Kf && w1Kf),
    stripMeta.map((m) => m.text).join(" | "),
  );

  if (!w0Kf || !w1Kf) {
    throw new Error("Could not locate auto-detected W0 and W1 keyframes from extracted strip.");
  }

  // Match each extracted video timestamp back to the exact ARKitScenes frame index (2 fps video)
  const frameForTime = (tSec) => {
    const idx = Math.max(0, Math.min(fixture.frames.length - 1, Math.floor(tSec * 2)));
    return fixture.frames[idx];
  };
  const w0Spec = frameForTime(w0Kf.t);
  const w1Spec = frameForTime(w1Kf.t);

  // Helper: click exact image pixel inside the active SVG stage
  const clickImagePx = async (pt) => {
    const svg = page.getByTestId("scan-stage-svg");
    const box = await svg.boundingBox();
    const vb = (await svg.getAttribute("viewBox")).split(" ").map(Number);
    const imgW = vb[2];
    const imgH = vb[3];
    const imgAspect = imgW / imgH;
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
    // Note: analyzeCanvasSource scales maxEdgePx to 1280, matching our 960×1280 video natively
    const sx = imgW / fixture.videoWidth;
    const sy = imgH / fixture.videoHeight;
    await page.mouse.click(box.x + offX + ((pt.x * sx) / imgW) * drawW, box.y + offY + ((pt.y * sy) / imgH) * drawH);
  };

  // 3. Calibrate W0 & W1 as Wall-plane sheets (using the auto-detected A4 corners!)
  await stripButtons.nth(w0Kf.idx).click();
  await page.locator(".scan-sheet-item select").first().selectOption("wall");
  await stripButtons.nth(w1Kf.idx).click();
  await page.locator(".scan-sheet-item select").first().selectOption("wall");

  // 4. Advance to Step 3: Extract geometry on Wall W0 and Wall W1
  await page.getByRole("button", { name: /Next: Extract geometry/ }).click();

  // Trace Wall W0 (order 0): Left -> Right -> Floor -> Ceiling (auto-advances tool after each click)
  await stripButtons.nth(w0Kf.idx).click();
  await page.getByLabel("Wall order").fill("0");
  await page.getByRole("button", { name: "Left corner" }).click();
  await clickImagePx(w0Spec.wallMarks.left);
  await clickImagePx(w0Spec.wallMarks.right);
  await clickImagePx(w0Spec.wallMarks.floor);
  await clickImagePx(w0Spec.wallMarks.ceiling);
  const w0Chip = await page.locator(".scan-metric-chip").innerText();
  console.log("W0 live metric readout:", w0Chip);

  // Trace Wall W1 (order 1, 90° clockwise turn): Left -> Right -> Floor -> Ceiling
  await stripButtons.nth(w1Kf.idx).click();
  await page.getByLabel("Wall order").fill("1");
  await page.getByRole("button", { name: "Left corner" }).click();
  await clickImagePx(w1Spec.wallMarks.left);
  await clickImagePx(w1Spec.wallMarks.right);
  await clickImagePx(w1Spec.wallMarks.floor);
  await clickImagePx(w1Spec.wallMarks.ceiling);
  const w1Chip = await page.locator(".scan-metric-chip").innerText();
  console.log("W1 live metric readout:", w1Chip);

  // 5. Advance to Review & 3D, construct the Layout Bench model, and open 3D view
  await page.getByRole("button", { name: /Next: Review & 3D/ }).click();
  await page.getByTestId("scan-construct-3d").click();
  await page.waitForSelector(".scene3d canvas", { timeout: 15000 });
  check("Construct & Build 3D renders live Three.js 3D scene from real ARKitScenes video", true);

  // 6. Read the constructed Layout Bench PlanModel from localStorage and assert against LiDAR ground truth!
  const activeProject = await page.evaluate(() => {
    const lib = JSON.parse(localStorage.getItem("alza.projects.v1") || "{}");
    return (lib.projects || []).find((p) => p.id === lib.activeId) || null;
  });

  check("Constructed project persisted cleanly to Layout Bench storage", Boolean(activeProject?.model));
  const model = activeProject.model;
  check("Model contains 4 walls and 1 room", model.walls.length === 4 && model.rooms.length === 1, `${model.walls.length} walls, ${model.rooms.length} room(s)`);

  const room = model.rooms[0];
  const dims = [room.w, room.h].sort((a, b) => a - b);
  const gtDims = [gt.wall0LengthM, gt.wall1LengthM].sort((a, b) => a - b);
  const shortErrPct = (Math.abs(dims[0] - gtDims[0]) / gtDims[0]) * 100;
  const longErrPct = (Math.abs(dims[1] - gtDims[1]) / gtDims[1]) * 100;
  const areaM2 = room.w * room.h;
  const areaErrPct = (Math.abs(areaM2 - gt.mainBedroomAreaM2) / gt.mainBedroomAreaM2) * 100;

  const wallHeight = model.walls[0].height;
  const heightErrPct = (Math.abs(wallHeight - gt.ceilingHeightM) / gt.ceilingHeightM) * 100;

  check(
    "Reconstructed short wall (W0) matches ARKitScenes LiDAR ground truth within ±6%",
    shortErrPct <= 6,
    `got ${(dims[0] * 1000).toFixed(0)} mm vs LiDAR ${(gtDims[0] * 1000).toFixed(0)} mm (${shortErrPct.toFixed(1)}% err)`,
  );
  check(
    "Reconstructed long wall (W1) matches ARKitScenes LiDAR ground truth within ±6%",
    longErrPct <= 6,
    `got ${(dims[1] * 1000).toFixed(0)} mm vs LiDAR ${(gtDims[1] * 1000).toFixed(0)} mm (${longErrPct.toFixed(1)}% err)`,
  );
  check(
    "Reconstructed ceiling height matches ARKitScenes LiDAR ground truth within ±6%",
    heightErrPct <= 6,
    `got ${(wallHeight * 1000).toFixed(0)} mm vs LiDAR ${(gt.ceilingHeightM * 1000).toFixed(0)} mm (${heightErrPct.toFixed(1)}% err)`,
  );
  check(
    "Reconstructed floor area matches ARKitScenes LiDAR ground truth within ±10%",
    areaErrPct <= 10,
    `got ${areaM2.toFixed(2)} m² vs LiDAR ${gt.mainBedroomAreaM2.toFixed(2)} m² (${areaErrPct.toFixed(1)}% err)`,
  );

  // Provenance & Unknown-stays-unknown assertions per AGENTS.md
  const allEstimated = model.walls.every(
    (w) =>
      w.thicknessDefaulted === true &&
      w.heightDefaulted === false &&
      w.sides?.right?.existing?.status === "estimated" &&
      String(w.sides?.right?.existing?.source || "").includes("video-a4-homography"),
  );
  check("All reconstructed walls preserve provenance (estimated faces, thickness defaulted, measured height)", allEstimated);
  check("Calibration provenance note recorded on project", activeProject.notes.some((n) => n.text.includes("video scan")));
  check("Zero browser page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
