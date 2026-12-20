import { describe, expect, it } from "vitest";
import { detectA4Sheets, type RawImage } from "../src/vision/a4Detect";
import {
  A4_LONG_M,
  A4_SHORT_M,
  applyHomography,
  calibrateFromA4,
  estimateCameraPoseFromA4,
  estimateSharedFocalLength,
  measureVerticalHeight,
  refinePosePnP,
  type Quad,
} from "../src/vision/homography";
import { autoDetectWallBounds } from "../src/vision/roomAutoDetect";
import { commitReconstructionToStore, reconstructRoom, type KeyframeAnnotations } from "../src/vision/reconstruct";
import { checkModel } from "../src/model/issues";
import { actions, store } from "../src/model/store";
import { buildPlan } from "../src/three/build";
import type { Pt } from "../src/model/geometry";

/** Deterministic PRNG (Mulberry32) so Monte Carlo robustness tests are 100% reproducible. */
function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGaussian(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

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
  return { width, height, focalPx, project };
}

function drawQuad(img: RawImage, quad: Quad, rgb: [number, number, number]) {
  const inQuad = (px: number, py: number) => {
    let pos = 0, neg = 0;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const c = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
      if (c >= 0) pos++;
      if (c <= 0) neg++;
    }
    return pos === 4 || neg === 4;
  };
  const minX = Math.max(0, Math.floor(Math.min(...quad.map((p) => p.x))) - 1);
  const maxX = Math.min(img.width - 1, Math.ceil(Math.max(...quad.map((p) => p.x))) + 1);
  const minY = Math.max(0, Math.floor(Math.min(...quad.map((p) => p.y))) - 1);
  const maxY = Math.min(img.height - 1, Math.ceil(Math.max(...quad.map((p) => p.y))) + 1);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      let hits = 0;
      for (const ox of [0.25, 0.75]) {
        for (const oy of [0.25, 0.75]) {
          if (inQuad(x + ox, y + oy)) hits++;
        }
      }
      if (!hits) continue;
      const a = hits / 4;
      const i = (y * img.width + x) * 4;
      img.data[i] = Math.round(img.data[i] * (1 - a) + rgb[0] * a);
      img.data[i + 1] = Math.round(img.data[i + 1] * (1 - a) + rgb[1] * a);
      img.data[i + 2] = Math.round(img.data[i + 2] * (1 - a) + rgb[2] * a);
    }
  }
}

function makeBg(width: number, height: number, rgb: [number, number, number]): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const n = ((x * 11 + y * 17) % 9) - 4;
      data[i] = Math.max(0, Math.min(255, rgb[0] + n));
      data[i + 1] = Math.max(0, Math.min(255, rgb[1] + n));
      data[i + 2] = Math.max(0, Math.min(255, rgb[2] + n));
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

