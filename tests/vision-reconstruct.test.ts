import { beforeEach, describe, expect, it } from "vitest";
import { actions, store } from "../src/model/store";
import { checkModel } from "../src/model/issues";
import { buildPlan } from "../src/three/build";
import { A4_LONG_M, A4_SHORT_M, type Quad } from "../src/vision/homography";
import {
  commitReconstructionToStore,
  reconstructRoom,
  type KeyframeAnnotations,
} from "../src/vision/reconstruct";
import type { Pt } from "../src/model/geometry";

function makeCam(
  eye: [number, number, number],
  target: [number, number, number],
  width = 1280,
  height = 720,
  focalPx = 880,
) {
  const cx = width / 2;
  const cy = height / 2;
  const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: number[], b: number[]) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const norm = (a: number[]) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return [a[0] / l, a[1] / l, a[2] / l];
  };
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const zAxis = norm(sub(target, eye));
  const xAxis = norm(cross(zAxis, [0, 0, 1]));
  const yAxis = norm(cross(zAxis, xAxis));

  const project = (p: [number, number, number]): Pt => {
    const d = sub(p, eye);
    const xc = dot(xAxis, d);
    const yc = dot(yAxis, d);
    const zc = dot(zAxis, d);
    return { x: focalPx * (xc / zc) + cx, y: focalPx * (yc / zc) + cy };
  };
  return { width, height, project };
}

