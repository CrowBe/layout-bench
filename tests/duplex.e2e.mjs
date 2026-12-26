/**
 * Offline extract of BSI (2020) "Duplex Apartment Test Files," buildingSMART International.
 * CC BY 4.0 https://creativecommons.org/licenses/by/4.0/
 *
 * Duplex_A_20110907.ifc, architectural model, space #355. World-coordinate bounds
 * from IfcOpenShell (USE_WORLD_COORDS). Keep X and Z, negate Y for plan south,
 * convert to mm, crop walls to their centreline intersections around A104.
 * Use the cabinet envelope including handles, not the nominal 450 mm depth.
 * These are published design dimensions. There is no site survey or frame set-out.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { launch } from "./browser.mjs";

const projectUrl = "https://github.com/buildingsmart-community/Community-Sample-Test-Files/tree/7ddf57a201f88a0c213d5322b02ed15e94a60a40/IFC%202.3.0.1%20%28IFC%202x3%29/Duplex%20Apartment";
const source = "Duplex_A_20110907.ifc";
const room = { west: 4770, east: 6226, north: 8075, south: 10246 };
const walls = [
  { id: 4287, thickness: 493 }, { id: 4508, thickness: 124 },
  { id: 4553, thickness: 124 }, { id: 24768, thickness: 152 },
];
const opening = { north: 9291, south: 10053, height: 2032 }; // #7989, door #8066, style #8053
const cabinet = { west: 4770, east: 5245.4, north: 8932.5, south: 9382.5, bottom: 0, top: 820 }; // #36423
const mm = v => v / 1000;
const published = (value, id) => ({ value: mm(value), status: "published", source: `${source} #${id}` });
const name = "Duplex Apartment";
const label = "A104 Bathroom 1";
const out = "test-results/duplex";
mkdirSync(out, { recursive: true });
rmSync(`${out}/failure.png`, { force: true });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
page.setDefaultTimeout(60_000);
const errors = [];
page.on("pageerror", e => errors.push(e.message));
page.on("console", m => { if (m.type() === "error" && /WebGL|THREE/.test(m.text())) errors.push(m.text()); });
const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
const run = (tool, input = {}) => page.evaluate(([t, i]) => window.__alza.runTool(t, i), [tool, input]);
async function ok(tool, input) {
  const r = await run(tool, input);
  assert.equal(r.ok, true, `${tool}: ${r.summary}`);
  return r;
}
const model = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__alza.store.getState().model)));
async function download(control) {
  const [file] = await Promise.all([page.waitForEvent("download"), control.click()]);
  return readFileSync(await file.path());
}

// Inspect actual exported pixels. Allow antialiasing and lighting differences between GPUs.
async function snapshot(file) {
  const png = await download(button("Snapshot PNG"));
  writeFileSync(`${out}/${file}.png`, png);
  const stats = await page.evaluate(async base64 => {
    const image = new Image();
    image.src = "data:image/png;base64," + base64;
    await image.decode();
    const { width, height } = image;
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    let ink = 0, border = 0;
    for (let y = 0; y < height; y += 4) for (let x = 0; x < width; x += 4) {
      const i = 4 * (y * width + x);
      if (data[i + 3] && Math.abs(data[i] - data[0]) + Math.abs(data[i+1] - data[1]) + Math.abs(data[i+2] - data[2]) > 45) {
        ink++;
        if (x < 5 || y < 5 || width - x < 5 || height - y < 5) border++;
      }
    }
    return { fraction: ink * 16 / (width * height), border };
  }, png.toString("base64"));
  assert.ok(stats.fraction > 0.02 && stats.fraction < 0.8, `${file} blank or overfilled: ${JSON.stringify(stats)}`);
  assert.equal(stats.border, 0, `${file} cropped`);
  return png;
}

try {
  await page.goto(process.env.ALZA_BASE_URL ?? "http://localhost:5199/");
  await page.getByLabel("New project name").fill(name);
  await button("Create blank").click();
  await ok("leave_note", { text: [
    'BSI (2020) "Duplex Apartment Test Files," buildingSMART International.',
    `${source} #355, #7989 and #36423. Published design, A104 extract with cropped walls and cabinet envelope.`,
    "Frame and plumbing unknown. CC BY 4.0 https://creativecommons.org/licenses/by/4.0/", projectUrl,
  ].join(" ") });
  const n = room.north - walls[0].thickness / 2, e = room.east + walls[1].thickness / 2;
  const s = room.south + walls[2].thickness / 2, w = room.west - walls[3].thickness / 2;
  const corners = [[w, n], [e, n], [e, s], [w, s]];
  const ids = [];
  for (const [i, wall] of walls.entries()) {
    const [ax, ay] = corners[i].map(mm), [bx, by] = corners[(i + 1) % 4].map(mm);
    const { id } = await ok("add_wall", { ax, ay, bx, by, thickness: mm(wall.thickness), height: mm(2795) });
    ids.push(id);
    await ok("set_wall_side", { wallId: id, side: "right", existing: published(wall.thickness / 2, wall.id) });
  }
  const { id: roomId } = await ok("add_room", { x: mm(room.west), y: mm(room.north), w: mm(room.east - room.west),
    h: mm(room.south - room.north), label, floor: "tile" });
  const face = (await ok("get_wall_faces", { wallId: ids[0], side: "right" })).sides[0];
  assert.equal(face.room, label, "493 mm party wall faces the bathroom");
  assert.equal(face.faces.find(f => f.face === "frame").resolved, false);
  await ok("set_room_floor", { room: roomId, datum: "IFC storey level 0",
    substrateTop: published(0, 21497), layers: [{ kind: "tile", name: "Ceramic finish", thickness: published(13, 21497) }] });
  const { id: door } = await ok("add_door", { wallId: ids[1], centre: mm((opening.south + opening.north) / 2 - n),
    width: mm(opening.south - opening.north), height: mm(opening.height), hinge: "b", side: "right" });
  const kind = "a104_vanity";
  await ok("define_item_kind", { kind, label: "A104 vanity", category: "bath", w: mm(cabinet.south - cabinet.north),
    d: mm(cabinet.east - cabinet.west), h: mm(cabinet.top - cabinet.bottom) });
  const cy = (cabinet.north + cabinet.south) / 2;
  const { id: vanity } = await ok("place_item", { kind, x: mm((cabinet.west + cabinet.east) / 2), y: mm(cy), rotation: 90 });
  await ok("anchor_fixture", { itemId: vanity, wallId: ids[3], side: "right", face: "existing", from: "a",
    distance: mm(s - cy), gap: 0, status: "published", source: source + " #36423" });
  await ok("set_fixture_installation", { itemId: vanity, installation: { mounting: "floor", roomId, floorDatum: "substrate-top",
    height: published(cabinet.bottom, 36423), mirror: false, orientation: 0 } });

  // A real refusal followed by correction. No blanket acknowledgement of missing data.
  const blocked = await run("export_sheet", { sheet: "floor-plan" });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.open.map(f => f.code), ["title_block_incomplete"]);
  await ok("set_sheet_info", { project: name, site: label });
  const check = await ok("check_sheets");
  assert.equal(check.issuable, true, JSON.stringify(check.findings));
  const issued = await ok("export_sheet", { sheet: "floor-plan", includeSvg: true });
  assert.match(issued.svg, /D 762 ENT/);
  assert.match(issued.svg, /A104/);
  writeFileSync(`${out}/floor-plan.svg`, issued.svg);
  const visible = ["walls", "rooms", "wall-existing", "doors", "floor-tile", "fixtures"];
  await ok("set_diagram_view", { label: "A104 layout", visible });
  const stage = await ok("export_diagram_view", { includeOutputs: true });
  assert.deepEqual(stage.elevations.map(el => el.surface), ids.map(id => id + ":right"));
  assert.match(stage.specHtml, /Duplex_A_20110907.ifc #4287/);
  assert.ok(stage.elements.includes("item:" + vanity));
  writeFileSync(`${out}/stage-plan.svg`, stage.svg);
  writeFileSync(`${out}/spec.html`, stage.specHtml);
  for (const [i, el] of stage.elevations.entries()) {
    assert.ok(el.svg.includes(`Wall W${i + 1}, right side`));
    writeFileSync(`${out}/elevation-${i}.svg`, el.svg);
  }
  // Check the printed lettering in Chromium, including the edge of the cabinet
  // which can intersect a room name even when the two text labels are separate.
  const proof = await browser.newPage();
  try {
    for (const svg of [issued.svg, stage.svg]) {
      await proof.setContent(svg);
      const readings = await proof.evaluate(roomName => {
        const plan = document.querySelector("svg");
        const title = [...plan.querySelectorAll("text")].find(t => t.textContent === roomName).getBoundingClientRect();
        const cabinet = plan.querySelector('polygon[data-item],polygon[data-element^="item:"]').getBoundingClientRect();
        return {
          clear: title.right < cabinet.left || title.left > cabinet.right || title.top > cabinet.bottom || title.bottom < cabinet.top,
          dimensions: [...plan.querySelectorAll("[data-dim]")].map(el => [el.dataset.dim, el.textContent]),
        };
      }, label.toUpperCase());
      assert.ok(readings.clear, "Room name crosses the vanity outline");
      assert.deepEqual(readings.dimensions.map(([id]) => id), ids);
      readings.dimensions.forEach(([, text], i) => assert.ok(text.includes(`W${i + 1} A→B`), text));
    }
  } finally {
    await proof.close();
  }

  const saved = await model();
  assert.equal(saved.items[0].x, 5.0077);
  assert.equal(saved.items[0].y, 9.1575);
  assert.equal(saved.openings[0].anchorDistance, 1.8435);
  await page.reload();
  const card = page.locator(".project-card").filter({ hasText: name });
  const backup = await download(card.getByRole("button", { name: "Export JSON" }));
  writeFileSync(`${out}/a104.json`, backup);
  const exported = JSON.parse(backup);
  assert.deepEqual(exported.model, saved);
  assert.equal(exported.kinds.find(k => k.entry.kind === kind).entry.d, 0.4754);
  assert.match(exported.notes[0].text, /CC BY 4\.0/);
  await page.getByLabel("Import project JSON").setInputFiles({ name: "a104.json", mimeType: "application/json", buffer: backup });
  await page.getByLabel("Name for imported copy").fill("A104 review");
  await button("Import as new project").click();
  await page.locator(".editor-svg [data-role='wall-dimension']").first().waitFor();
  assert.deepEqual(await model(), { ...saved, name: "A104 review" });
  const restored = await page.evaluate(() => {
    const { kinds, notes } = window.__alza.store.getState();
    return JSON.parse(JSON.stringify({ kinds, notes }));
  });
  assert.deepEqual(restored, { kinds: exported.kinds, notes: exported.notes });
  assert.equal(await page.locator(".editor-svg [data-role='wall-dimension']").count(), 4);
  await page.locator(".editor-svg").screenshot({ path: `${out}/editor.png` });

  const before = await model();
  const undoDepth = () => page.evaluate(() => window.__alza.store.getState().undoStack.length);
  const undoBefore = await undoDepth();
  await ok("set_diagram_view", { label: "A104 shell", visible: ["walls", "rooms", "wall-existing", "floor-tile"] });
  const bad = await run("set_diagram_view", { label: "Unknown layer", visible: ["walls", "nonexistent"] });
  assert.equal(bad.ok, false);
  await button(/Build 3D/).click();
  await page.getByText("A104 shell", { exact: true }).waitFor();
  const shell = (await download(button("Export OBJ"))).toString();
  writeFileSync(`${out}/shell.obj`, shell);
  assert.ok(ids.every(id => shell.includes("o " + id + "\n")));
  assert.ok(!shell.includes(vanity) && !shell.includes(door), "hidden fixtures and doors leaked into OBJ");
  assert.doesNotMatch(shell, /^o $|NaN|Infinity/m, "no backdrop or invalid coordinates");
  await button("Show all").click();
  const orbit = await snapshot("orbit");
  const full = (await download(button("Export OBJ"))).toString();
  writeFileSync(`${out}/layout.obj`, full);
  assert.ok(full.includes("o " + vanity + "\n") && full.includes(door + ":frame"));
  const heights = [...full.matchAll(/^v \S+ (\S+) \S+$/gm)].map(m => Number(m[1]));
  assert.ok(Math.abs(Math.max(...heights) - 2.795) < 1e-6, "cutaway must retain full wall height in OBJ");
  await button("Cutaway").click();
  assert.ok(!(await snapshot("exterior")).equals(orbit), "Cutaway toggle did not change the image");
  await button("Top").click();
  await button("Reset view").click();
  assert.ok(!(await snapshot("top")).equals(orbit), "Top and orbit produced the same image");
  await button("Show stage").click();
  assert.equal((await download(button("Export OBJ"))).toString(), shell);
  assert.deepEqual(await model(), before);
  assert.equal(await undoDepth(), undoBefore);
  assert.deepEqual(errors, []);
  console.log("PASS: Duplex A104 published geometry, sheet preflight, four elevations, JSON round trip and staged OBJ/PNG");
} catch (error) {
  await page.screenshot({ path: `${out}/failure.png`, timeout: 5000 }).catch(() => {});
  throw error;
} finally {
  await browser.close();
}
