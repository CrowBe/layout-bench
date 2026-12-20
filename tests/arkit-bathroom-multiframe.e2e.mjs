/**
 * Second public-dataset real-video E2E suite: Apple ARKitScenes Validation scene `41069048`
 * (real handheld iPad Pro bathroom walkthrough, 1.81 m × 1.67 m, with bathtub, toilet, sink).
 *
 * Tests the complete H.264 MP4 + WebCodecs + Worker Pool + Single-A4 Multi-Frame Floor Fusion
 * pipeline:
 *   1. Uploads `bathroom-41069048.mp4` (3 real handheld pan frames around ONE floor A4 sheet).
 *   2. Verifies WebCodecs MP4 demuxing + Worker Pool parallel analysis + offline A4 auto-detection.
 *   3. Marks only 2 floor corners per frame ([C1, C2], [C2, C3], [C3, C4]) + 1 toilet fixture,
 *      proving single-A4 1-corner symmetry fusion stitches all 4 corners into a closed bathroom.
 *   4. Clicks "Construct & Build 3D ▲" and asserts reconstructed width, depth, area, fixture,
 *      `heightDefaulted: true` (unknown stays unknown when ceiling is unmeasured), and 3D render
 *      against Apple's real LiDAR `41069048_3dod_mesh.ply` ground truth.
 */
import { launch } from "./browser.mjs";
import { ensureArkitBathroomFixture } from "./arkit-fixture.mjs";

