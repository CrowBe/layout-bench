/** Shared paper geometry for A-01 and stage plans. */
import type { PlanModel, Wall } from "../model/types";
import { catalogForItem } from "../model/catalog";
import { rectCorners, segLen, type ORect, type Pt } from "../model/geometry";
import { openingSpan } from "../model/issues";
import { jointExtensions, resolveFace, sideNormal } from "../model/faces";
import { anchorPose, roughIn, wallOccupied, wallOccupiedRect } from "../model/fixtures";
import { itemPolygon, pointNearPolygon } from "../model/outline";
import { clearanceRegions, installationReading, localPointReading } from "../model/installation";
import { accent, annotations, esc, f1, frame, halo, ink, lettering, mm, planPanel, pointColour, tag, wallName } from "./drawing";

const DRAW = { x: 12, y: 12, w: 248, h: 268 }; // drawing area
const SCALES = [10, 20, 25, 50, 100, 200];

/**
 * A wall's occupied rectangle, lengthened at each end to reach the far face of any wall that
 * meets it there, so corners close the way they do in 3D. `occupied` says what a wall takes up
 * across its thickness: by default the body plus any resolved build-up.
 */
export function joinedRect(model: PlanModel, w: Wall, occupied: (w: Wall) => { zMin: number; zMax: number } = wallOccupied): ORect {
  const r = occupiedRect(w, occupied(w));
  const [ea, eb] = jointExtensions(w, model.walls, other => {
    const { zMin, zMax } = occupied(other);
    return { z: (zMin + zMax) / 2, depth: zMax - zMin };
  });
  const len = segLen(w.ax, w.ay, w.bx, w.by) || 1;
  const d = { x: (w.bx - w.ax) / len, y: (w.by - w.ay) / len };
  const shift = (eb - ea) / 2;
  return { ...r, cx: r.cx + d.x * shift, cy: r.cy + d.y * shift, hw: r.hw + (ea + eb) / 2 };
}

/** wallOccupiedRect for any extent across the thickness. */
function occupiedRect(w: Wall, { zMin, zMax }: { zMin: number; zMax: number }): ORect {
  const r = wallOccupiedRect(w);
  const n = sideNormal(w, "right");
  const mid = (zMin + zMax) / 2;
  return { ...r, cx: (w.ax + w.bx) / 2 + n.x * mid, cy: (w.ay + w.by) / 2 + n.y * mid, hd: (zMax - zMin) / 2 };
}


