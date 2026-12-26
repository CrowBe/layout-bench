/**
 * Stage pack, all nine stages, through the real generatePack on the real sample: every stage
 * renders, the stopgap views label what the sample does not record (driven by the phase's flag),
 * the heating spec is the compact form, and the printed tags follow the weakest-input ladder.
 * Figures are asserted against the sample's own recorded values, not against the helpers.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actions, store } from "../src/model/store";
import { emptyModel } from "../src/model/types";
import { demoProject } from "../src/model/projects";
import { catalogue, resolveVisible, specRows } from "../src/sheets/stageView";
import { renderStageElevation } from "../src/sheets/stageElevation";
import { renderFloorPlan } from "../src/sheets/floorPlan";
import { checkSheet } from "../src/sheets/check";
import { resetViews } from "../src/sheets/viewState";
import { PHASES, composePhase, generatePack, indexMarkdown, type Phase } from "../scripts/stage-pack";

let outDir: string;
let floorPlan: string;
let written: Awaited<ReturnType<typeof generatePack>>;
const read = (slug: string, name: string) => readFileSync(join(outDir, slug, name), "utf8");
const slugOf = (n: string) => PHASES.find((p) => p.slug.startsWith(n))!.slug;
const SAMPLE = demoProject().model;
const dataElements = (svg: string) => [...svg.matchAll(/data-element="([^"]*)"/g)].map((m) => m[1]);

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), "stage-pack-all-"));
  written = await generatePack({ outDir, previews: false, date: "2026-10-06" });
  const { model } = store.getState();
  floorPlan = renderFloorPlan(model, { sheet: "floor-plan", findings: checkSheet(model, "floor-plan"), revision: null });
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
beforeEach(() => resetViews());

describe("all nine stages", () => {
  it("keeps the sample's labels separate and inside the correct A4 print half on A-01 and every stage drawing", async () => {
    // @ts-expect-error: the shared e2e helper is plain JS
    const { launch } = await import("./browser.mjs");
    const browser = await launch();
    try {
      const page = await browser.newPage();
      const drawings = [{ name: "A-01", svg: floorPlan }];
      for (const { phase, files } of written) for (const { name } of files) {
        if (name.endsWith(".svg")) drawings.push({ name: `${phase.slug}/${name}`, svg: read(phase.slug, name) });
      }
      for (const { name, svg } of drawings) {
        await page.setContent(`<style>body{margin:0}svg{display:block;width:1680px;height:auto}</style>${svg}`);
        const problems = await page.evaluate(() => {
          const root = document.querySelector("svg")!;
          const split = root.dataset.sheet === "stage-elevation" ? 277 : 263;
          const scale = root.getBoundingClientRect().width / root.viewBox.baseVal.width;
          const labels = Array.from(root.querySelectorAll("text"), (t) => ({ s: t.textContent, box: t.getBoundingClientRect() }));
          const issues: string[] = [];
          for (const [i, { s, box: a }] of labels.entries()) {
            if (a.left < 5 * scale || a.right > 415 * scale || (a.left < split * scale && a.right > split * scale)) issues.push(`Outside column: ${s}`);
            for (let j = 0; j < i; j++) {
              const { s: other, box: b } = labels[j];
              // Ignore sub-pixel rounding where adjacent font line boxes touch.
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) issues.push(`${s} overlaps ${other}`);
            }
          }
          return issues;
        });
        expect(problems, name).toEqual([]);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("writes a plan, an elevation per room-facing wall, and a spec for every stage 01-09", () => {
    expect(PHASES.map((p) => p.slug.slice(0, 2))).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09"]);
    expect(written.map((w) => w.phase.slug)).toEqual(PHASES.map((p) => p.slug));
    for (const p of PHASES) {
      const files = readdirSync(join(outDir, p.slug)).sort();
      // the sample's four walls each face the bathroom on their right side
      expect(files, p.slug).toEqual(["elevation-wall_e-right.svg", "elevation-wall_n-right.svg", "elevation-wall_s-right.svg", "elevation-wall_w-right.svg", "plan.svg", "spec.html"]);
      expect(read(p.slug, "spec.html")).toContain(`Specification: ${p.label}`);
    }
  });

  it("shows each stage's own layers: a layer outside the stage never appears in its plan", () => {
    const layersIn = (slug: string) => new Set(dataElements(read(slug, "plan.svg")));
    // 05 is the only stage with the heating cable; 08 the only one with wall tiles' set-out in the plan list
    expect(layersIn(slugOf("05")).has("room:bathroom:heating")).toBe(true);
    for (const n of ["01", "02", "03", "04", "06", "07", "08", "09"]) expect(layersIn(slugOf(n)).has("room:bathroom:heating"), n).toBe(false);
    // fixtures only at fit-out, service points at rough-in and fit-out; floor planes only once screed is laid
    const fixture = (e: string) => e.startsWith("item:") && !e.includes(":sp:");
    expect([...layersIn(slugOf("09"))].some(fixture)).toBe(true);
    for (const n of ["01", "02", "03", "04", "05", "06", "07", "08"]) expect([...layersIn(slugOf(n))].some(fixture), n).toBe(false);
    for (const n of ["03", "09"]) expect([...layersIn(slugOf(n))].some((e) => e.includes(":sp:")), n).toBe(true);
    for (const n of ["01", "02", "04", "05", "06", "07", "08"]) expect([...layersIn(slugOf(n))].some((e) => e.includes(":sp:")), n).toBe(false);
    expect([...layersIn(slugOf("06"))].some((e) => e.includes(":plane:"))).toBe(true);
    expect([...layersIn(slugOf("04"))].some((e) => e.includes(":plane:"))).toBe(false);
  });

  it("indexes every stage", () => {
    const md = readFileSync(join(outDir, "README.md"), "utf8");
    for (const p of PHASES) expect(md).toContain(`## ${p.label}`);
    expect(md).not.toContain("Not generated yet.");
  });
});

describe("heating cable compact spec (stage 05)", () => {
  const heating = catalogue(SAMPLE).elements.find((e) => e.type === "heating")!;

  it("cuts the sample's heating rows from one-per-point to a printable handful, keeping every number tagged", () => {
    const full = specRows(SAMPLE, heating);
    const compact = specRows(SAMPLE, heating, undefined, true);
    // the sample's recorded route has 68 points; the full view prints each point and each level sample
    expect(SAMPLE.rooms[0].heating!.path).toHaveLength(68);
    expect(full.length).toBeGreaterThan(100);
    expect(compact.length).toBeLessThanOrEqual(40);
    const spec = read(slugOf("05"), "spec.html");
    expect(spec.match(/data-element="room:bathroom:heating"/g)!.length).toBe(compact.length);
    // first recorded point is (0.15, 2.843) m from the plan origin; the first run goes east to 1.335, short of the toilet
    const points = compact.find((r) => r.property.startsWith("route points"))!;
    expect(points.property).toBe("route points 1–68 x / y (mm)");
    expect(points.value).toMatch(/^1: 150 \/ 2843 P; 2: 1335 \/ 2843 P; /);
    expect(points.value.split("; ")).toHaveLength(68);
    expect(points.datum).toBe("plan origin");
    // every point in the compact value carries a tag
    for (const part of points.value.split("; ")) expect(part).toMatch(/ P$/);
  });

  it("keeps unknown cable levels as '?' with what is missing, never a number", () => {
    const levels = specRows(SAMPLE, heating, undefined, true).find((r) => r.property.startsWith("cable level"))!;
    expect(levels.value).toBe("?");
    expect(levels.status).toBe("unknown");
    expect(levels.missing!.some((m) => /thickness/.test(m))).toBe(true);
  });

  it("does not print one unresolved item per sampled level", () => {
    const md = written.find((w) => w.phase.slug === slugOf("05"))!;
    // the full view lists a "cable level at N m" finding per sample (91 of them); compact lists one
    expect(md.advisory.filter((m) => /cable level at/.test(m))).toHaveLength(1);
  });

  it("is used by stage 05 only", () => {
    expect(PHASES.filter((p) => p.compact).map((p) => p.slug)).toEqual([slugOf("05")]);
    expect(read(slugOf("01"), "spec.html")).not.toContain("route points");
  });
});

describe("stopgap views", () => {
  it("only the wall-membrane stage is a stopgap now the fittings carry service points, and it says what is not recorded", () => {
    expect(PHASES.filter((p) => p.stopgap).map((p) => p.slug.slice(0, 2))).toEqual(["04"]);
    expect(read(slugOf("04"), "plan.svg")).toContain("Wall waterproofing membrane: not recorded in the sample");
    expect(read(slugOf("04"), "spec.html")).toContain("Wall waterproofing membrane: not recorded in the sample");
    // non-stopgap stages print no such section
    for (const n of ["01", "02", "03", "05", "06", "07", "08", "09"]) {
      expect(read(slugOf(n), "plan.svg"), n).not.toContain("STOPGAP VIEW");
      expect(read(slugOf(n), "spec.html"), n).not.toContain("stopgap");
    }
  });

  it("the sample has the service layers but no wall membrane, and 04 never draws a service point or wall membrane", () => {
    const cat = catalogue(SAMPLE);
    expect(cat.emptyLayers).toContain("wall-waterproofing");
    for (const l of ["services-waste", "services-water", "services-power", "floor-waterproofing"]) expect(cat.layers.map((x) => x.id)).toContain(l);
    const els = dataElements(read(slugOf("04"), "plan.svg"));
    expect(els.some((e) => e.includes(":sp:") || e.includes("_waterproofing"))).toBe(false);
  });

  it("03 draws the frame, the drains and the recorded rough-in points, and names what is still not recorded", () => {
    const plan = read(slugOf("03"), "plan.svg");
    expect(dataElements(plan)).toEqual(expect.arrayContaining(["wall:wall_n:right:frame", "room:bathroom:waste:linear_drain", "room:bathroom:waste:square_waste",
      "item:toilet:sp:waste", "item:toilet:sp:water", "item:toilet:sp:power", "item:shower_system:sp:inlet", "item:shower_mixer:sp:body", "item:bath_mixer:sp:body"]));
    const md = readFileSync(join(outDir, "README.md"), "utf8");
    expect(md).toMatch(/vanity's waste and water \(moving about 300 mm right; present positions not measured\)/);
  });

  it("04 shows the floor membrane only, its top from the estimated slab plus the owner's ~1.5 mm, tagged E", () => {
    const svg = read(slugOf("04"), "elevation-wall_n-right.svg");
    // owner, 7 Oct 2026: liquid polyurethane about 1.5 mm (E) on the slab at −120 (E): top −118.5 E
    expect(flat(svg)).toContain("Membrane (Bastion liquid polyurethane) top -118.5 E above existing floor surface");
    expect(svg).toContain('data-element="room:bathroom:floor:floor_membrane"');
    expect(dataElements(svg).some((e) => e.includes("_waterproofing"))).toBe(false); // no wall membrane layer: its extent is a note (#88)
    expect(read(slugOf("04"), "spec.html")).toMatch(/Membrane \(Bastion liquid polyurethane\)<\/td>[\s\S]*?<td>top level \(mm\)<\/td><td>-118\.5<\/td><td>E estimated/);
  });

  it("09 draws every fixture on the plan, and the recorded service points", () => {
    const plan = read(slugOf("09"), "plan.svg");
    const fixtures = [...plan.matchAll(/<polygon[^>]*data-element="item:[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(fixtures).toHaveLength(SAMPLE.items.length);
    expect(dataElements(plan)).toEqual(expect.arrayContaining(["item:toilet:sp:waste", "item:shower_system:sp:inlet"]));
  });

  it("is driven by the phase flag, not by note text", () => {
    const flagged = PHASES.find((p) => p.slug.startsWith("04"))!;
    const model = structuredClone(SAMPLE);
    model.sheetSet = { titleBlock: { project: model.name, site: "Bathroom (no site address recorded)" }, revisions: [] };
    // the same visible set without the flag renders no not-recorded section
    const unflagged: Phase = { ...flagged, stopgap: undefined };
    const a = composePhase("flag-a", model, unflagged);
    expect(a.composed.resolution.elements.length).toBeGreaterThan(0);
    // a flag naming a layer the model does record is refused instead of printing a false 'not recorded'
    const stale: Phase = { ...flagged, stopgap: { dashed: [], notRecorded: [{ layer: "services-water", label: "Water service points" }] } };
    expect(() => composePhase("flag-b", model, stale)).toThrow(/recorded in the model now/);
    // dashing a layer the stage does not show is refused
    const stray: Phase = { ...flagged, stopgap: { dashed: ["fixtures"], notRecorded: [] } };
    expect(() => composePhase("flag-c", model, stray)).toThrow(/does not show/);
  });

  it("names the stopgap in the README", () => {
    const md = indexMarkdown(written);
    expect(md).not.toContain("Stopgap view, not recorded: Waste service points");
    expect(md).toContain("Stopgap view, not recorded: Wall waterproofing membrane.");
  });
});

describe("round-5 tags on the elevation", () => {
  const opts = { label: "t", findings: [] };
  beforeEach(() => store.setState({ model: emptyModel(), undoStack: [], kinds: [] }));

  function room(frameE: "site-confirmed" | "measured" | "estimated", frameW: "site-confirmed" | "measured" | "estimated") {
    const corners = [[0, 0], [2.11, 0], [2.11, 3.02], [0, 3.02]];
    const walls: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
      walls.push(actions.addWall(ax, ay, bx, by, 0.1, 2.4).id as string);
    }
    actions.addRoom(0, 0, 2.11, 3.02, "Bathroom", "tile");
    actions.addOpening("window", walls[0], { centre: 1.055 }, { width: 1.755, sill: 1.52, height: 0.6 });
    // walls[3] is the north wall's end A return; walls[1] its end B return
    walls.forEach((w, i) => actions.setWallSide(w, "right", { existing: { value: 0, status: "measured", source: "site" }, frame: { value: -0.015, status: i === 1 ? frameE : i === 3 ? frameW : "measured", source: "check" }, layers: [] }));
    return walls;
  }
  const north = (walls: string[]) => renderStageElevation(store.getState().model, resolveVisible(store.getState().model, ["walls", "wall-frame", "windows", "rooms"]).elements, walls[0], "right", opts);

  it("prints one status for the run, the weakest of its two ends", () => {
    for (const [e, w, want] of [["site-confirmed", "estimated", "E"], ["estimated", "site-confirmed", "E"], ["measured", "site-confirmed", "M"], ["site-confirmed", "site-confirmed", "SC"]] as const) {
      store.setState({ model: emptyModel(), undoStack: [], kinds: [] });
      const svg = north(room(e, w));
      const run = svg.match(/data-dim="run">([^<]*)</)![1];
      expect(run, `${e}/${w}`).toMatch(new RegExp(`\\(${want}\\)$`));
      expect(run).not.toMatch(/\([A-Z]+\/[A-Z]+\)/);
    }
  });

  it("the sample's run prints (E), where it used to print (E/E)", () => {
    const svg = read(slugOf("01"), "elevation-wall_n-right.svg");
    expect(svg).toContain("2200 between frame faces of the return walls (E)");
    expect(svg).not.toContain("(E/E)");
  });

  it("tags the End A / End B positions with the face's status", () => {
    const svg = read(slugOf("01"), "elevation-wall_n-right.svg");
    expect(svg).toContain("End A: Frame face of wall_w (right side) at 5 E along the drawn line.");
    expect(svg).toContain("End B: Frame face of wall_e (right side) at 2205 E along the drawn line.");
    // the recorded frame faces are estimated and 5 mm off the drawn line (the sample's own figure)
    expect(SAMPLE.walls.find((w) => w.id === "wall_w")!.sides!.right!.frame).toMatchObject({ value: 0.005, status: "estimated" });
  });

  it("tags the opening centre in the plan as entered", () => {
    const plan = read(slugOf("01"), "plan.svg");
    // 1105 mm and 1640 mm are the sample's own centres from end A
    expect(plan).toContain("c/l 1105 ENT from A");
    expect(plan).toContain("c/l 1640 ENT from A");
    expect(plan).not.toMatch(/c\/l \d+ from A/);
  });

  it("prints a jamb as its weakest input only, never two tags", () => {
    const walls = room("site-confirmed", "site-confirmed");
    const svg = north(walls);
    // entered width and entered centre against a site-confirmed face: ENT, and no SC alongside it
    expect(svg).toMatch(/jambs [\d.]+ \/ [\d.]+ ENT from [^<]+ at A/);
    expect(svg).not.toMatch(/jambs [^<]*(ENT\/SC|SC\/ENT|ENT SC|SC ENT)/);
  });
});

// ---------------------------------------------------------------------------------- fix round 1

/** a sheet's text as one line, so a label wrapped over panel rows still reads as one */
const flat = (svg: string) => svg.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
const TAG = "(?:SC|M|PUB|P|E|DER|MOD|ENT|DEF|NAM|\\?)";
const specCells = (html: string, element: string, property: string) => {
  const tr = [...html.matchAll(/<tr data-element="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g)].find((m) => m[1] === element && new RegExp(`<td>${property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</td>`).test(m[2]));
  return tr ? [...tr[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]) : undefined;
};

describe("stage 05 spec fits one printed A4 landscape page (whole sheet)", () => {
  it("prints the whole 05 spec sheet on one page, with every reference and unresolved item still present", async () => {
    // @ts-expect-error: the shared e2e helper is plain JS
    const { launch } = await import("./browser.mjs");
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(`file://${join(outDir, slugOf("05"), "spec.html")}`);
      const pdf: Buffer = await page.pdf({ preferCSSPageSize: true });
      // the page count of the printed PDF, independent of the renderer: one /Type /Page object
      expect((pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length).toBe(1);
    } finally {
      await browser.close();
    }
  }, 60000);

  it("keeps every fact: each [n] reference resolves, and the cable's long sources are in the reference list", () => {
    const html = read(slugOf("05"), "spec.html");
    const refs = [...html.matchAll(/<td>\[(\d+)\]<\/td>/g)].map((m) => Number(m[1]));
    const list = [...(/<ol class="notes">([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "").matchAll(/<li>/g)].length;
    expect(refs.length).toBeGreaterThan(0);
    expect(Math.max(...refs)).toBe(list);
    expect(html).toContain("heated length 42.5 m"); // the carton text, whole, in the reference list
    expect(html).toContain("coverage 3.7–5.1 m²");
  });
});

describe("compact heating keeps the problem messages (stage 05)", () => {
  it("prints the heating warnings with their figures, in the spec's Unresolved list and in the index", () => {
    // owner, 8 Oct 2026: bath and toilet keep-outs bring the zone inside the carton's 3.7–5.1 m²
    // (2.11 × 3.02 m less 1.028 × 1.018 m and 0.675 × 0.381 m = 5.0685 m²), so no coverage warning
    const room = SAMPLE.rooms.find((r) => r.heating)!;
    expect(Math.round((room.w * room.h - 1.028 * 1.018 - 0.675 * 0.381) * 1e4) / 1e4).toBe(5.0685);
    const unresolved = /<h2>Unresolved in this view[\s\S]*$/.exec(read(slugOf("05"), "spec.html"))![0];
    expect(unresolved).not.toContain("heating_coverage_range");
    expect(unresolved).toMatch(/heating_ip_location: Thermostat printed IP21/);
    const md = readFileSync(join(outDir, "README.md"), "utf8");
    const section = md.slice(md.indexOf(`## ${PHASES.find((p) => p.slug === slugOf("05"))!.label}`), md.indexOf(`## ${PHASES.find((p) => p.slug === slugOf("06"))!.label}`));
    expect(section).toMatch(/heating_ip_location: Thermostat printed IP21/);
    // every problem code on the compact row has its message listed
    const html = read(slugOf("05"), "spec.html");
    const cell = specCells(html, "room:bathroom:heating", "open item codes (see Unresolved)")![1];
    // a long cell prints as [n]: resolve it through the reference list
    const ref = /^\[(\d+)\]$/.exec(cell);
    const value = ref ? [...(/<ol class="notes">([\s\S]*?)<\/ol>/.exec(html)![1]).matchAll(/<li>([\s\S]*?)<\/li>/g)][Number(ref[1]) - 1][1] : cell;
    const codes = value.split(", ");
    expect(codes.length).toBeGreaterThan(0);
    for (const c of new Set(codes)) expect(unresolved, c).toContain(`heating cable: ${c}:`);
  });
});

describe("plan cable annotation agrees with the spec (stage 05)", () => {
  it("prints the plan route length with its MOD tag and names the datum, as the spec does", () => {
    const room = SAMPLE.rooms.find((r) => r.heating)!;
    const path = room.heating!.path;
    // independent: the XY length of the recorded 30-point route
    const length = path.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - path[i].x, p.y - path[i].y), 0);
    expect(length).toBeCloseTo(42.5, 3);
    const plan = flat(read(slugOf("05"), "plan.svg"));
    expect(plan).toMatch(/PROPOSED CABLE: route length along the drawn path in plan \(XY projection\) 42\.5 m MOD; along the sampled cable profile \? ;? ?trade review pending|PROPOSED CABLE: route length along the drawn path in plan \(XY projection\) 42\.5 m MOD; along the sampled cable profile \?; trade review pending/);
    const row = specCells(read(slugOf("05"), "spec.html"), "room:bathroom:heating", "plan route length (m)")!;
    expect(row[1]).toBe("42.5");
    expect(row[2]).toBe("MOD modelled");
  });
});

describe("fit-out elevations draw the wall fittings at their set-out (stage 09, #89)", () => {
  const svgs = () => ["wall_n", "wall_e", "wall_s", "wall_w"].map((w) => read(slugOf("09"), `elevation-${w}-right.svg`));
  const mounted = ["bath_mixer", "shower_system", "shower_mixer", "towel_rail", "towel_rail_2", "shaving_cabinet"];

  it("sets each wall fitting out from its wall's finished face, with an installed height above the finished floor", () => {
    for (const id of mounted) {
      const it = SAMPLE.items.find((i) => i.id === id)!;
      expect(it.anchor, id).toMatchObject({ side: "right", face: "finished", gap: 0 });
      expect(it.installation, id).toMatchObject({ mounting: "wall", floorDatum: "finished-floor", height: { status: "proposed" } });
      // the record is a project placement, never a product-brief elevation
      expect(it.productSpecification?.fields.elevation?.value ?? null, id).toBeNull();
    }
    // a place along the wall nobody chose stays an estimate
    for (const id of ["shower_mixer", "towel_rail", "towel_rail_2"]) expect(SAMPLE.items.find((i) => i.id === id)!.anchor!.status, id).toBe("estimated");
  });

  it("draws them at the owner's proposed heights, each tagged, and the unsourced ones still not at all", () => {
    const east = flat(read(slugOf("09"), "elevation-wall_e-right.svg"));
    const west = flat(read(slugOf("09"), "elevation-wall_w-right.svg"));
    for (const id of mounted) expect(svgs().some((svg) => new RegExp(`<rect[^>]*data-element="item:${id}"`).test(svg)), id).toBe(true);
    // bath set: plate centre 750 P less the drawing's 84.5 to the lever end
    expect(east).toMatch(/F2 Bath mixer and spout: 425 E from finished face at A to 625 E · 665\.5 P to 782\.5 P above/);
    expect(east).toMatch(/F10 Shaving cabinet: 1350 E from finished face at A to 2100 E · 1200 P to 1820 \? above/);
    // shower: lower bracket 1200 P less 70.3 to the rail foot; the mixer and rails along the wall are estimates
    expect(west).toMatch(/F5 Shower system: 2320 E from finished face at A to 2570 E · 1129\.7 P to 2110\.7 P above/);
    expect(west).toMatch(/F6 Shower mixer: [^·]+ · 915\.5 E to 1032\.5 \? above/);
    expect(west).toMatch(/F7 Towel rail: 1149 E from finished face at A to 1291 E · 750 E to 1650 E above/);
    // the set-out callout beside each one
    expect(west).toMatch(/F5 c\/l 2445 E from A · bottom 1129\.7 P/);
    // the bath waste and the basin mixer have no recorded height: listed with '?', never drawn
    for (const svg of svgs()) for (const id of ["bath_waste", "basin_mixer"]) expect(svg, id).not.toMatch(new RegExp(`<rect[^>]*data-element="item:${id}"`));
    expect(east).toMatch(/Basin mixer: [^·]+ · height \? · elevation above the finished floor is not recorded/);
    // the old catalogue stand-ins (mixer 800 plate / 865 envelope, waste 590) are not printed anywhere
    for (const svg of svgs()) expect(flat(svg)).not.toMatch(/\b(748|865|590–|590 [A-Z?])/);
  });

  it("agrees with the spec: an anchored fixture has a set-out, the rest print '?'", () => {
    const spec = read(slugOf("09"), "spec.html");
    for (const it of SAMPLE.items) {
      const cell = specCells(spec, `item:${it.id}`, "set-out")?.[1];
      if (it.anchor) expect(cell, it.id).not.toBe("?");
      else if (!it.fittedTo) expect(cell, it.id).toBe("?");
    }
  });

  it("keeps the floor-standing fixtures, with the weakest status of the floor, the envelope and the set-out", () => {
    // the vanity stands on the proposed finished floor (tile 0 P) and its measured 850 height; its span reads off the estimated face
    const east = flat(read(slugOf("09"), "elevation-wall_e-right.svg"));
    expect(east).toMatch(/F9 Vanity: 1270 E from finished face at A to 2180 E · 0 P to 850 P above existing floor surface/);
    expect(SAMPLE.items.find((i) => i.id === "vanity")!.productIdentity).toBeDefined();
  });

  it("draws the toilet's published rough-in on the right wall at rough-in, read along from the proposed set-out", () => {
    const east = flat(read(slugOf("03"), "elevation-wall_e-right.svg"));
    expect(east).toMatch(/F11\.2 water · Cold water point \(stop tap\): \d+(\.\d)? E from frame face at A · 180 PUB above finished floor/);
    expect(east).toMatch(/F11\.3 power · SpaLet seat power point: \d+(\.\d)? E from frame face at A · 300 PUB above finished floor/);
    expect(east).toMatch(/F11\.1 waste · Pan waste, S-trap \(floor\): [^·]+ · up \? · 140–260 PUB out from finished face/);
  });
});

describe("a recorded elevation is drawn with its own status (real elevation path)", () => {
  it("draws the sample's basin mixer once its record carries a proposed elevation, tagged P, and never from the kind", () => {
    const model = structuredClone(SAMPLE);
    const mixer = model.items.find((i) => i.id === "basin_mixer")!;
    mixer.productSpecification!.fields.elevation = { value: 0.9, status: "proposed", note: "owner" };
    const els = resolveVisible(model, ["walls", "rooms", "floor-substrate", "floor-tile", "fixtures"]).elements;
    const svg = renderStageElevation(model, els, "wall_e", "right", { label: "t", findings: [] });
    expect(svg).toMatch(/<rect[^>]*stroke-dasharray="1.2 0.6"[^>]*data-element="item:basin_mixer"/);
    // floor top P (tile 0) + recorded 900 = 900, no stronger than P
    expect(flat(svg)).toMatch(/F4 Basin mixer: [^·]+ · 900 P to \d+(\.\d)? \S+ above/);
  });
});

describe("every number on the stage-pack plan and elevation labels carries one status tag", () => {
  const stages = PHASES.map((p) => p.slug);
  /** label families the sheets print for a dimension; wrapped panel rows are checked through the flattened text */
  const untagged = (t: string) => {
    const s = t.replace(/(-?\d+(?:\.\d+)?) \/ (-?\d+(?:\.\d+)?)/g, "$2").replace(/(-?\d+(?:\.\d+)?)–(-?\d+(?:\.\d+)?)/g, "$2");
    return [...s.matchAll(new RegExp(`(-?\\d+(?:\\.\\d+)?)(?![\\d.])(?! ?(?:m |mm )?${TAG}(?![A-Za-z]))`, "g"))].map((m) => m[1]);
  };
  it("plan labels: wall run, opening width, centre line, fixture set-out, waste level, fall, cable length", () => {
    for (const slug of stages) {
      const texts = [...read(slug, "plan.svg").matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => flat(m[1]));
      for (const t of texts.filter((x) => !x.startsWith("•") && /^(W|D) \d|^c\/l |A→B|FL |: fall |BOTTOM |from [A-B] ·|PROPOSED CABLE/.test(x) || /^\d+ (ENT|E) · /.test(x))) {
        const bare = untagged(t.replace(/^.* (?=FL )/, "").replace(/^PROPOSED CABLE: .*?\(XY projection\)/, "PROPOSED CABLE:").replace(/ENT · [a-z]+ A→B \(.*\)$/, "ENT").replace(/[A-Za-z]+ \d{2,}[ -][^,]*,/g, ""));
        expect(bare, `${slug}: ${t}`).toEqual([]);
      }
    }
  });
  it("elevation labels: openings, jambs, sill, floor levels, wall height, run, fixture positions and heights, service heights", () => {
    for (const slug of stages) for (const w of ["wall_n", "wall_e", "wall_s", "wall_w"]) {
      const svg = read(slug, `elevation-${w}-right.svg`);
      const texts = [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => flat(m[1]));
      for (const t of texts.filter((x) => /^(DOOR|WINDOW) |^sill |^jambs |wall height above|between .* of the return walls| AFF$|^F\d+ c\/l /.test(x) || /^[^:]+ [+-]?\d+ (SC|M|PUB|P|E|ENT|DER|\?)$/.test(x))) {
        // a fixture or service point number (F5, F11.2) labels the thing, it is not a dimension
        expect(untagged(t.replace(/^F\d+(\.\d+)? (c\/l )?/, "").replace(/^(DOOR|WINDOW) /, "").replace(/^.* (?=[+-]\d+ \S+$)/, "").replace(/^(\d+) between .* \((\S+)\)$/, "$1 $2")), `${slug}/${w}: ${t}`).toEqual([]);
      }
      // fixture rows in the panel: the 'F<n> <name>: <span> · <heights> · note' text, with the note and its words excluded
      for (const m of flat(svg).matchAll(/F\d+ [A-Z][A-Za-z ]+: ([^·]+) · ([^·]+?) above /g)) {
        expect(untagged(m[1]), `${slug}/${w}: ${m[0]}`).toEqual([]);
        expect(untagged(m[2]), `${slug}/${w}: ${m[0]}`).toEqual([]);
      }
    }
  });
});
