/** Plan annotations are laid out in SVG pixels. The measured positions stay in metres. */
import { roomOnSide, sideNormal, wallBody } from "../model/faces";
import { formatMm, satRectRect, segLen, segPoint, type ORect, type Pt } from "../model/geometry";
import { pointNearPolygon } from "../model/outline";
import type { Room, Wall } from "../model/types";

export const ROOM_FONT_FAMILY = "Inter, sans-serif";
export const DIM_FONT_FAMILY = "ui-monospace, monospace";

export function planFontPx(scale: number, perMetre: number, minPx: number, maxPx: number): number {
  return Math.min(maxPx, Math.max(minPx, Math.round(perMetre * scale)));
}

export function dimensionFontPx(scale: number): number {
  return planFontPx(scale, 0.22, 9, 18);
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

export function textWidthPx(text: string, fontSize: number, family: string, weight = 400): number {
  if (measureCtx === undefined) {
    measureCtx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  }
  if (!measureCtx) return text.length * fontSize * 0.56;
  measureCtx.font = `${weight} ${fontSize}px ${family}`;
  return measureCtx.measureText(text).width;
}

export interface PxBox extends Pt {
  w: number;
  h: number;
  /** Use the actual rotated obstacle after checking its bounding box. */
  oriented?: ORect;
}

export function boxesOverlap(a: PxBox, b: PxBox, gap: number): boolean {
  if (a.x >= b.x + b.w + gap || a.x + a.w + gap <= b.x || a.y >= b.y + b.h + gap || a.y + a.h + gap <= b.y) return false;
  if (!a.oriented && !b.oriented) return true;
  const rect = (box: PxBox) => box.oriented ?? {
    cx: box.x + box.w / 2, cy: box.y + box.h / 2, hw: box.w / 2, hd: box.h / 2, rot: 0,
  };
  return satRectRect(rect(a), rect(b), -gap);
}

export const centre = (b: PxBox) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

export function bounds(points: Pt[], pad = 0): PxBox {
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
  return { x, y, w: Math.max(...xs) + pad - x, h: Math.max(...ys) + pad - y };
}

export function textBox(text: string, font: number, at: Pt, family = ROOM_FONT_FAMILY): PxBox {
  // Leave space for the halo and the small difference between canvas and SVG metrics.
  const w = textWidthPx(text, font, family, 600) + 6, h = Math.ceil(font * 1.3) + 2;
  return { x: at.x - w / 2, y: at.y - h / 2, w, h };
}

export function scaledBox(b: PxBox, scale: number): PxBox {
  return { x: b.x * scale, y: b.y * scale, w: b.w * scale, h: b.h * scale };
}

/** Try the centre first, then progressively less central positions. Bound the work at any zoom. */
export function freeBox(area: PxBox, size: Pick<PxBox, "w" | "h">, occupied: PxBox[], polygon?: Pt[]): PxBox | undefined {
  const { w, h } = size;
  const dx = area.w - w - 4, dy = area.h - h - 4;
  if (dx < 0 || dy < 0) return;
  const near = occupied.filter((b) => boxesOverlap(area, b, 2));
  const steps = [0.5, 0.25, 0.75, 0, 1];
  for (const fy of steps) for (const fx of steps) {
    const x = area.x + 2 + fx * dx, y = area.y + 2 + fy * dy;
    const box = { x, y, w, h };
    if (near.some((b) => boxesOverlap(box, b, 2))) continue;
    if (polygon && ![x, x + w].every((px) => [y, y + h].every((py) => pointNearPolygon({ x: px, y: py }, polygon, 0)))) continue;
    return box;
  }
}

/** Prefer the side without a room, regardless of which end was drawn first.
 * Keep the number horizontal and dimension the drawn endpoints, even on sloping walls. */
export function wallDimension(wall: Wall, rooms: Room[], scale: number, occupied: PxBox[]) {
  const len = segLen(wall.ax, wall.ay, wall.bx, wall.by);
  if (!len) return;
  const text = formatMm(len), font = dimensionFontPx(scale);
  const mid = { x: (wall.ax + wall.bx) * scale / 2, y: (wall.ay + wall.by) * scale / 2 };
  const side = roomOnSide(wall, "left", rooms) !== null && roomOnSide(wall, "right", rooms) === null ? "right" : "left";
  const n = sideNormal(wall, side);
  const body = wallBody(wall);
  const half = Math.max(1.5, (body.depth / 2 + Math.abs(body.z)) * scale);
  const size = textBox(text, font, mid, DIM_FONT_FAMILY);
  const offset = half + 10 + (Math.abs(n.x) * size.w + Math.abs(n.y) * size.h) / 2;
  for (const distance of [offset, -offset, offset + size.h]) {
    const shift = { x: n.x * distance, y: n.y * distance };
    const a = { x: wall.ax * scale + shift.x, y: wall.ay * scale + shift.y };
    const b = { x: wall.bx * scale + shift.x, y: wall.by * scale + shift.y };
    const tick = (p: Pt) => `M${p.x - n.x * 4} ${p.y - n.y * 4}l${n.x * 8} ${n.y * 8}`;
    const span = Math.abs(n.y) * size.w + Math.abs(n.x) * size.h;
    const guide = len * scale > span + 20
      ? `M${a.x} ${a.y}L${b.x} ${b.y}${tick(a)}${tick(b)}` : undefined;
    // Shift along the guide to clear a door swing or another number before switching sides.
    for (const t of [0.5, 0.625, 0.375, 0.75, 0.25]) {
      if (t !== 0.5 && Math.min(t, 1 - t) * len * scale < span / 2 + 8) continue;
      const p = segPoint(a, b, t);
      const box = { x: p.x - size.w / 2, y: p.y - size.h / 2, w: size.w, h: size.h };
      if (!occupied.some((b) => boxesOverlap(box, b, 3))) return { text, box, font, guide };
    }
  }
}

export function layoutRoomLabel(room: Room, scale: number, occupied: PxBox[]) {
  const area = scaledBox(room, scale);
  const name = room.label;
  const size = `${(room.w * room.h).toFixed(1)} m²`;
  const start = planFontPx(scale, 0.28, 10, 24);
  for (let font = start; font >= 10; font--) {
    const sub = Math.max(10, Math.round(font * 0.66));
    const title = textBox(name, font, area), detail = textBox(size, sub, area);
    const box = freeBox(area, { w: Math.max(title.w, detail.w), h: title.h + detail.h }, occupied);
    if (box) return { name, font, size, sub, box };
  }
  // At thumbnail scale a name may be all that fits. Never squeeze a number or cut off a unit.
  const full = [...name];
  const letters = full.slice(0, Math.ceil(area.w));
  while (letters.length) {
    const short = letters.join("") + (letters.length < full.length ? "…" : "");
    const box = freeBox(area, textBox(short, 10, area), occupied);
    if (box) return { name: short, font: 10, size: "", sub: 10, box };
    letters.pop();
  }
}

export function fixtureLabel(label: string, polygon: Pt[], scale: number, occupied: PxBox[]) {
  const area = bounds(polygon);
  for (let font = planFontPx(scale, 0.15, 10, 15); font >= 10; font--) {
    const box = freeBox(area, textBox(label, font, area), occupied, polygon);
    if (box) return { box, font, text: label };
  }
}