describe("vision pipeline robustness, Monte Carlo noise bounds, and complex room geometry", () => {
  it("cuts distant wall extrapolation error >3× via 6-DOF Levenberg-Marquardt PnP across 40 noisy Monte Carlo trials (±0.35 px jitter)", () => {
    const rng = makeRng(20261220);
    const cam = makeCam([-0.4, -1.1, 1.35], [1.4, 1.1, 0.1], 1280, 720, 880);
    const a4Clean = [
      cam.project([0.55, 0.35, 0]),
      cam.project([0.55 + A4_SHORT_M, 0.35, 0]),
      cam.project([0.55 + A4_SHORT_M, 0.35 + A4_LONG_M, 0]),
      cam.project([0.55, 0.35 + A4_LONG_M, 0]),
    ] as Quad;
    const c1Px = cam.project([0, 0, 0]);
    const c2Px = cam.project([3.2, 0, 0]);

    const dltErrorsMm: number[] = [];
    const pnpErrorsMm: number[] = [];
    for (let t = 0; t < 40; t++) {
      const noisy = a4Clean.map((p) => ({
        x: p.x + makeGaussian(rng) * 0.35,
        y: p.y + makeGaussian(rng) * 0.35,
      })) as Quad;
      const cal = calibrateFromA4(noisy, "portrait")!;
      const m1 = applyHomography(cal.Hinv, c1Px)!;
      const m2 = applyHomography(cal.Hinv, c2Px)!;
      dltErrorsMm.push(Math.abs(Math.hypot(m2.x - m1.x, m2.y - m1.y) - 3.2) * 1000);

      const pose = estimateCameraPoseFromA4(cal.H, cam.width, cam.height, cam.focalPx)!;
      const pnp = refinePosePnP(pose, noisy, "portrait")!;
      const r1 = applyHomography(pnp.homography.Hinv, c1Px)!;
      const r2 = applyHomography(pnp.homography.Hinv, c2Px)!;
      pnpErrorsMm.push(Math.abs(Math.hypot(r2.x - r1.x, r2.y - r1.y) - 3.2) * 1000);
    }
    dltErrorsMm.sort((a, b) => a - b);
    pnpErrorsMm.sort((a, b) => a - b);
    const dltP50 = dltErrorsMm[Math.floor(dltErrorsMm.length * 0.5)];
    const pnpP50 = pnpErrorsMm[Math.floor(pnpErrorsMm.length * 0.5)];
    const pnpP95 = pnpErrorsMm[Math.floor(pnpErrorsMm.length * 0.95)];

    expect(pnpP50).toBeLessThan(45);
    expect(pnpP95).toBeLessThan(95);
    expect(pnpP50).toBeLessThan(dltP50 / 3);
  });

  it("cuts vertical ceiling-height error when combining shared focal pooling + 6-DOF LM PnP + multi-view median across 4 noisy views", () => {
    const rng = makeRng(991122);
    const fTrue = 880;
    const cams = [
      makeCam([-0.7, -1.3, 1.45], [1.4, 1.2, 0.45], 1280, 720, fTrue),
      makeCam([2.2, -1.2, 1.4], [0.9, 1.1, 0.35], 1280, 720, fTrue),
      makeCam([0.1, -1.5, 1.5], [1.1, 0.9, 0.25], 1280, 720, fTrue),
      makeCam([1.8, -1.4, 1.55], [0.7, 1.0, 0.3], 1280, 720, fTrue),
    ];

    let singleErrSum = 0;
    let multiErrSum = 0;
    const trials = 15;
    for (let t = 0; t < trials; t++) {
      const quads = cams.map((cam) =>
        [
          cam.project([0.65, 0.45, 0]),
          cam.project([0.65 + A4_SHORT_M, 0.45, 0]),
          cam.project([0.65 + A4_SHORT_M, 0.45 + A4_LONG_M, 0]),
          cam.project([0.65, 0.45 + A4_LONG_M, 0]),
        ].map((p) => ({
          x: p.x + makeGaussian(rng) * 0.25,
          y: p.y + makeGaussian(rng) * 0.25,
        })) as Quad,
      );
      const hs = quads.map((q) => calibrateFromA4(q, "portrait")!);
      const shared = estimateSharedFocalLength(hs.map((h) => ({ H: h.H, width: 1280, height: 720 })));

      // Single-view noisy estimate from view 0 alone
      const floorPx0 = cams[0].project([2.8, 2.2, 0]);
      const ceilPx0 = cams[0].project([2.8, 2.2, 2.6]);
      const singlePose = estimateCameraPoseFromA4(hs[0].H, 1280, 720)!;
      const singleFloor = applyHomography(hs[0].Hinv, floorPx0)!;
      const hSingle = measureVerticalHeight(singlePose, singleFloor, ceilPx0)!;
      singleErrSum += Math.abs(hSingle.heightM - 2.6);

      // Multi-view shared-focal + 6-DOF LM PnP median across all 4 views
      const samples: number[] = [];
      for (let v = 0; v < cams.length; v++) {
        const fp = cams[v].project([2.8, 2.2, 0]);
        const cp = cams[v].project([2.8, 2.2, 2.6]);
        const initPose = estimateCameraPoseFromA4(hs[v].H, 1280, 720, shared?.focalPx)!;
        const pnp = refinePosePnP(initPose, quads[v], "portrait")!;
        const fm = applyHomography(pnp.homography.Hinv, fp)!;
        const hm = measureVerticalHeight(pnp.pose, fm, cp);
        if (hm) samples.push(hm.heightM);
      }
      samples.sort((a, b) => a - b);
      const medH = (samples[1] + samples[2]) / 2;
      multiErrSum += Math.abs(medH - 2.6);
    }

    expect(multiErrSum / trials).toBeLessThan(0.12);
    expect(multiErrSum).toBeLessThan(singleErrSum);
  });

  it("detects A4 sheets across rotations (0°, 35°, 90°, 140°), dim lighting, and warm incandescent tint", () => {
    const cam = makeCam([0.0, -1.25, 1.35], [0.0, 0.6, 0.0], 800, 600, 680);
    const scenarios: { angleDeg: number; bg: [number, number, number]; paper: [number, number, number] }[] = [
      { angleDeg: 0, bg: [92, 76, 62], paper: [242, 240, 236] },
      { angleDeg: 35, bg: [85, 72, 60], paper: [238, 236, 230] },
      { angleDeg: 90, bg: [70, 68, 65], paper: [165, 163, 160] }, // dim indoor room!
      { angleDeg: 140, bg: [105, 86, 58], paper: [244, 232, 206] }, // warm incandescent bulb tint!
    ];

    for (const sc of scenarios) {
      const rad = (sc.angleDeg * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const cx = 0.0;
      const cy = 0.55;
      const hw = A4_SHORT_M / 2;
      const hh = A4_LONG_M / 2;
      const local: [number, number][] = [
        [-hw, hh],
        [hw, hh],
        [hw, -hh],
        [-hw, -hh],
      ];
      const quad = local.map(([lx, ly]) => cam.project([cx + lx * c - ly * s, cy + lx * s + ly * c, 0])) as Quad;
      const img = makeBg(800, 600, sc.bg);
      drawQuad(img, quad, sc.paper);

      const dets = detectA4Sheets(img);
      expect(dets.length, `scenario angle=${sc.angleDeg}°`).toBeGreaterThanOrEqual(1);
      // Verify every true corner is matched within 3 px
      for (const tc of quad) {
        const minD = Math.min(...dets[0].corners.map((dc) => Math.hypot(dc.x - tc.x, dc.y - tc.y)));
        expect(minD, `corner accuracy at angle=${sc.angleDeg}°`).toBeLessThan(3.0);
      }
    }
  });

  it("auto-detects wall bounds AND both a bright window and a dark doorway on a calibrated wall", () => {
    // 3.60 m wide × 2.50 m tall wall on Y = 0
    const cam = makeCam([1.8, -3.5, 1.25], [1.8, 0, 1.25], 960, 640, 560);
    const img = makeBg(960, 640, [42, 38, 35]);

    // Main beige wall
    drawQuad(
      img,
      [cam.project([0, 0, 2.5]), cam.project([3.6, 0, 2.5]), cam.project([3.6, 0, 0]), cam.project([0, 0, 0])],
      [155, 145, 132],
    );
    // Bright window: X in [0.45..1.65] (1.20 m wide), Z in [1.00..2.10] (1.10 m tall, sill 1.00 m)
    drawQuad(
      img,
      [cam.project([0.45, 0, 2.1]), cam.project([1.65, 0, 2.1]), cam.project([1.65, 0, 1.0]), cam.project([0.45, 0, 1.0])],
      [238, 244, 250],
    );
    // Dark wooden door: X in [2.45..3.30] (0.85 m wide), Z in [0.00..2.00] (2.00 m tall, sill 0.00 m)
    drawQuad(
      img,
      [cam.project([2.45, 0, 2.0]), cam.project([3.3, 0, 2.0]), cam.project([3.3, 0, 0.0]), cam.project([2.45, 0, 0.0])],
      [68, 52, 40],
    );
    // White portrait A4 sheet taped in the clear plaster strip between window & door (X=1.95..2.16, Z=1.1..1.4)
    const a4Quad: Quad = [
      cam.project([1.95, 0, 1.4]),
      cam.project([1.95 + A4_SHORT_M, 0, 1.4]),
      cam.project([1.95 + A4_SHORT_M, 0, 1.4 - A4_LONG_M]),
      cam.project([1.95, 0, 1.4 - A4_LONG_M]),
    ];
    drawQuad(img, a4Quad, [248, 247, 244]);

    const cal = calibrateFromA4(a4Quad, "portrait")!;
    const res = autoDetectWallBounds(img, cal.H, cal.Hinv, "portrait");
    expect(res).not.toBeNull();
    expect(Math.abs(res!.estimatedLengthM - 3.6)).toBeLessThan(0.15);
    expect(Math.abs(res!.estimatedHeightM - 2.5)).toBeLessThan(0.15);

    const win = res!.openings.find((o) => o.kind === "window");
    const door = res!.openings.find((o) => o.kind === "door");
    expect(win).toBeDefined();
    expect(Math.abs(win!.widthM - 1.2)).toBeLessThan(0.12);
    expect(Math.abs(win!.heightM - 1.1)).toBeLessThan(0.12);
    expect(Math.abs(win!.sillM - 1.0)).toBeLessThan(0.12);
    expect(door).toBeDefined();
    expect(Math.abs(door!.widthM - 0.85)).toBeLessThan(0.12);
    expect(Math.abs(door!.heightM - 2.0)).toBeLessThan(0.15);
  });

  it("reconstructs a 6-wall L-shaped room cleanly with zero checkModel errors and valid 3D geometry", () => {
    actions.clearModel();
    const cam = makeCam([-1.0, -2.0, 2.2], [2.0, 1.5, 0.0], 1280, 720, 760);
    // 6-corner L-shaped room: 4.0 × 3.0 m minus a 1.5 × 1.2 m notch -> exact area 10.20 m²
    const lPoly: [number, number][] = [
      [0, 0],
      [4.0, 0],
      [4.0, 1.8],
      [2.5, 1.8],
      [2.5, 3.0],
      [0, 3.0],
    ];
    const kf: KeyframeAnnotations = {
      id: "l_room",
      label: "L-Room",
      width: cam.width,
      height: cam.height,
      a4Sheets: [
        {
          id: "a4_l",
          label: "A4 #1",
          surface: "floor",
          orientation: "portrait",
          corners: [
            cam.project([0.8, 0.7, 0]),
            cam.project([0.8 + A4_SHORT_M, 0.7, 0]),
            cam.project([0.8 + A4_SHORT_M, 0.7 + A4_LONG_M, 0]),
            cam.project([0.8, 0.7 + A4_LONG_M, 0]),
          ],
          autoDetected: true,
        },
      ],
      floorCorners: lPoly.map(([x, y], i) => ({
        id: `c${i + 1}`,
        label: `C${i + 1}`,
        pixel: cam.project([x, y, 0]),
      })),
      heights: [{ id: "h1", cornerLabel: "C2", topPixel: cam.project([4.0, 0, 2.55]) }],
      openings: [],
      fixtures: [],
    };

    const room = reconstructRoom([kf], { orthogonalize: true });
    expect(room.ok).toBe(true);
    expect(room.walls).toHaveLength(6);
    expect(room.areaM2).toBeCloseTo(10.2, 1);
    expect(room.ceilingHeightM).toBeCloseTo(2.55, 2);

    const commit = commitReconstructionToStore(room, { roomLabel: "L-Living", replaceModel: true });
    expect(commit.ok).toBe(true);
    const model = store.getState().model;
    expect(model.walls).toHaveLength(6);
    expect(checkModel(model).filter((i) => i.severity === "error")).toEqual([]);
    expect(buildPlan(model).group.children.length).toBeGreaterThan(0);
  });
});
