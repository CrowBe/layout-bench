import { catalogForItem } from "../model/catalog";
import { surfaces } from "../model/drainage";
import { known, sideNormal, wallBody } from "../model/faces";
import type { RoughInReading } from "../model/fixtures";
import { formatMm, segPoint, wallAsRect, type Pt } from "../model/geometry";
import { localPointReading } from "../model/installation";
import { openingSpan } from "../model/issues";
import { itemPolygon } from "../model/outline";
import type { Item, PlanModel, Quantity } from "../model/types";
import { grateOutline, wasteProduct } from "../model/wasteProduct";
import {
  bounds, boxesOverlap, centre, fixtureLabel, freeBox, layoutRoomLabel, planFontPx, ROOM_FONT_FAMILY,
  scaledBox, textBox, textWidthPx, wallDimension, type PxBox,
} from "./planLabels";

type ServicePoint = { it: Item; r: RoughInReading };
type Note = { box: PxBox; text: string; title: string; color: string; font: number };
const level = (v: number) => `${v >= 0 ? "+" : "−"}${formatMm(Math.abs(v))} mm`;
const reading = (q?: Quantity) => known(q) ? `${level(q.value)} · ${q.status}` : "level ?";
const services = { water: "Water", power: "Power", waste: "Waste" };

/** Allocate space once per layout, in reading order. All boxes include their halo.
 * A label may yield to a more important mark, but a physical point never moves. */
