/**
 * Sheet A-01 (#29): the dimensioned floor plan with wall faces and rough-in, drawn to scale on
 * A3 landscape as SVG in paper millimetres. Everything is derived from the canonical model.
 * Every printed number carries a status tag, unknowns print as "?", and anything issued past
 * a blocking finding is listed on the sheet with its reason.
 */

import type { PlanModel, SheetRevision, WallSideName } from "../model/types";
import { catalogForItem } from "../model/catalog";
import { resolveFace, sideFaces, sideNormal, layerLabel } from "../model/faces";
import { roughIn, wallOccupied } from "../model/fixtures";
import { sheetById, type SheetFinding } from "./check";
import { planDrawing } from "./planDrawing";
import { PAPER, esc, ink, mm, notes, planPanel, pointColour, tag, titleBlock, wallName } from "./drawing";

export { joinedRect } from "./planDrawing";
export { PAPER, TAGS, esc, f1, mm, tag } from "./drawing";

export interface RenderOptions {
  sheet: string;
  findings: SheetFinding[];
  /** the revision being issued; null renders an unissued preview */
  revision: SheetRevision | null;
}

export function renderFloorPlan(model: PlanModel, opts: RenderOptions): string {
  const sheet = sheetById(opts.sheet)!;
  const parts: string[] = [];
  const drawing = planDrawing(model, parts, sheet.number, sheet.title);
  const { P, N, line, labels, fixtureNo } = drawing;
  drawing.walls(model.walls);
  for (const o of model.openings) {
    const w = model.walls.find((x) => x.id === o.wallId);
    if (w) drawing.opening(o, w, wallOccupied(w), `data-opening="${esc(o.id)}"`);
  }

  // ---- wall faces ----
  const faceStyle: Record<string, string> = {
    existing: `stroke="#2f78b7" stroke-width="0.25" stroke-dasharray="1.2 0.8"`,
    frame: `stroke="#8a5a1c" stroke-width="0.25" stroke-dasharray="0.6 0.6"`,
    finished: `stroke="#000" stroke-width="0.45"`,
  };
  for (const w of model.walls) {
    for (const side of ["left", "right"] as const) {
      const spec = w.sides?.[side];
      if (!spec) continue;
      const n = sideNormal(w, side);
      for (const name of ["existing", "frame", "finished"]) {
        const f = resolveFace(spec, name);
        if (!f.resolved) continue;
        const a = { x: w.ax + n.x * f.offset!, y: w.ay + n.y * f.offset! };
        const b = { x: w.bx + n.x * f.offset!, y: w.by + n.y * f.offset! };
        line(P(a), P(b), `${faceStyle[name]} data-face="${esc(`${w.id}:${side}:${name}`)}"`);
      }
    }
  }

  drawing.dimensions(model.walls);
  drawing.fixtures();
  for (const r of model.rooms) {
    const c = P({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
    labels.place(c, [r.label.toUpperCase()], "#506679", 3.55, "", "room");
  }
  labels.finish();

  // ---- right panel ----
  const { heading, row, gap } = notes(parts, planPanel, "… more: see check_sheets / get_rough_in");
  const limitRows = (rows: string[], max: number, extra = "") => {
    rows.slice(0, max).forEach((r) => row(r, 2.3, extra));
    if (rows.length > max) row(`… ${rows.length - max} more: see get_rough_in / check_sheets`, 2, `fill="#666"`);
  };

  const acks = opts.revision?.acknowledged ?? [];
  if (acks.length) {
    heading(`Issued past ${acks.length} blocking finding(s)`);
    acks.forEach((a) => row(`• ${a.code} (${a.ref}), ${a.by}: ${a.reason}`, 2.3, 'fill="#b00020"'));
  } else if (!opts.revision) {
    const blocking = opts.findings.filter((f) => f.severity === "blocking");
    if (blocking.length) {
      heading(`Blocking (${blocking.length}): not issuable yet`);
      limitRows(blocking.map((f) => `• ${f.message}`), 6, `fill="#b00020"`);
    }
  }

  heading("Legend");
  row("Status: SC site-confirmed · M measured · PUB published · P proposed");
  row("E estimated · DER derived (converted, not published) · ENT entered (not site-confirmed) · DEF default · ? unknown");
  row("Faces: blue dashed existing · brown dotted frame · black finished");
  row("Points: brown waste · blue water · red power. Grey = wall as built.");
  gap();

  heading("Wall build-up (mm from drawn line, toward the side)");
  const buildRows: string[] = [];
  for (const w of model.walls) {
    for (const side of ["left", "right"] as WallSideName[]) {
      const spec = w.sides?.[side];
      if (!spec) continue;
      const faces = sideFaces(spec);
      const cell = (i: number) => (faces[i].resolved ? `${mm(faces[i].offset!)} ${tag(faces[i].basis)}` : "?");
      buildRows.push(`${wallName(model, w)} ${side}: existing ${cell(0)} · frame ${cell(1)} · ${spec.layers.map((l, i) => `${layerLabel(l)} ${l.thickness.value !== undefined ? `${mm(l.thickness.value)} ${tag(l.thickness.status)}` : "?"}${faces[2 + i]?.resolved ? "" : "?"}`).join(" / ") || "no layers"}`);
    }
  }
  limitRows(buildRows.length ? buildRows : ["No faces recorded: dimensions refer to drawn wall lines."], 8);
  gap();

  heading("Rough-in (mm out from face · along from A · up from FFL)");
  const fixtures = model.items.filter((it) => catalogForItem(it));
  const roughRows: { s: string; extra: string }[] = [];
  for (const it of fixtures) {
    const label = catalogForItem(it)!.label;
    roughRows.push({ s: `${fixtureNo.get(it.id)} ${label}${it.anchor ? "" : " (not set out)"}`, extra: `font-weight="bold" fill="${ink}"` });
    roughIn(model, it).forEach((r, i) => {
      const fv = (face: string) => {
        const f = r.fromFaces.find((x) => x.face === face);
        return f?.resolved ? `${mm(f.value!)}${f.max !== undefined ? `–${mm(f.max)}` : ""}` : "?";
      };
      roughRows.push({ s: `${fixtureNo.get(it.id)}.${i + 1} ${r.label}: frame ${fv("frame")} · board ${fv("board")} · fin ${fv("finished")} · A ${r.alongFromA !== undefined ? mm(r.alongFromA) : "?"} · up ${r.up !== undefined ? mm(r.up) : "?"} ${tag(r.status)}`, extra: `fill="${pointColour(r.service)}"` });
    });
  }
  if (!roughRows.length) row("No fixtures.");
  roughRows.slice(0, 20).forEach(({ s, extra }) => row(s, 2.3, extra));
  if (roughRows.length > 20) row(`… ${roughRows.length - 20} more: see get_rough_in`);
  gap();

  const unresolved = opts.findings.filter((f) => f.severity === "advisory");
  heading(`Unresolved (${unresolved.length})`);
  limitRows(unresolved.map((f) => `• ${f.message}`), 10, `fill="#7a3b00"`);
  gap();

  titleBlock(parts, planPanel, model, `Sheet ${sheet.number}: ${sheet.title}`,
    `Scale 1:${N} @ A3 · ${opts.revision ? `Rev ${opts.revision.rev} · ${opts.revision.date}` : "PREVIEW, not issued"}`, opts.revision?.note);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PAPER.w}mm" height="${PAPER.h}mm" viewBox="0 0 ${PAPER.w} ${PAPER.h}" font-family="Arial, Helvetica, sans-serif" fill="${ink}" data-sheet="${sheet.id}" data-scale="${N}">`,
    `<rect width="${PAPER.w}" height="${PAPER.h}" fill="#fff"/>`,
    ...parts,
    `</svg>`,
  ].join("\n");
}