const baseUrl = process.env.ALZA_BASE_URL ?? "http://127.0.0.1:5199/";
const results = [];
const check = (name, cond, extra = "") => {
  results.push([name, !!cond]);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

const browser = await launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  let fixture;
  try {
    fixture = await ensureArkitBathroomFixture(page);
  } catch (err) {
    console.log(`SKIP: could not fetch ARKitScenes 41069048 bathroom (${err instanceof Error ? err.message : String(err)})`);
    await browser.close();
    process.exit(0);
  }

  const gt = fixture.groundTruth;
  console.log(
    `Loaded ARKitScenes 41069048 Bathroom LiDAR GT: ${(gt.widthM * 1000).toFixed(0)} × ${(gt.depthM * 1000).toFixed(0)} mm (area ${gt.areaM2} m²)`,
  );

  // 1. Create blank project & open Video Scan Studio
  await page.getByLabel("New project name").fill("ARKitScenes 41069048 Bathroom");
  await page.getByRole("button", { name: "Create blank" }).click();
  await page.waitForSelector(".editor-svg", { timeout: 10000 });

  await page.getByRole("button", { name: "Video scan" }).click();
  await page.waitForSelector('[aria-label="Video Scan Studio"]', { timeout: 5000 });

  // 2. Upload real H.264 MP4 bathroom walkthrough
  await page.getByTestId("scan-video-input").setInputFiles(fixture.mp4Path);
  await page.waitForSelector('[data-testid="scan-stage-svg"]', { timeout: 30000 });

  const telemetryText = await page.getByTestId("scan-telemetry").innerText();
  console.log("Bathroom MP4 telemetry:", telemetryText);
  check(
    "WebCodecs (MP4) + Worker Pool decodes & analyzes real H.264 bathroom .mp4",
    telemetryText.includes("webcodecs") && telemetryText.includes("(MP4)") && telemetryText.includes("worker-pool"),
    telemetryText,
  );

  const stripButtons = page.locator(".scan-strip-item");
  const kfCount = await stripButtons.count();
  check("All 3 bathroom pan keyframes extracted with auto-detected floor A4", kfCount === 3, `${kfCount} keyframes`);

  // Verify A4 auto-detected on all 3 frames (all stay in default Floor plane mode!)
  let allHaveA4 = true;
  for (let i = 0; i < kfCount; i++) {
    const txt = await stripButtons.nth(i).innerText();
    if (!/[1-9] A4/.test(txt)) allHaveA4 = false;
  }
  check("Offline A4 detector automatically finds the single floor A4 sheet across all 3 pan views", allHaveA4);

  // Advance to Step 3: Extract geometry
  await page.getByRole("button", { name: /Next: Extract geometry/ }).click();

  const clickImagePx = async (pt) => {
    const svg = page.getByTestId("scan-stage-svg");
    const box = await svg.boundingBox();
    const vb = (await svg.getAttribute("viewBox")).split(" ").map(Number);
    const imgW = vb[2];
    const imgH = vb[3];
    const imgAspect = imgW / imgH;
    const boxAspect = box.width / box.height;
    let drawW = box.width, drawH = box.height, offX = 0, offY = 0;
    if (boxAspect > imgAspect) {
      drawW = box.height * imgAspect;
      offX = (box.width - drawW) / 2;
    } else {
      drawH = box.width / imgAspect;
      offY = (box.height - drawH) / 2;
    }
    const sx = imgW / fixture.videoWidth;
    const sy = imgH / fixture.videoHeight;
    await page.mouse.click(box.x + offX + ((pt.x * sx) / imgW) * drawW, box.y + offY + ((pt.y * sy) / imgH) * drawH);
  };

  // Mark only 2 floor corners per pan frame ([C1, C2], [C2, C3], [C3, C4]) + toilet fixture on frame 2
  const labelInput = page.locator('.scan-subpanel input[placeholder="C1"]');
  for (let i = 0; i < 3; i++) {
    await stripButtons.nth(i).click();
    await page.getByRole("button", { name: "Floor corner" }).click();
    const spec = fixture.frames[i];
    for (const lbl of spec.visibleCorners) {
      await labelInput.fill(lbl);
      await clickImagePx(spec.cornerPixels[lbl]);
    }
    if (spec.toiletPixel) {
      await page.getByRole("button", { name: "+ Fixture" }).click();
      await page.locator(".scan-subpanel select").selectOption("toilet");
      await clickImagePx(spec.toiletPixel);
    }
  }

  // Advance to Review & 3D -> Construct & Build 3D ▲
  await page.getByRole("button", { name: /Next: Review & 3D/ }).click();
  await page.getByTestId("scan-construct-3d").click();
  await page.waitForSelector(".scene3d canvas", { timeout: 15000 });
  check("Multi-frame single-A4 bathroom constructs and renders in live Three.js 3D", true);

  // Assert persisted Layout Bench model against Apple LiDAR ground truth
  const activeProject = await page.evaluate(() => {
    const lib = JSON.parse(localStorage.getItem("alza.projects.v1") || "{}");
    return (lib.projects || []).find((p) => p.id === lib.activeId) || null;
  });

  const model = activeProject?.model;
  check(
    "Bathroom model contains 4 stitched walls, 1 room, and 1 toilet fixture",
    model?.walls.length === 4 && model?.rooms.length === 1 && model?.items.length === 1,
    `${model?.walls.length} walls, ${model?.rooms.length} room, ${model?.items.length} item`,
  );

  const room = model.rooms[0];
  const dims = [room.w, room.h].sort((a, b) => a - b);
  const gtDims = [gt.widthM, gt.depthM].sort((a, b) => a - b);
  const shortErr = (Math.abs(dims[0] - gtDims[0]) / gtDims[0]) * 100;
  const longErr = (Math.abs(dims[1] - gtDims[1]) / gtDims[1]) * 100;
  const area = room.w * room.h;
  const areaErr = (Math.abs(area - gt.areaM2) / gt.areaM2) * 100;

  check(
    "Stitched bathroom depth matches ARKitScenes 41069048 LiDAR GT within ±8%",
    shortErr <= 8,
    `got ${(dims[0] * 1000).toFixed(0)} mm vs LiDAR ${(gtDims[0] * 1000).toFixed(0)} mm (${shortErr.toFixed(1)}% err)`,
  );
  check(
    "Stitched bathroom width matches ARKitScenes 41069048 LiDAR GT within ±8%",
    longErr <= 8,
    `got ${(dims[1] * 1000).toFixed(0)} mm vs LiDAR ${(gtDims[1] * 1000).toFixed(0)} mm (${longErr.toFixed(1)}% err)`,
  );
  check(
    "Stitched bathroom floor area matches ARKitScenes 41069048 LiDAR GT within ±12%",
    areaErr <= 12,
    `got ${area.toFixed(2)} m² vs LiDAR ${gt.areaM2.toFixed(2)} m² (${areaErr.toFixed(1)}% err)`,
  );

  // Unknown stays unknown: ceiling height was NOT observed in floor-only views -> heightDefaulted stays true!
  check(
    "Unmeasured ceiling height and wall thickness stay flagged as defaults (Unknown stays unknown)",
    model.walls.every((w) => w.thicknessDefaulted === true && w.heightDefaulted === true),
  );
  check("Zero browser page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