export function planAnnotations(model: PlanModel, scale: number, points: ServicePoint[], selectedRoomId: string | null, view: PxBox) {
  const px = (p: Pt) => ({ x: p.x * scale, y: p.y * scale });
  const occupied = points.map(({ r }) => bounds([px({ x: r.x!, y: r.y! })], 6));
  const fixtures = model.items.flatMap((it) => {
    for (const fixing of it.installationGeometry?.fixings ?? []) {
      const { x, y } = localPointReading(model, it, fixing);
      if (x !== undefined && y !== undefined) occupied.push(bounds([px({ x, y })], 4));
    }
    const cat = catalogForItem(it), polygon = itemPolygon(it)?.map(px);
    return cat && polygon ? [{ id: it.id, cat, polygon, box: bounds(polygon) }] : [];
  });
  const footprints = fixtures.map((f) => f.box);
  const dimensions = new Map<string, NonNullable<ReturnType<typeof wallDimension>>>();
  const rooms = new Map<string, NonNullable<ReturnType<typeof layoutRoomLabel>>>();
  const items = new Map<string, NonNullable<ReturnType<typeof fixtureLabel>>>();
  const notes = new Map<string, Note[]>();
  const heating = new Map<number, PxBox>();
  const serviceLabels = new Map<RoughInReading, { end: Pt; box: PxBox; text: string; font: number }>();

  const walls = new Map(model.walls.map((wall) => [wall.id, wall]));
  for (const door of model.openings) {
    const wall = walls.get(door.wallId);
    if (!wall || door.kind !== "door") continue;
    const n = sideNormal(wall, door.side ?? "right");
    const span = openingSpan(wall, door).map((t) =>
      segPoint({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, t));
    const swing = span.map((p) => ({ x: p.x + n.x * door.width, y: p.y + n.y * door.width }));
    occupied.push(bounds([...span, ...swing].map(px)));
  }
  for (const w of model.walls) {
    const { z, depth } = wallBody(w);
    const n = sideNormal(w, "right");
    const a = px({ x: w.ax + z * n.x, y: w.ay + z * n.y });
    const b = px({ x: w.bx + z * n.x, y: w.by + z * n.y });
    const thickness = Math.max(3, depth * scale);
    const box = bounds([a, b], thickness / 2);
    // A diagonal wall's axis-aligned bounding box alone could obscure a whole room.
    if (a.x !== b.x && a.y !== b.y) box.oriented = wallAsRect(a.x, a.y, b.x, b.y, thickness);
    occupied.push(box);
  }
  for (const w of model.walls) {
    const d = wallDimension(w, model.rooms, scale, [...occupied, ...footprints]);
    if (d) {
      dimensions.set(w.id, d);
      occupied.push(d.box);
    }
  }
  for (const room of model.rooms) {
    for (const w of room.drainage?.wastes ?? []) {
      const grate = grateOutline(w, wasteProduct(w));
      const line = [{ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }];
      occupied.push(bounds((grate ?? line).map(px), grate ? 1 : w.kind === "point" ? 7 : 3));
    }
    for (const plane of room.drainage?.planes ?? []) {
      for (const c of plane.controls) occupied.push(bounds([px(c)], 4));
    }
    if (room.id === selectedRoomId && room.heating) {
      const path = room.heating.path.map(px);
      occupied.push(...path.map((p) => bounds([p], 3)));
      path.forEach((p, i) => {
        // Keep the number next to its own point, favouring the side outside the cable run.
        const w = textWidthPx(String(i + 1), 10, ROOM_FONT_FAMILY, 600) + 3;
        const left = { x: p.x - w - 6, y: p.y - 6.5, w, h: 13 };
        const right = { ...left, x: p.x + 6 };
        const goesRight = path[i - 1]?.x > p.x || path[i + 1]?.x > p.x;
        const choices = goesRight ? [left, right] : [right, left];
        const box = choices.find((b) => ![...occupied, ...footprints].some((o) => boxesOverlap(b, o, 1)));
        if (box) {
          heating.set(i, box);
          occupied.push(box);
        }
      });
    }
  }

  for (const room of model.rooms) {
    const label = layoutRoomLabel(room, scale, [...occupied, ...footprints]);
    if (label) {
      rooms.set(room.id, label);
      occupied.push(label.box);
    }
  }
  // Draw text only on visible portions of footprints, including rotated and mirrored outlines.
  for (let i = fixtures.length - 1; i >= 0; i--) {
    const { id, cat, polygon, box } = fixtures[i];
    const label = fixtureLabel(cat.label, polygon, scale, occupied);
    if (label) items.set(id, label);
    occupied.push(box);
  }

  const font = planFontPx(scale, 0.1, 10, 13);
  for (const room of model.rooms) {
    const drainage = room.drainage;
    if (!drainage) continue;
    const labels: Note[] = [];
    notes.set(room.id, labels);
    const note = (area: PxBox, choices: string[], color: string, title = choices[0]) => {
      for (const text of choices) {
        const box = freeBox(area, textBox(text, font, area), occupied);
        if (!box) continue;
        occupied.push(box);
        labels.push({ box, text, title, color, font });
        break;
      }
    };
    // A compact caption keeps the whole reading (including status) or yields to the marker.
    const floor = scaledBox(room, scale);
    const near = (p: Pt) => {
      const x = Math.max(floor.x, p.x - 150), y = Math.max(floor.y, p.y - 55);
      return { x, y, w: Math.min(floor.x + floor.w, p.x + 150) - x, h: Math.min(floor.y + floor.h, p.y + 55) - y };
    };
    for (const w of drainage.wastes) {
      const at = px({ x: (w.ax + w.bx) / 2, y: (w.ay + w.by) / 2 });
      const value = reading(w.level);
      const kind = w.kind === "linear" ? "Channel" : "Drain";
      const area = near(at);
      note(area, [`${w.label} · ${value}`, `${kind} · ${value}`], "#3d4144");
    }
    const map = surfaces(drainage);
    for (const plane of drainage.planes) {
      const surface = map.get(plane.id)!;
      const mid = centre(plane);
      const z = surface.level(mid.x, mid.y);
      const fall = surface.fall;
      const slope = fall === undefined ? "Fall ?" : fall === 0 ? "Flat" : `${fall < 0 ? "Reverse fall" : "Fall"} 1:${Math.round(1 / Math.abs(fall))}`;
      const value = z === undefined ? "fall ?" : `${slope} · ${level(z)} · ${surface.basis}`;
      const full = `${plane.label} · ${value}`;
      const title = surface.resolved ? full : [plane.label, "unresolved", surface.unsupported, ...surface.missing].filter(Boolean).join(" · ");
      note(scaledBox(plane, scale), [full, z === undefined ? "Fall ?" : value], surface.resolved ? "#205c88" : "#993e32", title);
      for (const c of plane.controls) {
        note(near(px(c)), [`${c.label} · ${reading(c.level)}`, reading(c.level)], "#205c88");
      }
    }
  }

  // Run short leaders away from the host wall. The full rough-in description stays with its fixture.
  service: for (const { it, r } of points) {
    if (scale < 75) break;
    if (!it.anchor) continue;
    const wall = walls.get(it.anchor.wallId);
    if (!wall) continue;
    const n = sideNormal(wall, it.anchor.side);
    const x = r.x! * scale, y = r.y! * scale;
    const { z, depth } = wallBody(wall);
    const beyond = (depth / 2 + Math.abs(z)) * scale + (view.w < 500 ? 34 : 46);
    const distance = (x - wall.ax * scale) * n.x + (y - wall.ay * scale) * n.y + beyond;
    const end = { x: x - n.x * distance, y: y - n.y * distance };
    const kind = services[r.service], fixture = catalogForItem(it)?.label;
    for (const text of [fixture ? `${fixture} · ${kind}` : r.label, kind]) {
      // Stagger tightly spaced outlets just enough for their text to clear.
      for (const dy of [0, -6, 6]) {
        const tip = { x: end.x, y: end.y + dy };
        const box = textBox(text, font, tip);
        box.x -= Math.sign(n.x) * box.w / 2;
        if (box.x < view.x + 2 || box.x + box.w > view.x + view.w - 2 || box.y < view.y || box.y + box.h > view.y + view.h) continue;
        if (occupied.some((b) => boxesOverlap(box, b, 2))) continue;
        const leader = bounds([{ x, y }, tip]);
        if ([...dimensions.values(), ...serviceLabels.values()].some((label) => boxesOverlap(leader, label.box, 1))) continue;
        occupied.push(box);
        serviceLabels.set(r, { end: tip, box, text, font });
        continue service;
      }
    }
  }
  return { dimensions, rooms, items, notes, serviceLabels, heating };
}