export function planDrawing(model: PlanModel, parts: string[], label: string, title: string) {
  const text = lettering(parts);
  const labels = annotations(parts, planPanel);
  const line = (a: Pt, b: Pt, extra = "") => parts.push(`<line x1="${f1(a.x)}" y1="${f1(a.y)}" x2="${f1(b.x)}" y2="${f1(b.y)}" ${extra}/>`);
  const poly = (pts: Pt[], extra = "", output = parts) => output.push(`<polygon points="${pts.map((p) => `${f1(p.x)},${f1(p.y)}`).join(" ")}" ${extra}/>`);

  // ---- scale and placement ----
  const xs: number[] = [];
  const ys: number[] = [];
  for (const w of model.walls) for (const c of rectCorners(joinedRect(model, w))) { xs.push(c.x); ys.push(c.y); }
  for (const r of model.rooms) { xs.push(r.x, r.x + r.w); ys.push(r.y, r.y + r.h); }
  // fit the plan itself, wherever it was drawn; an empty plan gets a 1 m frame
  if (!xs.length) { xs.push(0, 1); ys.push(0, 1); }
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const margin = 24; // paper mm kept for dimensions
  const N = SCALES.find((n) => ((maxX - minX) * 1000) / n <= DRAW.w - 2 * margin && ((maxY - minY) * 1000) / n <= DRAW.h - 2 * margin) ?? SCALES[SCALES.length - 1];
  const k = 1000 / N;
  const ox = DRAW.x + (DRAW.w - (maxX - minX) * k) / 2;
  // A four-column key fits inside one A4 drawing page. Reserve its space on every
  // stage so switching layers never shifts the plan. Use local callouts on tall plans.
  const rows = Math.ceil(model.items.length / 4);
  const height = (maxY - minY) * k;
  const keyHeight = height + rows * 12 <= 202 ? rows * 12 : 0;
  const oy = DRAW.y + (DRAW.h - height - keyHeight) / 2 - 2;
  const P = (p: Pt): Pt => ({ x: ox + (p.x - minX) * k, y: oy + (p.y - minY) * k });
  const centre = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  frame(parts, planPanel, label, title, N, "Orientation not recorded.");
  const fixtureNo = new Map(model.items.map((it, i) => [it.id, `F${i + 1}`]));
  const serviceNo = new Map<string, string>();

  function walls(shown: Wall[], occupied = wallOccupied, attr = (id: string) => `data-wall="${esc(id)}"`) {
    for (const w of shown) {
      const rect = joinedRect(model, w, occupied);
      poly(rectCorners(rect).map(P), `fill="#b6c5cd" stroke="${ink}" stroke-width="0.45" ${attr(w.id)}`);
      if (w.ax === w.bx || w.ay === w.by) {
        const vertical = w.ax === w.bx;
        labels.reserve(P({ x: rect.cx, y: rect.cy }), (vertical ? rect.hd : rect.hw) * 2 * k, (vertical ? rect.hw : rect.hd) * 2 * k);
      }
    }
  }

  /** Place both opening readings together just outside the wall, parallel to its run. */
  function opening(o: PlanModel["openings"][number], w: Wall, ext: { zMin: number; zMax: number }, attr: string) {
    const [t0, t1] = openingSpan(w, o);
    const d = { x: w.bx - w.ax, y: w.by - w.ay };
    const n = sideNormal(w, "right");
    const at = (t: number, s: number) => P({ x: w.ax + d.x * t + n.x * s, y: w.ay + d.y * t + n.y * s });
    poly([at(t0, ext.zMin), at(t1, ext.zMin), at(t1, ext.zMax), at(t0, ext.zMax)], `fill="#fff" stroke="${ink}" stroke-width="0.3" ${attr}`);
    const side = (centre.x - w.ax) * n.x + (centre.y - w.ay) * n.y > 0 ? -1 : 1;
    const c = at((t0 + t1) / 2, (side > 0 ? ext.zMax : ext.zMin) + side * 3 / k);
    const angle = Math.atan2(d.y, d.x) * 180 / Math.PI;
    const upright = angle > 90 || angle < -90 ? angle + 180 : angle;
    const style = `transform="rotate(${f1(upright)} ${f1(c.x)} ${f1(c.y)})" fill="${ink}" ${halo}`;
    const status = o.widthDefaulted === undefined ? "?" : o.widthDefaulted ? "DEF" : "ENT";
    text(c.x - 3, c.y + 0.9, `${o.kind === "door" ? "D" : "W"} ${mm(o.width)} ${status}`, 2.7, `text-anchor="end" font-weight="bold" ${style}`);
    text(c.x - 1.5, c.y + 0.9, `c/l ${mm(o.t * Math.hypot(d.x, d.y))} ENT from A`, 2.45, style);
    const vertical = Math.abs(d.y) > Math.abs(d.x);
    labels.reserve(c, vertical ? 5 : 52, vertical ? 52 : 5);
  }

  function dimensions(shown: Wall[]) {
    for (const w of shown) {
      const len = segLen(w.ax, w.ay, w.bx, w.by);
      const mid = { x: (w.ax + w.bx) / 2, y: (w.ay + w.by) / 2 };
      const nr = sideNormal(w, "right");
      const outward = (centre.x - mid.x) * nr.x + (centre.y - mid.y) * nr.y > 0 ? { x: -nr.x, y: -nr.y } : nr;
      const offset = (p: Pt, amount: number) => ({ x: p.x + outward.x * amount, y: p.y + outward.y * amount });
      // Pull the dimensions in on tall plans to clear the title and scale strips.
      const distance = Math.max(7, Math.min(14, oy - 27));
      const a = offset(P({ x: w.ax, y: w.ay }), distance);
      const b = offset(P({ x: w.bx, y: w.by }), distance);
      line(a, b, `stroke="${accent}" stroke-width="0.25"`);
      for (const e of [a, b]) {
        line(offset(e, -8), offset(e, 1.6), 'stroke="#748e95" stroke-width="0.18"');
        line({ x: e.x - 1, y: e.y - 1 }, { x: e.x + 1, y: e.y + 1 }, `stroke="${accent}" stroke-width="0.45"`);
      }
      const angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      const upright = angle > 90 || angle < -90 ? angle + 180 : angle;
      const m = offset(P(mid), distance + 2.9);
      const onLine = (["left", "right"] as const).some((side) => {
        const f = resolveFace(w.sides?.[side], "existing");
        return f.resolved && Math.abs(f.offset!) < 1e-4;
      });
      const s = `${mm(len)} ENT · ${wallName(model, w)} A→B ${onLine ? "(existing surface)" : "(drawn line)"}`;
      text(m.x, m.y, s, 3.05, `text-anchor="middle" dominant-baseline="middle" font-weight="bold" fill="${accent}" ${halo} transform="rotate(${f1(upright)} ${f1(m.x)} ${f1(m.y)})" data-dim="${esc(w.id)}"`);
      const vertical = Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
      labels.reserve(m, vertical ? 7 : s.length * 1.85, vertical ? s.length * 1.85 : 7);
    }
  }

  function fixtures(visible?: Set<string>, dash = "") {
    const entries: { p: Pt; outline: Pt[]; no: string; name: string; details: string[]; small: boolean }[] = [];
    // Draw accessories over the host and any overlapping wall envelopes.
    const accessoryParts: string[] = [];
    for (const it of model.items) {
      const cat = catalogForItem(it);
      if (visible ? !visible.has(`item:${it.id}`) : !cat) continue;
      const pg = itemPolygon(it)?.map(P);
      if (!pg) continue;
      const style = cat?.stopgap ? ' stroke-dasharray="1.2 0.6"' : dash;
      const attr = visible ? `data-element="item:${esc(it.id)}"` : `data-item="${esc(it.id)}"`;
      poly(pg, `fill="#eef5f7" fill-opacity="0.83" stroke="${ink}" stroke-width="0.4"${style} ${attr}`, it.fittedTo ? accessoryParts : parts);
      if (visible && it.installationGeometry) {
        for (const r of clearanceRegions(model, it)) if (r.resolved) poly(r.polygon.map(P), `fill="none" stroke="#8c6496" stroke-dasharray="1 1" stroke-width="0.2" data-access="${esc(r.id)}"`);
        for (const p of it.installationGeometry.fixings ?? []) {
          const r = localPointReading(model, it, p);
          if (r.x === undefined || r.y === undefined) continue;
          const xy = P({ x: r.x, y: r.y });
          parts.push(`<circle cx="${f1(xy.x)}" cy="${f1(xy.y)}" r="0.7" fill="#8c6496" data-fixing="${esc(p.id)}"/>`);
          labels.reserve(xy, 2, 2);
        }
      }
      const details: string[] = [];
      const a = it.anchor;
      if (a && anchorPose(model, it).resolved) {
        details.push(visible
          ? `${mm(a.distance)} ${tag(a.status)} from ${a.from.toUpperCase()} · ${mm(a.gap)} ${tag(a.status)} off ${a.face}`
          : `${mm(a.distance)} from ${a.from.toUpperCase()} · ${mm(a.gap)} off ${a.face} ${tag(a.status)}`);
      }
      if (visible && it.installation) {
        const lv = installationReading(model, it);
        details.push(lv.bottom === undefined ? "INSTALLATION LEVEL ?" : `BOTTOM ${mm(lv.bottom)} ${tag(lv.basis)}`);
      }
      const p = P(it);
      const small = Math.min(cat?.w ?? 0, cat?.d ?? 0) * k < 6;
      // A fixture can carry its own tag, but a room name must clear its outline.
      // Thin parts such as glass screens exclude all labels.
      const dx = Math.max(...pg.map((q) => Math.abs(q.x - p.x)));
      const dy = Math.max(...pg.map((q) => Math.abs(q.y - p.y)));
      labels.reserve(p, Math.max(5, dx * 2), Math.max(5, dy * 2), !small);
      entries.push({ p, outline: pg, no: fixtureNo.get(it.id)!, name: cat?.label ?? it.kind, details, small });
    }
    parts.push(...accessoryParts);
    const services: { p: Pt; no: string; colour: string }[] = [];
    for (const it of model.items) {
      if (!visible && !catalogForItem(it)) continue;
      roughIn(model, it).forEach((r, i) => {
        const id = `item:${it.id}:sp:${r.pointId}`;
        if (visible && !visible.has(id)) return;
        const no = `${fixtureNo.get(it.id)}.${i + 1}`;
        serviceNo.set(id, no);
        if (r.x === undefined || r.y === undefined) return;
        const p = P({ x: r.x, y: r.y });
        const colour = pointColour(r.service);
        const attr = visible ? `data-element="${esc(id)}"` : `data-sp="${esc(`${it.id}:${r.pointId}`)}"`;
        parts.push(`<circle cx="${f1(p.x)}" cy="${f1(p.y)}" r="1.35" fill="${colour}" stroke="#fff" stroke-width="0.3" ${attr}/>`);
        labels.reserve(p, 3, 3);
        services.push({ p, no, colour });
      });
    }
    if (entries.length && keyHeight) {
      const y = 264 - Math.ceil(entries.length / 4) * 12;
      labels.reserve({ x: 136, y: (264 + y) / 2 }, 192, 264 - y);
      entries.forEach(({ no, name, details }, i) => {
        const x = 40 + (i % 4) * 48, top = y + Math.floor(i / 4) * 12;
        parts.push(`<line x1="${x}" x2="${x + 45}" y1="${top}" y2="${top}" stroke="#b3c4ce" stroke-width="0.22"/>`);
        text(x, top + 3.7, no, 2.9, `font-weight="bold" fill="${accent}"`);
        text(x + 7.5, top + 3.7, name, 2.75, `font-weight="bold" fill="${ink}"`, 37);
        details.forEach((s, j) => text(x, top + 7 + j * 3.1, s, 2.35, `fill="${ink}"`, 45));
      });
    }
    const smallItems = entries.filter((e) => e.small);
    for (const { p, no, small, details, outline } of entries.sort((a, b) => Number(a.small) - Number(b.small))) {
      // The centre of a cabinet can project onto the basin mixer below it.
      // Find a clear point on the cabinet so both leaders never identify the mixer.
      const covered = (q: Pt) => smallItems.some((e) => pointNearPolygon(q, e.outline, 0.5));
      const anchor = !small && covered(p)
        ? [{ x: p.x, y: p.y - 8 }, { x: p.x, y: p.y + 8 }, { x: p.x - 8, y: p.y }, { x: p.x + 8, y: p.y }]
          .find((q) => pointNearPolygon(q, outline, 0) && !covered(q)) ?? p
        : p;
      labels.place(anchor, keyHeight ? [no] : [no, ...details], ink, 3.15, 'data-role="fixture-tag"', small ? "side" : "centre");
    }
    for (const { p, no, colour } of services) labels.place(p, [no], colour, 2.55, 'data-role="service-tag"');
  }

  return { text, line, poly, P, N, k, labels, fixtureNo, serviceNo, walls, opening, dimensions, fixtures, keyHeight };
}
