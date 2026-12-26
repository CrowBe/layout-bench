import { describe, expect, it } from "vitest";
import { planAnnotations } from "../src/editor/planAnnotations";
import type { Room, Wall } from "../src/model/types";
import {
  boxesOverlap,
  dimensionFontPx,
  fixtureLabel,
  wallDimension,
  layoutRoomLabel,
  textWidthPx,
} from "../src/editor/planLabels";

const wall = (id: string, ax: number, ay: number, bx: number, by: number): Wall => ({
  id, ax, ay, bx, by, thickness: 0.15, height: 2.7,
});

/** 2110 × 3020 mm bathroom, origin at the back-left corner. */
function bathroom(): { room: Room; walls: Wall[] } {
  const w = 2.11;
  const d = 3.02;
  return {
    room: { id: "room_bath", x: 0, y: 0, w, h: d, label: "Bathroom", floor: "tile" },
    walls: [
      wall("back", 0, 0, w, 0),
      wall("right", w, 0, w, d),
      wall("front", w, d, 0, d),
      wall("left", 0, d, 0, 0),
    ],
  };
}

function inside(inner: { x: number; y: number; w: number; h: number }, outer: { x: number; y: number; w: number; h: number }) {
  expect(inner.x).toBeGreaterThanOrEqual(outer.x - 0.5);
  expect(inner.y).toBeGreaterThanOrEqual(outer.y - 0.5);
  expect(inner.x + inner.w).toBeLessThanOrEqual(outer.x + outer.w + 0.5);
  expect(inner.y + inner.h).toBeLessThanOrEqual(outer.y + outer.h + 0.5);
}

describe("plan label fonts", () => {
  it("caps dimension text once the plan is zoomed in, and keeps a floor when zoomed out", () => {
    expect(dimensionFontPx(156.9)).toBe(18);
    expect(dimensionFontPx(95.4)).toBe(18);
    expect(dimensionFontPx(15)).toBe(9);
  });

  it("measures text without a canvas", () => {
    expect(textWidthPx("Bathroom", 10, "Inter, sans-serif")).toBeCloseTo("Bathroom".length * 10 * 0.56);
  });
});

describe("room labels", () => {
  it("keeps the bathroom name inside the room and clear of wall dimensions at auto-fit scale", () => {
    const { room, walls } = bathroom();
    const scale = 156.9;
    const dims = walls.map((w) => wallDimension(w, [room], scale, [])!);
    const label = layoutRoomLabel(room, scale, dims.map((d) => d.box))!;
    expect(label.font).toBeLessThanOrEqual(24);
    expect(label.font).toBeGreaterThanOrEqual(10);
    const roomBox = { x: room.x * scale, y: room.y * scale, w: room.w * scale, h: room.h * scale };
    inside(label.box, roomBox);
    for (const { box } of dims) {
      expect(boxesOverlap(label.box, box, 0)).toBe(false);
      expect(boxesOverlap(roomBox, box, 0)).toBe(false);
    }
  });

  it("finds space beside a diagonal wall inside its axis-aligned bounds", () => {
    const { room } = bathroom();
    const walls = [wall("diagonal", 0, 0, room.w, room.h)];
    const labels = planAnnotations(
      { name: "Diagonal", rooms: [room], walls, openings: [], items: [], underlay: null },
      160, [], null, { x: -50, y: -50, w: 640, h: 640 },
    );
    const box = labels.rooms.get(room.id)!.box;
    const slope = room.h / room.w;
    expect(box.y > (box.x + box.w) * slope || box.y + box.h < box.x * slope).toBe(true);
  });

  it("stays inside a wide room and remains at least 10px when zoomed out", () => {
    const room: Room = { id: "room_loft", x: 0, y: 0, w: 8, h: 6, label: "Living", floor: "oak" };
    const walls = [
      wall("n", 0, 0, 8, 0),
      wall("e", 8, 0, 8, 6),
      wall("s", 8, 6, 0, 6),
      wall("w", 0, 6, 0, 0),
    ];
    const fit = (scale: number) => layoutRoomLabel(room, scale, walls.map((w) => wallDimension(w, [room], scale, [])!.box))!;
    const fitted = fit(95.4);
    expect(fitted.font).toBe(24);
    inside(fitted.box, { x: 0, y: 0, w: 8 * 95.4, h: 6 * 95.4 });

    const zoomedOut = fit(15);
    expect(zoomedOut.font).toBeGreaterThanOrEqual(10);
    inside(zoomedOut.box, { x: 0, y: 0, w: 8 * 15, h: 6 * 15 });
  });
});

describe("wall dimensions", () => {
  it("keeps the same exterior side when drawn backwards and preserves tenths of a millimetre", () => {
    const { room } = bathroom();
    for (const w of [wall("a", 0, 0, 2.1105, 0), wall("b", 2.1105, 0, 0, 0)]) {
      const d = wallDimension(w, [room], 100, [])!;
      expect(d.text).toBe("2110.5");
      expect(d.box.y + d.box.h).toBeLessThan(0);
      expect(d.guide).toBeTruthy();
    }
  });

  it("moves the number along the guide to avoid a swing", () => {
    const { room, walls } = bathroom();
    const dimension = wallDimension(walls[2], [room], 100, [])!;
    const adjusted = wallDimension(walls[2], [room], 100, [dimension.box])!;
    expect(adjusted.guide).toBe(dimension.guide);
    expect(boxesOverlap(dimension.box, adjusted.box, 0)).toBe(false);
  });
});

describe("fixture labels", () => {
  const rect = (w: number, h: number) => [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];

  it("only draws names that fit the projected footprint and clear foreground fittings", () => {
    expect(fixtureLabel("Bath mixer", rect(400, 300), 90, [])).toBeDefined();
    expect(fixtureLabel("Bath mixer", rect(40, 300), 90, [])).toBeUndefined();
    expect(fixtureLabel("Bath mixer", rect(400, 8), 90, [])).toBeUndefined();
    const cabinet = { x: 50, y: 0, w: 30, h: 150 };
    const vanity = fixtureLabel("Vanity", rect(80, 150), 180, [cabinet])!;
    expect(boxesOverlap(vanity.box, cabinet, 0)).toBe(false);
    expect(fixtureLabel("Vanity", rect(80, 150), 180, [{ ...cabinet, x: 0, w: 80 }])).toBeUndefined();
  });
});

describe("drainage captions", () => {
  it("retains the source status and decimal precision and never fills in a missing level", () => {
    const { room, walls } = bathroom();
    room.drainage = {
      wastes: [
        { id: "w", label: "Outlet", kind: "point", ax: 1, ay: 0.5, bx: 1, by: 0.5, level: { value: 0.0005, status: "proposed" } },
      ],
      planes: [{ id: "p", label: "Shower", x: 0, y: 0, w: 2, h: 3, controls: [], wasteId: "w", fall: { value: 0.01, status: "proposed" } }],
    };
    const labels = () => planAnnotations(
      { name: "Survey", rooms: [room], walls, openings: [], items: [], underlay: null },
      185, [], null, { x: -100, y: -100, w: 800, h: 800 },
    ).notes.get(room.id)!.map((n) => n.text);
    expect(labels()).toEqual(["Outlet · +0.5 mm · proposed", "Shower · Fall 1:100 · +10.5 mm · proposed"]);
    delete room.drainage.wastes[0].level;
    expect(labels()).toEqual(["Outlet · level ?", "Shower · fall ?"]);
  });
});
