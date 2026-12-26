/**
 * Stage wall elevations: one A3 drawing per wall side, from the same visible element set as a
 * stage's plan diagram (stageView.ts). Looking at the face from the room it faces, it shows what
 * that stage shows on that surface: the outermost visible face or layer, openings, the proposed
 * wall tile set-out, visible floor levels where they meet the wall, fixtures standing against
 * the face at their heights, and service points dimensioned along from the return wall's face
 * and up from the floor. Nothing is inferred: a height or position that is not known is listed
 * as "?" and never drawn. It never edits the model.
 */

import type { PlanModel, Wall, WallSideName, Item } from "../model/types";
import type { SheetFinding } from "./check";
import type { LibraryProduct } from "../model/productLibrary";
import { catalogForItem } from "../model/catalog";
import { segLen, type Pt } from "../model/geometry";
import { openingSpan } from "../model/issues";
import { layerLabel, offsetFromLine, resolveFace, sideFaces, wallBody } from "../model/faces";
import { DEFAULT_DATUM, floorLayerLabel, floorLevels, finishedLevel } from "../model/floor";
import { heightAt, surfaces } from "../model/drainage";
import { roughIn } from "../model/fixtures";
import { installationReading } from "../model/installation";
import { itemPolygon } from "../model/outline";
import { roomBeside, runLimit, tilingLayout, type RunLimit } from "../model/tiling";
import { PAPER, accent, annotations, elevationPanel, esc, f1, frame, halo, ink, lettering, mm, notes, pointColour, tag, titleBlock, wallName } from "./drawing";
import { dimStatus, envelopeStatus, notRecordedLines, stopgapDash, type Stopgap, type ViewElement } from "./stageView";

const DRAW = { x: 12, y: 12, w: 262, h: 268 };
const SCALES = [10, 20, 25, 50, 100];
/** a fixture whose footprint comes this close to the face is drawn on its elevation */
const NEAR_FACE = 0.15;

export interface ElevationSurface {
  wallId: string;
  side: WallSideName;
  /** "wall_n:right": the id export_diagram_view takes */
  id: string;
  room: string;
}

export interface ElevationOptions {
  label: string;
  findings: SheetFinding[];
  acknowledged?: { code: string; ref: string; reason: string; by: string }[];
  date?: string;
  note?: string;
  products?: LibraryProduct[];
  stopgap?: Stopgap;
}

/**
 * Strongest to weakest. ENT is "entered (not site-confirmed)", so it ranks below the confirmed,
 * measured and published statuses and above proposals and estimates; a default and an unknown
 * are weaker than any value.
 */
const STATUS_LADDER = ["site-confirmed", "measured", "published", "entered", "proposed", "estimated", "defaulted", "unknown"];

/** The weakest of the inputs: a derived value never prints a status stronger than any of them. Unrecognised statuses count as unknown. */
const weakestStatus = (statuses: string[]): string => {
  if (!statuses.length) return "unknown";
  const rank = Math.max(...statuses.map((s) => { const i = STATUS_LADDER.indexOf(s); return i < 0 ? STATUS_LADDER.length - 1 : i; }));
  return STATUS_LADDER[rank];
};

const surfaceId = (w: Wall, side: WallSideName) => `${w.id}:${side}`;

/** Every wall side that faces a room and has something of itself visible in the view. */
export function elevationSurfaces(model: PlanModel, elements: ViewElement[]): ElevationSurface[] {
  const vis = new Set(elements.map((e) => e.id));
  const out: ElevationSurface[] = [];
  for (const w of model.walls) {
    for (const side of ["left", "right"] as WallSideName[]) {
      const room = roomBeside(model, w, side);
      if (!room) continue;
      const shown = vis.has(`wall:${w.id}`) || elements.some((e) => e.ref === w.id && e.side === side);
      if (shown) out.push({ wallId: w.id, side, id: surfaceId(w, side), room: room.label });
    }
  }
  return out;
}

/** The outermost face of this side the view shows, as a face name runLimit and resolveFace take. */
function stageFace(w: Wall, side: WallSideName, vis: Set<string>): { name: string; label: string; layer?: string; layerId?: string } | null {
  const spec = w.sides?.[side];
  if (!spec) return null;
  const layers = spec.layers.filter((l) => vis.has(`wall:${w.id}:${side}:${l.id}`));
  if (layers.length) {
    const l = layers[layers.length - 1];
    const label = l.kind === "tile" ? "finished face" : l.kind === "board" ? "board face" : `${l.kind} face`;
    return { name: l.kind === "tile" ? "finished" : l.kind, label, layer: layerLabel(l), layerId: l.id };
  }
  if (vis.has(`wall:${w.id}:${side}:frame`)) return { name: "frame", label: "frame face" };
  if (vis.has(`wall:${w.id}:${side}:existing`)) return { name: "existing", label: "existing surface" };
  return null;
}