describe("room reconstruction and Layout Bench store commit", () => {
  beforeEach(() => {
    actions.clearModel();
    store.setState({ undoStack: [] });
  });

  it("reconstructs a 3.20 × 2.40 m room with ceiling height, door, and fixture and builds a valid 3D scene", () => {
    const cam = makeCam([-0.7, -1.4, 1.5], [1.6, 1.3, 0.5]);
    const a4Corners: Quad = [
      cam.project([0.8, 0.5, 0]),
      cam.project([0.8 + A4_SHORT_M, 0.5, 0]),
      cam.project([0.8 + A4_SHORT_M, 0.5 + A4_LONG_M, 0]),
      cam.project([0.8, 0.5 + A4_LONG_M, 0]),
    ];
    // Second A4 sheet elsewhere on the floor for automatic scale cross-check
    const a4Second: Quad = [
      cam.project([1.9, 1.2, 0]),
      cam.project([1.9 + A4_LONG_M, 1.2, 0]),
      cam.project([1.9 + A4_LONG_M, 1.2 + A4_SHORT_M, 0]),
      cam.project([1.9, 1.2 + A4_SHORT_M, 0]),
    ];

    const kf: KeyframeAnnotations = {
      id: "kf_1",
      label: "Frame 1.0s",
      width: cam.width,
      height: cam.height,
      a4Sheets: [
        { id: "a4_1", label: "A4 #1", surface: "floor", orientation: "portrait", corners: a4Corners, autoDetected: true, confidence: 0.92 },
        { id: "a4_2", label: "A4 #2", surface: "floor", orientation: "landscape", corners: a4Second, autoDetected: true, confidence: 0.85 },
      ],
      floorCorners: [
        { id: "c1", label: "C1", pixel: cam.project([0, 0, 0]) },
        { id: "c2", label: "C2", pixel: cam.project([3.2, 0, 0]) },
        { id: "c3", label: "C3", pixel: cam.project([3.2, 2.4, 0]) },
        { id: "c4", label: "C4", pixel: cam.project([0, 2.4, 0]) },
      ],
      heights: [
        { id: "h1", cornerLabel: "C3", topPixel: cam.project([3.2, 2.4, 2.62]) },
      ],
      openings: [
        {
          id: "d1",
          kind: "door",
          wallStartLabel: "C1",
          wallEndLabel: "C2",
          jambAPixel: cam.project([1.1, 0, 0]),
          jambBPixel: cam.project([1.92, 0, 0]),
          headPixel: cam.project([1.1, 0, 2.04]),
        },
      ],
      fixtures: [
        { id: "f1", kind: "toilet", pixel: cam.project([2.6, 1.8, 0]), rotationDeg: 90 },
      ],
    };

    const room = reconstructRoom([kf], { orthogonalize: true });
    expect(room.ok).toBe(true);
    expect(room.walls).toHaveLength(4);
    expect(room.bounds).not.toBeNull();
    // Exact 3.20 × 2.40 m interior dimensions
    expect(Math.max(room.bounds!.w, room.bounds!.h)).toBeCloseTo(3.2, 2);
    expect(Math.min(room.bounds!.w, room.bounds!.h)).toBeCloseTo(2.4, 2);
    expect(room.ceilingHeightM).toBeCloseTo(2.62, 2);
    expect(room.diagnostics.secondaryA4DiscrepancyPct).toBeLessThan(0.5);
    expect(room.openings).toHaveLength(1);
    expect(room.openings[0].widthM).toBeCloseTo(0.82, 2);
    expect(room.openings[0].heightM).toBeCloseTo(2.04, 2);
    expect(room.fixtures).toHaveLength(1);

    // Commit into Layout Bench's Zustand store
    const commit = commitReconstructionToStore(room, {
      roomLabel: "Scanned Studio",
      floorFinish: "tile",
      replaceModel: true,
    });
    expect(commit.ok).toBe(true);
    expect(commit.wallIds).toHaveLength(4);
    expect(commit.openingIds).toHaveLength(1);
    expect(commit.itemIds).toHaveLength(1);

    const model = store.getState().model;
    expect(model.walls).toHaveLength(4);
    expect(model.openings).toHaveLength(1);
    expect(model.rooms).toHaveLength(1);
    expect(model.items).toHaveLength(1);

    // Unknown stays unknown: wall thickness is defaulted (not measured from interior video),
    // while measured ceiling height is NOT defaulted, and interior face carries "estimated" status.
    for (const w of model.walls) {
      expect(w.thicknessDefaulted).toBe(true);
      expect(w.heightDefaulted).toBe(false);
      expect(w.sides?.right?.existing?.status).toBe("estimated");
      expect(w.sides?.right?.existing?.source).toContain("video-a4-homography");
    }

    // No structural geometry errors (no overlaps, no crossings, no loose ends)
    const errors = checkModel(model).filter((i) => i.severity === "error");
    expect(errors).toEqual([]);

    // Builds cleanly into a Three.js 3D scene
    const built = buildPlan(model);
    expect(built.group.children.length).toBeGreaterThan(0);

    // Single-step Undo restores the pre-scan blank canvas
    const undoRes = actions.undo();
    expect(undoRes.ok).toBe(true);
    expect(store.getState().model.walls).toHaveLength(0);
  });

  it("fuses two overlapping floor keyframes with separate A4 sheets via Procrustes alignment", () => {
    // Keyframe 1 sees corners C1, C2, C3 with A4 #1
    const cam1 = makeCam([-0.6, -1.2, 1.5], [1.8, 0.8, 0.2]);
    const kf1: KeyframeAnnotations = {
      id: "kf_a",
      label: "View A",
      width: cam1.width,
      height: cam1.height,
      a4Sheets: [
        {
          id: "a4_a",
          label: "A4 #1",
          surface: "floor",
          orientation: "portrait",
          corners: [
            cam1.project([0.7, 0.4, 0]),
            cam1.project([0.7 + A4_SHORT_M, 0.4, 0]),
            cam1.project([0.7 + A4_SHORT_M, 0.4 + A4_LONG_M, 0]),
            cam1.project([0.7, 0.4 + A4_LONG_M, 0]),
          ],
          autoDetected: true,
        },
      ],
      floorCorners: [
        { id: "c1", label: "C1", pixel: cam1.project([0, 0, 0]) },
        { id: "c2", label: "C2", pixel: cam1.project([3.5, 0, 0]) },
        { id: "c3", label: "C3", pixel: cam1.project([3.5, 2.1, 0]) },
      ],
      heights: [],
      openings: [],
      fixtures: [],
    };

    // Keyframe 2 from opposite side sees C2, C3, C4 with A4 #2 rotated arbitrarily
    const cam2 = makeCam([4.1, 3.2, 1.45], [1.4, 1.0, 0.2]);
    const kf2: KeyframeAnnotations = {
      id: "kf_b",
      label: "View B",
      width: cam2.width,
      height: cam2.height,
      a4Sheets: [
        {
          id: "a4_b",
          label: "A4 #2",
          surface: "floor",
          orientation: "landscape",
          corners: [
            cam2.project([2.0, 1.3, 0]),
            cam2.project([2.0 + A4_LONG_M, 1.3, 0]),
            cam2.project([2.0 + A4_LONG_M, 1.3 + A4_SHORT_M, 0]),
            cam2.project([2.0, 1.3 + A4_SHORT_M, 0]),
          ],
          autoDetected: true,
        },
      ],
      floorCorners: [
        { id: "c2b", label: "C2", pixel: cam2.project([3.5, 0, 0]) },
        { id: "c3b", label: "C3", pixel: cam2.project([3.5, 2.1, 0]) },
        { id: "c4b", label: "C4", pixel: cam2.project([0, 2.1, 0]) },
      ],
      heights: [],
      openings: [],
      fixtures: [],
    };

    const room = reconstructRoom([kf1, kf2], { orthogonalize: true });
    expect(room.ok).toBe(true);
    expect(room.diagnostics.keyframesUsed).toBe(2);
    expect(room.diagnostics.a4SheetsUsed).toBe(2);
    expect(room.diagnostics.multiFrameRmsM).not.toBeNull();
    expect(room.diagnostics.multiFrameRmsM!).toBeLessThan(0.005);
    expect(Math.max(room.bounds!.w, room.bounds!.h)).toBeCloseTo(3.5, 2);
    expect(Math.min(room.bounds!.w, room.bounds!.h)).toBeCloseTo(2.1, 2);

    // Ceiling height was not observed -> remains undefined so Layout Bench flags heightDefaulted
    expect(room.ceilingHeightM).toBeUndefined();
    const commit = commitReconstructionToStore(room, { replaceModel: true });
    expect(commit.ok).toBe(true);
    expect(store.getState().model.walls.every((w) => w.heightDefaulted === true)).toBe(true);
  });

  it("reconstructs a room from two orthogonal wall-mounted A4 keyframes with a window", () => {
    // Camera facing Wall 1 (lies on Y = 0 plane, X along wall 0..2.80 m, Z up 0..2.50 m)
    const camW1 = makeCam([1.4, -2.5, 1.25], [1.4, 0, 1.25]);
    const kfW1: KeyframeAnnotations = {
      id: "w1",
      label: "North Wall",
      width: camW1.width,
      height: camW1.height,
      a4Sheets: [
        {
          id: "a4_w1",
          label: "A4 Wall 1",
          surface: "wall",
          orientation: "portrait",
          corners: [
            camW1.project([0.5, 0, 1.5]),
            camW1.project([0.5 + A4_SHORT_M, 0, 1.5]),
            camW1.project([0.5 + A4_SHORT_M, 0, 1.5 - A4_LONG_M]),
            camW1.project([0.5, 0, 1.5 - A4_LONG_M]),
          ],
          autoDetected: true,
        },
      ],
      floorCorners: [],
      heights: [],
      openings: [],
      fixtures: [],
      wallTrace: {
        order: 0,
        turnDeg: 90,
        leftPixel: camW1.project([0, 0, 0]),
        rightPixel: camW1.project([2.8, 0, 0]),
        floorPixel: camW1.project([1.4, 0, 0]),
        ceilingPixel: camW1.project([1.4, 0, 2.5]),
        openings: [
          {
            id: "win1",
            kind: "window",
            p1: camW1.project([1.0, 0, 2.1]),
            p2: camW1.project([2.2, 0, 1.0]),
          },
        ],
      },
    };

    // Camera facing Wall 2 (length 2.20 m, height 2.50 m)
    const camW2 = makeCam([1.1, -2.4, 1.25], [1.1, 0, 1.25]);
    const kfW2: KeyframeAnnotations = {
      id: "w2",
      label: "East Wall",
      width: camW2.width,
      height: camW2.height,
      a4Sheets: [
        {
          id: "a4_w2",
          label: "A4 Wall 2",
          surface: "wall",
          orientation: "portrait",
          corners: [
            camW2.project([0.6, 0, 1.5]),
            camW2.project([0.6 + A4_SHORT_M, 0, 1.5]),
            camW2.project([0.6 + A4_SHORT_M, 0, 1.5 - A4_LONG_M]),
            camW2.project([0.6, 0, 1.5 - A4_LONG_M]),
          ],
          autoDetected: true,
        },
      ],
      floorCorners: [],
      heights: [],
      openings: [],
      fixtures: [],
      wallTrace: {
        order: 1,
        turnDeg: 90,
        leftPixel: camW2.project([0, 0, 0]),
        rightPixel: camW2.project([2.2, 0, 0]),
        floorPixel: camW2.project([1.1, 0, 0]),
        ceilingPixel: camW2.project([1.1, 0, 2.5]),
        openings: [],
      },
    };

    const room = reconstructRoom([kfW1, kfW2], { orthogonalize: true });
    expect(room.ok).toBe(true);
    expect(room.diagnostics.mode).toBe("wall");
    expect(Math.max(room.bounds!.w, room.bounds!.h)).toBeCloseTo(2.8, 2);
    expect(Math.min(room.bounds!.w, room.bounds!.h)).toBeCloseTo(2.2, 2);
    expect(room.ceilingHeightM).toBeCloseTo(2.5, 2);
    expect(room.openings).toHaveLength(1);
    expect(room.openings[0].kind).toBe("window");
    expect(room.openings[0].widthM).toBeCloseTo(1.2, 2);
    expect(room.openings[0].sillM).toBeCloseTo(1.0, 2);
    expect(room.openings[0].heightM).toBeCloseTo(1.1, 2);
  });
});