interface Placed {
  item: Item;
  no: string;
  label: string;
  s0: number;
  s1: number;
  /** distance in front of the face, for drawing order */
  depth: number;
  z0?: number;
  z1?: number;
  /** status of the bottom level z0 */
  basis: string;
  /** status of the top level z1 */
  topBasis?: string;
  /** status of the along-the-face positions s0 and s1; absent when the fixture has no set-out from this face */
  spanBasis?: string;
  heightNote: string;
  /** Kind-elevation stopgap (no #60 installation): envelope bottom, not a set-out. */
  dashed?: boolean;
}

/**
 * Render one wall side. A3 landscape in paper mm; end A is on the left when the face is seen
 * from the room (a left-side face is drawn mirrored so it reads as you stand in front of it).
 */
export function renderStageElevation(model: PlanModel, elements: ViewElement[], wallId: string, side: WallSideName, opts: ElevationOptions): string {
  const w = model.walls.find((x) => x.id === wallId);
  if (!w) throw new Error(`No wall ${wallId}`);
  const vis = new Set(elements.map((e) => e.id));
  const parts: string[] = [];
  const text = lettering(parts);
  const labels = annotations(parts, elevationPanel);
  const line = (x1: number, y1: number, x2: number, y2: number, extra = "") =>
    parts.push(`<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" ${extra}/>`);
  const rect = (x: number, y: number, rw: number, rh: number, extra = "") =>
    parts.push(`<rect x="${f1(Math.min(x, x + rw))}" y="${f1(y)}" width="${f1(Math.abs(rw))}" height="${f1(Math.max(rh, 0))}" ${extra}/>`);
  const de = (id: string) => `data-element="${esc(id)}"`;

  const len = segLen(w.ax, w.ay, w.bx, w.by) || 1;
  const A = { x: w.ax, y: w.ay };
  const d = { x: (w.bx - w.ax) / len, y: (w.by - w.ay) / len };
  const along = (p: Pt) => (p.x - A.x) * d.x + (p.y - A.y) * d.y;
  const room = roomBeside(model, w, side);
  const fb = room?.floorBuildUp;
  const datum = fb?.datum || DEFAULT_DATUM;
  const spec = w.sides?.[side];
  const face = stageFace(w, side, vis);

  // ---- scale: the longest and tallest wall in the plan, so every elevation of a project matches ----
  const maxLen = Math.max(...model.walls.map((x) => segLen(x.ax, x.ay, x.bx, x.by)), len);
  const maxH = Math.max(...model.walls.map((x) => x.height), w.height);
  const margin = 32;
  const N = SCALES.find((n) => (maxLen * 1000) / n <= DRAW.w - 2 * margin && (maxH * 1000) / n <= DRAW.h - 2 * margin - 20) ?? SCALES[SCALES.length - 1];
  const k = 1000 / N;
  const mirror = side === "left";
  const ox = DRAW.x + (DRAW.w - len * k) / 2;
  const oy = DRAW.y + (DRAW.h + w.height * k) / 2 - 6; // paper y of the datum
  const X = (s: number) => (mirror ? ox + (len - s) * k : ox + s * k);
  const Y = (z: number) => oy - z * k;

  frame(parts, elevationPanel, "ELEVATION", `${opts.label} · Wall ${wallName(model, w)}, ${side} side`, N,
    `Elevation looking at the face from ${room?.label ?? "the room"}; end A ${mirror ? "on the right" : "on the left"}.`);

  // ---- run limits at the stage face of each return wall ----
  const limA: RunLimit | null = face ? runLimit(model, w, side, "a", face.name as never) : null;
  const limB: RunLimit | null = face ? runLimit(model, w, side, "b", face.name as never) : null;
  const s0 = limA?.resolved ? limA.s! : 0;
  const s1 = limB?.resolved ? limB.s! : len;
  const fromA = (s: number, status: string) => (limA?.resolved ? `${mm(s - s0)} ${tag(status)} from ${face!.label} at A` : `${mm(s)} ${tag(status)} from end A (drawn line)`);
  /** a position along the face is no better than its set-out, the fixture's size and the face it is read from */
  const spanStatus = (it: Item) => weakestStatus([it.anchor!.status, envelopeStatus(it, ["w", "d"]), limA?.resolved ? limA.basis : "entered"]);

  // ---- the face itself ----
  const faceRes = face ? resolveFace(spec, face.layerId ?? face.name) : null;
  const fill: Record<string, string> = { existing: "#eeeeee", frame: "#efe2cf", board: "#f3e3c3", waterproofing: "#cfe4f3", adhesive: "#e3e3e3", finished: "#ffffff" };
  const wallShown = vis.has(`wall:${w.id}`) || !!face;
  if (wallShown) {
    rect(X(s0), Y(w.height), (s1 - s0) * k * (mirror ? -1 : 1), w.height * k, `fill="${face ? fill[face.name] ?? "#f4f4f4" : "#f4f4f4"}" stroke="${ink}" stroke-width="0.45" ${face?.layerId ? de(`wall:${w.id}:${side}:${face.layerId}`) : de(`wall:${w.id}`)}`);
    // the return walls, cut at the face
    for (const [s, dir] of [[s0, -1], [s1, 1]] as const) {
      const ww = 4 * (mirror ? -dir : dir);
      rect(X(s), Y(w.height), ww, w.height * k, `fill="#b6c5cd" stroke="${ink}" stroke-width="0.35"`);
    }
  }
  text(X(s0), Y(w.height) - 2.5, "A", 3, `font-weight="bold" text-anchor="middle"`);
  text(X(s1), Y(w.height) - 2.5, "B", 3, `font-weight="bold" text-anchor="middle"`);

  // ---- wall tile set-out, when the tile layer is shown ----
  const tileLayer = spec?.layers.find((l) => l.kind === "tile" && vis.has(`wall:${w.id}:${side}:${l.id}`));
  let tileNote = "";
  if (tileLayer) {
    const t = tilingLayout(model, w, side);
    if (t.pieces.length) {
      for (const p of t.pieces) rect(X(p.s0), Y(p.z1), (p.s1 - p.s0) * k * (mirror ? -1 : 1), (p.z1 - p.z0) * k, `fill="${p.cut ? "#f6e2cf" : "#fff"}" stroke="#9a9a9a" stroke-width="0.12" data-piece="${p.cut ? "cut" : "full"}"`);
      tileNote = `Proposed tile set-out: ${t.columns} columns × ${t.rows} courses, ${t.pieces.filter((p) => p.cut).length} cut pieces (see the wall tiling sheet for cuts).`;
    } else tileNote = !w.tiling?.[side] ? "Tile layer shown; no tile set-out recorded for this face." : `Tile set-out unresolved: ${t.missing.slice(0, 3).join("; ")}.`;
  }

  // ---- openings ----
  const openings = model.openings.filter((o) => o.wallId === w.id && vis.has(`opening:${o.id}`));
  for (const o of openings) {
    const [t0, t1] = openingSpan(w, o);
    const a = t0 * len, b = t1 * len;
    rect(X(a), Y(o.sill + o.height), (b - a) * k * (mirror ? -1 : 1), o.height * k, `fill="#dfe9f2" stroke="#2f78b7" stroke-width="0.35" ${de(`opening:${o.id}`)}`);
    const cx = (X(a) + X(b)) / 2;
    const mid = Y(o.sill + o.height / 2);
    labels.reserve({ x: cx, y: mid }, 88, 14);
    text(cx, mid - 2.2, `${o.kind === "door" ? "DOOR" : "WINDOW"} ${mm(o.width)} ${tag(dimStatus(o.widthDefaulted))} × ${mm(o.height)} ${tag(dimStatus(o.heightDefaulted))}`, 2.9, `text-anchor="middle" font-weight="bold" fill="#175e91" ${halo}`);
    if (o.kind === "window") text(cx, mid + 1.8, `sill ${mm(o.sill)} ${tag(dimStatus(o.sillDefaulted))} above ${datum}`, 2.45, `text-anchor="middle" fill="#175e91" ${halo}`);
    // a jamb is the centre ± half the width, read from the A-end face: no better than the width, the
    // centre's own status (entered, as the spec prints it) or the face
    const jambTag = tag(weakestStatus([dimStatus(o.widthDefaulted), "entered", ...(limA?.resolved ? [limA.basis] : [])]));
    text(cx, mid + 5.4, `jambs ${limA?.resolved ? `${mm(a - s0)} / ${mm(b - s0)} ${jambTag} from ${face!.label} at A` : `${mm(a)} / ${mm(b)} ${jambTag} from end A`}`, 2.45, `text-anchor="middle" fill="#175e91" ${halo}`);
  }

  // ---- floor levels where they meet the wall ----
  const floorRows: string[] = [];
  const edge = Math.max(X(s0), X(s1));
  const levelsToLabel: { y: number; label: string }[] = [];
  if (room && fb) {
    const levels = floorLevels(fb);
    const shownLevels = levels.filter((lv) => lv.level === "substrate" ? vis.has(`room:${room.id}:substrate`) : vis.has(`room:${room.id}:floor:${lv.level}`));
    for (const lv of shownLevels) {
      const layer = fb.layers.find((l) => l.id === lv.level);
      const name = layer ? `${lv.kind}: ${floorLayerLabel(layer)}` : "substrate";
      if (!lv.resolved) { floorRows.push(`${name} top: ? (${lv.missing.join(", ")})`); continue; }
      line(X(s0), Y(lv.top!), X(s1), Y(lv.top!), `stroke="#7a5230" stroke-width="0.3"${stopgapDash(opts.stopgap, (layer ? `floor-${layer.kind}` : "floor-substrate") as never)} ${layer ? de(`room:${room.id}:floor:${layer.id}`) : de(`room:${room.id}:substrate`)}`);
      levelsToLabel.push({ y: Y(lv.top!), label: `${lv.kind} ${lv.top! >= 0 ? "+" : ""}${mm(lv.top!)} ${tag(lv.basis)}` });
      floorRows.push(`${name} top ${mm(lv.top!)} ${tag(lv.basis)} above ${datum} (flat build-up level)`);
    }
    // the finished floor along the face, with falls, where planes are recorded and the finished floor or fixtures are shown
    const finishedShown = fb.layers.length && vis.has(`room:${room.id}:floor:${fb.layers[fb.layers.length - 1].id}`);
    const fixturesShown = elements.some((e) => e.type === "fixture");
    if (room.drainage?.planes.length && (finishedShown || fixturesShown)) {
      const off = (faceRes?.resolved ? faceRes.offset! : wallBody(w).z + (side === "right" ? 1 : -1) * wallBody(w).depth / 2) + 0.01;
      const n = side === "left" ? { x: d.y, y: -d.x } : { x: -d.y, y: d.x };
      const map = surfaces(room.drainage);
      const pts: string[] = [];
      let gaps = 0;
      for (let i = 0; i <= 40; i++) {
        const s = s0 + ((s1 - s0) * i) / 40;
        // a face behind the surveyed surface still meets the floor at the room's edge
        const px = Math.min(Math.max(A.x + d.x * s + n.x * off, room.x), room.x + room.w);
        const py = Math.min(Math.max(A.y + d.y * s + n.y * off, room.y), room.y + room.h);
        const h = heightAt(room.drainage, px, py, map);
        if (h.level === undefined) { gaps++; continue; }
        pts.push(`${f1(X(s))},${f1(Y(h.level))}`);
      }
      if (pts.length > 1) parts.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="#1a7f37" stroke-width="0.4" data-role="finished-floor-falls"/>`);
      floorRows.push(`Finished floor along this face follows the recorded falls (green)${gaps ? `; ${gaps} of 41 samples have no plane level` : ""}.`);
    }
  }
  line(X(s0) - (mirror ? -8 : 8), Y(0), X(s1) + (mirror ? -8 : 8), Y(0), `stroke="#000" stroke-width="0.25" stroke-dasharray="2 1"`);
  // Thin adjacent layers can be a fraction of a paper mm apart. Keep each leader
  // on its actual level and separate only its label. Full layer names appear at right.
  let lastY = -Infinity;
  for (const lv of levelsToLabel.sort((a, b) => a.y - b.y)) {
    lastY = Math.max(lastY + 4.5, lv.y + 3);
    line(edge, lv.y, edge + 6, lastY, 'stroke="#844717" stroke-width="0.23"');
    text(edge + 7, lastY + 0.8, lv.label, 2.4, 'fill="#844717" font-weight="bold" data-role="floor-level"', DRAW.x + DRAW.w - edge - 9);
    labels.reserve({ x: edge + 20, y: lastY }, 40, 4.5);
  }

  // ---- fixtures against this face ----
  const fixtureNo = new Map(model.items.map((it, i) => [it.id, `F${i + 1}`]));
  const faceOff = faceRes?.resolved ? faceRes.offset! : (() => { const b = wallBody(w); return b.z + (side === "right" ? 1 : -1) * b.depth / 2; })();
  const flatFinished = finishedLevel(fb);
  const placed: Placed[] = [];
  const shownIds = new Set<string>();
  const candidate = (it: Item) => vis.has(`item:${it.id}`);
  for (const it of model.items) {
    if (!candidate(it) || it.fittedTo) continue;
    const pg = itemPolygon(it);
    if (!pg) continue;
    const offs = pg.map((p) => offsetFromLine(w, side, p) - faceOff);
    const ss = pg.map(along);
    const anchored = it.anchor?.wallId === w.id && it.anchor.side === side;
    const spanBasis = anchored ? spanStatus(it) : undefined;
    const near = Math.min(...offs) <= NEAR_FACE && Math.max(...offs) > -0.05 && Math.max(...ss) > 0 && Math.min(...ss) < len;
    if (!anchored && !near) continue;
    shownIds.add(it.id);
    placed.push({ item: it, no: fixtureNo.get(it.id)!, label: catalogForItem(it)?.label ?? it.kind, s0: Math.max(Math.min(...ss), 0), s1: Math.min(Math.max(...ss), len), depth: Math.max(0, Math.min(...offs)), ...(spanBasis ? { spanBasis } : {}), ...vertical(model, it, room, flatFinished) });
  }
  // accessories fitted inside a fixture on this face go with it
  for (const it of model.items) {
    if (!candidate(it) || !it.fittedTo || !shownIds.has(it.fittedTo.hostId)) continue;
    const pg = itemPolygon(it);
    if (!pg) continue;
    const ss = pg.map(along);
    shownIds.add(it.id);
    // fitted inside its host: placed by the proposal, and no better placed than the host
    const host = placed.find((h) => h.item.id === it.fittedTo!.hostId);
    const spanBasis = host?.spanBasis ? weakestStatus(["proposed", host.spanBasis]) : undefined;
    placed.push({ item: it, no: fixtureNo.get(it.id)!, label: catalogForItem(it)?.label ?? it.kind, s0: Math.min(...ss), s1: Math.max(...ss), depth: -1, ...(spanBasis ? { spanBasis } : {}), ...vertical(model, it, room, flatFinished) });
  }
  placed.sort((a, b) => b.depth - a.depth);
  const tags: { p: Pt; no: string }[] = [];
  const callouts: (() => void)[] = [];
  for (const p of placed) {
    if (p.z0 === undefined || p.z1 === undefined) continue; // height unknown: listed, never drawn
    rect(X(p.s0), Y(p.z1), (p.s1 - p.s0) * k * (mirror ? -1 : 1), (p.z1 - p.z0) * k, `fill="#e9f2f6" fill-opacity="0.91" stroke="${ink}" stroke-width="0.4" ${p.dashed ? `stroke-dasharray="1.2 0.6"` : stopgapDash(opts.stopgap, "fixtures").trim()} ${de(`item:${p.item.id}`)}`);
    const cx = (X(p.s0) + X(p.s1)) / 2;
    tags.push({ p: { x: cx, y: Y(p.z1) + Math.min(4, (p.z1 - p.z0) * k / 2) }, no: p.no });
  }
  // set-out of a fixture anchored to this face (#89): its centreline from the face at A and its
  // bottom above the datum, each with its own status, beside the fixture
  for (const p of placed) {
    if (!p.spanBasis || p.z0 === undefined || p.item.fittedTo) continue;
    const c = (p.s0 + p.s1) / 2;
    line(X(c), Y(p.z1!) - 2, X(c), Y(p.z0) + 2, `stroke="#2b6e3f" stroke-width="0.15" stroke-dasharray="2 0.6 0.4 0.6" data-role="set-out-centreline" data-setout="item:${esc(p.item.id)}"`);
    const centre = limA?.resolved ? `${mm(c - s0)} ${tag(p.spanBasis)} from A` : `${mm(c)} ${tag(p.spanBasis)} from end A`;
    const point = { x: X(c), y: Y(p.z0) };
    const label = `${p.no} c/l ${centre} · bottom ${mm(p.z0)} ${tag(p.basis)}`;
    callouts.push(() => labels.place(point, [label], "#22663c", 2.35, `data-role="set-out" data-setout="item:${esc(p.item.id)}"`, "above"));
  }

  // ---- service points on fixtures set out from this face ----
  const spRows: { s: string; extra: string }[] = [];
  for (const it of model.items) {
    if (it.anchor?.wallId !== w.id || it.anchor.side !== side) continue;
    roughIn(model, it).forEach((r, i) => {
      const id = `item:${it.id}:sp:${r.pointId}`;
      if (!vis.has(id)) return;
      const no = `${fixtureNo.get(it.id)}.${i + 1}`;
      const floorAt = localFinished(model, room, r.x, r.y, flatFinished);
      const z = r.level ?? (r.up !== undefined && floorAt.level !== undefined ? floorAt.level + r.up : undefined);
      const colour = pointColour(r.service);
      // along the face a point is no better placed than its fixture's set-out and the face it is read from
      const alongStatus = r.status === "derived" ? r.status : weakestStatus([r.status, it.anchor!.status, ...(limA?.resolved ? [limA.basis] : [])]);
      const alongText = r.alongFromA !== undefined ? fromA(r.alongFromA, alongStatus) : "along ?";
      const upText = r.up !== undefined ? `${mm(r.up)} ${tag(r.status)} above finished floor` : "up ?";
      const outText = r.entered.out !== undefined ? ` · ${mm(r.entered.out)}${r.entered.outMax !== undefined ? `–${mm(r.entered.outMax)}` : ""} ${tag(r.status)} out from ${r.entered.face} face` : "";
      spRows.push({ s: `${no} ${r.service} · ${r.label}: ${alongText} · ${upText}${outText}`, extra: `fill="${colour}" ${de(id)}` });
      if (r.alongFromA === undefined || z === undefined) return; // listed with "?"; never placed where it is not known
      const px = X(r.alongFromA), py = Y(z);
      parts.push(`<circle cx="${f1(px)}" cy="${f1(py)}" r="1.35" stroke="#fff" stroke-width="0.3" fill="${colour}" ${de(id)}/>`);
      const point = { x: px, y: py };
      labels.reserve(point, 3.2, 3.2);
      callouts.unshift(() => labels.place(point, [`${no} ${r.up !== undefined ? `${mm(r.up)} ${tag(r.status)}` : "?"} AFF`], colour, 2.5));
    });
  }

  // ---- dimensions: run between return faces, wall height ----
  const yDim = Math.max(Y(0) + 15, lastY + 7);
  const cx = (X(s0) + X(s1)) / 2;
  text(cx, yDim + 5.6, `0 = ${datum}`, 2.6, 'text-anchor="middle" fill="#475e6b"', DRAW.w - 12);
  labels.reserve({ x: cx, y: yDim + 1 }, DRAW.w, 15);
  if (limA?.resolved && limB?.resolved) {
    line(X(s0), yDim, X(s1), yDim, `stroke="${accent}" stroke-width="0.25"`);
    for (const s of [s0, s1]) line(X(s), yDim - 1.5, X(s), yDim + 1.5, `stroke="${accent}" stroke-width="0.4"`);
    text((X(s0) + X(s1)) / 2, yDim - 1.8, `${mm(s1 - s0)} between ${face!.label}s of the return walls (${tag(weakestStatus([limA.basis, limB.basis]))})`, 2.9, `text-anchor="middle" fill="${accent}" font-weight="bold" data-dim="run"`);
  } else {
    text((X(0) + X(len)) / 2, yDim - 1.8, face ? `run between return faces: ? (${[...(limA?.missing ?? []), ...(limB?.missing ?? [])].slice(0, 2).join("; ")})` : `drawn length ${mm(len)} (no face of this side is shown)`, 2.55, `text-anchor="middle" fill="${face ? "#b00020" : ink}"`, DRAW.w - 12);
  }
  const xH = edge + 14;
  line(xH, Y(0), xH, Y(w.height), `stroke="${accent}" stroke-width="0.25"`);
  for (const h of [0, w.height]) line(xH - 1.5, Y(h), xH + 1.5, Y(h), `stroke="${accent}" stroke-width="0.4"`);
  text(xH + 4, Y(w.height / 2), `${mm(w.height)} ${tag(dimStatus(w.heightDefaulted))} wall height above ${datum}`, 2.8,
    `transform="rotate(-90 ${f1(xH + 4)} ${f1(Y(w.height / 2))})" text-anchor="middle" fill="${accent}" font-weight="bold"`, Math.max(70, w.height * k));
  labels.reserve({ x: xH + 2, y: Y(w.height / 2) }, 7, Math.max(70, w.height * k));
  for (const { p, no } of tags) labels.place(p, [no], ink, 3, 'data-role="fixture-tag"', "centre");
  for (const show of callouts) show();
  labels.finish();

  // ---- panel ----
  const { heading, row, gap } = notes(parts, elevationPanel, "… more: see the specification sheet");
  const acks = opts.acknowledged ?? [];
  if (acks.length) {
    heading(`Exported past ${acks.length} blocking finding(s)`);
    acks.forEach((a) => row(`• ${a.code} (${a.ref}), ${a.by}: ${a.reason}`, 2.25, 'fill="#b00020"'));
    gap();
  }
  heading(`Stage: ${opts.label}`);
  row(`Wall ${wallName(model, w)}, ${side} side, facing ${room?.label ?? "?"}. Same visible set as the stage plan; everything else hidden, not removed.`);
  row("Status: SC site-confirmed · M measured · PUB published · P proposed · E estimated · DER derived · MOD modelled · NAM named · ENT entered · DEF default · ? unknown", 2.25, `fill="#444"`);
  gap();
  heading("This face");
  if (!face) row("No face or layer of this side is shown: the wall is drawn at its drawn length only.");
  else {
    row(`Shown to: ${face.label}${face.layer ? ` (${face.layer})` : ""}${faceRes?.resolved ? `, ${mm(faceRes.offset!)} from the drawn line ${tag(faceRes.basis)}` : " (position ?)"}.`);
    for (const l of spec?.layers ?? []) if (vis.has(`wall:${w.id}:${side}:${l.id}`)) row(`${layerLabel(l)}: ${l.thickness?.value !== undefined ? `${mm(l.thickness.value)} ${tag(l.thickness.status)}` : "thickness ?"}. Extent on the face is not modelled; drawn over the full face.`);
    if (limA) row(`End A: ${limA.label}${limA.resolved ? ` at ${mm(limA.s!)} ${tag(limA.basis)} along the drawn line` : ": ?"}.`);
    if (limB) row(`End B: ${limB.label}${limB.resolved ? ` at ${mm(limB.s!)} ${tag(limB.basis)} along the drawn line` : ": ?"}.`);
    if (tileNote) row(tileNote);
  }
  if (opts.stopgap) { gap(); heading("STOPGAP VIEW: not recorded"); notRecordedLines(opts.stopgap).forEach((l) => row(l, 2.3, `fill="#b00020"`)); }
  if (floorRows.length) { gap(); heading("Floor at this wall"); floorRows.forEach((r) => row(r)); }
  if (placed.length) {
    gap();
    heading("Fixtures against this face");
    for (const p of placed) {
      const along = p.spanBasis ? `${fromA(p.s0, p.spanBasis)} to ${limA?.resolved ? mm(p.s1 - s0) : mm(p.s1)} ${tag(p.spanBasis)}` : "position along the face ? (no wall set-out recorded)";
      const up = p.z0 === undefined || p.z1 === undefined ? "height ?" : `${mm(p.z0)} ${tag(p.basis)} to ${mm(p.z1)} ${tag(p.topBasis ?? p.basis)} above ${datum}`;
      row(`${p.no} ${p.label}: ${along} · ${up} · ${p.heightNote}`, 2.3, de(`item:${p.item.id}`));
    }
  }
  if (spRows.length) { gap(); heading("Service points (AFF = above finished floor)"); spRows.forEach((r) => row(r.s, 2.3, r.extra)); }
  const refs = new Set([w.id, ...placed.map((p) => p.item.id), ...openings.map((o) => o.id)]);
  const shownEls = new Set(elements.filter((e) => refs.has(e.ref) && (e.side === undefined || e.side === side)).map((e) => e.id));
  const unresolved = opts.findings.filter((f) => f.severity === "advisory" && f.ref.split(",").some((r) => shownEls.has(r) || refs.has(r)));
  if (unresolved.length) { gap(); heading(`Unresolved on this face (${unresolved.length})`); unresolved.slice(0, 8).forEach((f) => row(`• ${f.message}`, 2.2, `fill="#7a3b00"`)); if (unresolved.length > 8) row(`… ${unresolved.length - 8} more: see the specification sheet`, 2.2, `fill="#666"`); }
  titleBlock(parts, elevationPanel, model, `Stage elevation: ${opts.label} · wall ${w.id}, ${side} side`,
    `Scale 1:${N} @ A3 · ${opts.date ? `Exported ${opts.date} · not a revision of A-01` : "PREVIEW, not exported"}`, opts.note);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PAPER.w}mm" height="${PAPER.h}mm" viewBox="0 0 ${PAPER.w} ${PAPER.h}" font-family="Arial, Helvetica, sans-serif" fill="${ink}" data-sheet="stage-elevation" data-wall="${esc(w.id)}" data-side="${side}" data-scale="${N}">`,
    `<metadata id="stage-view">${esc(JSON.stringify({ label: opts.label, surface: surfaceId(w, side), elements: elements.map((e) => e.id) }))}</metadata>`,
    `<rect width="${PAPER.w}" height="${PAPER.h}" fill="#fff"/>`,
    ...parts,
    `</svg>`,
  ].join("\n");
}

/** The finished floor at a plan point: the local plane level where falls are recorded, else the flat build-up. */
function localFinished(model: PlanModel, room: ReturnType<typeof roomBeside>, x: number | undefined, y: number | undefined, flat: ReturnType<typeof finishedLevel>): { level?: number; basis: string; datumOnly?: boolean } {
  if (room?.drainage?.planes.length && x !== undefined && y !== undefined) {
    const h = heightAt(room.drainage, x, y);
    if (h.level !== undefined) return { level: h.level, basis: h.basis };
  }
  // no floor build-up recorded at all: heights are read from the datum (the existing floor), and say so
  if (!room?.floorBuildUp) return { level: 0, basis: "estimated", datumOnly: true };
  return flat.resolved ? { level: flat.top, basis: flat.basis } : { basis: "unknown" };
}

/**
 * Bottom and top of a fixture above the room datum, and where each comes from. Unknown stays
 * unknown: a mounted piece's bottom is its recorded elevation, with that record's own status, and a
 * piece whose elevation is unrecorded is listed with "?" and not drawn, never placed from a
 * catalogue stand-in. A top is the bottom plus the envelope height, no stronger than either.
 */
function vertical(model: PlanModel, it: Item, room: ReturnType<typeof roomBeside>, flat: ReturnType<typeof finishedLevel>): Pick<Placed, "z0" | "z1" | "basis" | "topBasis" | "heightNote" | "dashed"> {
  const cat = catalogForItem(it);
  if (!cat) return { basis: "unknown", heightNote: `kind ${it.kind} unknown` };
  if (it.installation) {
    const r = installationReading(model, it);
    if (r.bottom === undefined) return { basis: "unknown", heightNote: `installation height unresolved (${r.missing.join(", ")})` };
    return { z0: r.bottom, z1: r.top ?? r.bottom + cat.h, basis: r.basis, topBasis: r.top !== undefined ? r.topBasis : weakestStatus([r.basis, envelopeStatus(it, ["h"])]), heightNote: `installation height above the named floor datum${cat.elevationNote ? `; bottom is the ${cat.elevationNote}` : ""}${r.limitations.length ? `; ${r.limitations.join(" ")}` : ""}` };
  }
  const floor = localFinished(model, room, it.x, it.y, flat);
  if (floor.level === undefined) return { basis: "unknown", heightNote: "finished floor level unknown here" };
  const on = floor.datumOnly ? "the existing floor (no floor build-up recorded)" : "the finished floor";
  const dashed = Boolean(cat.elevation || cat.stopgap);
  const heightStatus = envelopeStatus(it, ["h"]);
  let lift = 0;
  let liftStatus = floor.basis;
  if (cat.elevation) {
    // an elevation on the item's own record carries that record's status. A kind with no product
    // evidence attached is the owner's own entry. Where the item has product evidence and no
    // recorded elevation, the kind's figure is a stand-in nobody sourced: unknown, not drawn.
    const recorded = it.productSpecification?.fields.elevation;
    if (typeof recorded?.value === "number") { lift = recorded.value; liftStatus = weakestStatus([floor.basis, recorded.status ?? "unknown"]); }
    else if (!it.productSpecification && !it.productIdentity && !it.productId) { lift = cat.elevation; liftStatus = weakestStatus([floor.basis, "entered"]); }
    else return { basis: "unknown", heightNote: `elevation above ${on} is not recorded; the kind's catalogue stand-in is not used, so it is not drawn` };
  }
  const z0 = floor.level + lift;
  return {
    z0, z1: z0 + cat.h, basis: liftStatus, topBasis: weakestStatus([liftStatus, heightStatus]), ...(dashed ? { dashed: true } : {}),
    heightNote: cat.elevation ? `bottom at its recorded or entered elevation above ${on}; height from the kind's envelope${dashed ? " (dashed)" : ""}` : `stands on ${on}; height from the kind's envelope${dashed ? " (dashed)" : ""}`,
  };
}
