import { describe, expect, it } from "vitest";
import {
  A4_ASPECT,
  A4_LONG_M,
  A4_SHORT_M,
  align2DRigid,
  applyHomography,
  applyRigid2D,
  calibrateFromA4,
  estimateCameraPoseFromA4,
  estimateRectAspectRatio,
  measureVerticalHeight,
  orderQuadClockwise,
  project3DPoint,
  type Quad,
} from "../src/vision/homography";
import type { Pt } from "../src/model/geometry";

/**
 * Synthetic pinhole camera helper: places a camera at `eye` looking at `target`
 * in room coordinates where X,Y is the floor (Z = 0) and Z points straight UP.
 */
function makeSyntheticCamera(
  eye: [number, number, number],
  target: [number, number, number],
  width = 1280,
  height = 720,
  focalPx = 920,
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

  // Camera +Z looks toward target, +X right, +Y down (standard image coords)
  const zAxis = norm(sub(target, eye));
  const worldUp = [0, 0, 1];
  const xAxis = norm(cross(zAxis, worldUp));
  const yAxis = norm(cross(zAxis, xAxis)); // points down in image

  const project = (p: [number, number, number]): Pt => {
    const d = sub(p, eye);
    const xc = dot(xAxis, d);
    const yc = dot(yAxis, d);
    const zc = dot(zAxis, d);
    return { x: focalPx * (xc / zc) + cx, y: focalPx * (yc / zc) + cy };
  };

  return { width, height, focalPx, project };
}

describe("A4 planar homography and 3D camera pose", () => {
  it("recovers floor coordinates to sub-millimetre accuracy from a perspective A4 sheet", () => {
    const cam = makeSyntheticCamera([-0.6, -1.2, 1.55], [1.4, 1.3, 0.2]);
    // Portrait A4 sheet placed flat on the floor starting at (0.8, 0.6)
    const ox = 0.8;
    const oy = 0.6;
    const a4World: [number, number, number][] = [
      [ox, oy, 0],
      [ox + A4_SHORT_M, oy, 0],
      [ox + A4_SHORT_M, oy + A4_LONG_M, 0],
      [ox, oy + A4_LONG_M, 0],
    ];
    const a4Image = a4World.map(cam.project) as Quad;

    const cal = calibrateFromA4(a4Image, "portrait");
    expect(cal).not.toBeNull();
    expect(cal!.reprojErrorPx).toBeLessThan(1e-4);

    // Check 4 room corners of a 3.20 m × 2.40 m room projected through the camera
    const roomWorld: [number, number][] = [
      [0, 0],
      [3.2, 0],
      [3.2, 2.4],
      [0, 2.4],
    ];
    for (const [wx, wy] of roomWorld) {
      const px = cam.project([wx, wy, 0]);
      const rec = applyHomography(cal!.Hinv, px);
      expect(rec).not.toBeNull();
      // In A4 local frame, origin is at (ox, oy)
      expect(rec!.x + ox).toBeCloseTo(wx, 4);
      expect(rec!.y + oy).toBeCloseTo(wy, 4);
    }
  });

  it("classifies portrait vs landscape A4 aspect ratio under perspective tilt", () => {
    const cam = makeSyntheticCamera([0.2, -1.4, 1.4], [0.5, 0.8, 0]);
    const portraitImg = [
      cam.project([0.4, 0.5, 0]),
      cam.project([0.4 + A4_SHORT_M, 0.5, 0]),
      cam.project([0.4 + A4_SHORT_M, 0.5 + A4_LONG_M, 0]),
      cam.project([0.4, 0.5 + A4_LONG_M, 0]),
    ] as Quad;

    const pInfo = estimateRectAspectRatio(portraitImg, cam.width, cam.height, cam.focalPx);
    expect(pInfo).not.toBeNull();
    expect(pInfo!.suggestedOrientation).toBe("portrait");
    expect(pInfo!.ratioError).toBeLessThan(0.02);
    expect(pInfo!.aspect).toBeCloseTo(1 / A4_ASPECT, 2);

    const landscapeImg = [
      cam.project([0.4, 0.5, 0]),
      cam.project([0.4 + A4_LONG_M, 0.5, 0]),
      cam.project([0.4 + A4_LONG_M, 0.5 + A4_SHORT_M, 0]),
      cam.project([0.4, 0.5 + A4_SHORT_M, 0]),
    ] as Quad;
    const lInfo = estimateRectAspectRatio(landscapeImg, cam.width, cam.height, cam.focalPx);
    expect(lInfo).not.toBeNull();
    expect(lInfo!.suggestedOrientation).toBe("landscape");
    expect(lInfo!.ratioError).toBeLessThan(0.02);
    expect(lInfo!.aspect).toBeCloseTo(A4_ASPECT, 2);
  });

  it("recovers camera pose and triangulates vertical ceiling and door heights from a floor A4 sheet", () => {
    // Tilted oblique view so perspective foreshortening is strong in both axes
    const cam = makeSyntheticCamera([-0.8, -1.5, 1.45], [1.6, 1.6, 0.8], 1280, 720, 880);
    const ox = 0.7;
    const oy = 0.5;
    const a4Img = [
      cam.project([ox, oy, 0]),
      cam.project([ox + A4_SHORT_M, oy, 0]),
      cam.project([ox + A4_SHORT_M, oy + A4_LONG_M, 0]),
      cam.project([ox, oy + A4_LONG_M, 0]),
    ] as Quad;

    const cal = calibrateFromA4(a4Img, "portrait")!;
    const pose = estimateCameraPoseFromA4(cal.H, cam.width, cam.height);
    expect(pose).not.toBeNull();
    expect(pose!.focalSource).toBe("homography");
    expect(Math.abs(pose!.focalPx - cam.focalPx)).toBeLessThan(3);

    // Measure a 2.65 m ceiling corner at (3.2, 2.4) and a 2.04 m door head at (1.5, 2.4)
    const floorCorner = applyHomography(cal.Hinv, cam.project([3.2, 2.4, 0]))!;
    const ceilPx = cam.project([3.2, 2.4, 2.65]);
    const ceilH = measureVerticalHeight(pose!, floorCorner, ceilPx);
    expect(ceilH).not.toBeNull();
    expect(Math.abs(ceilH!.heightM - 2.65)).toBeLessThan(0.005);

    const doorFloor = applyHomography(cal.Hinv, cam.project([1.5, 2.4, 0]))!;
    const doorHeadPx = cam.project([1.5, 2.4, 2.04]);
    const doorH = measureVerticalHeight(pose!, doorFloor, doorHeadPx);
    expect(doorH).not.toBeNull();
    expect(Math.abs(doorH!.heightM - 2.04)).toBeLessThan(0.005);

    // Verify 3D reprojection round-trip
    const reproj = project3DPoint(pose!, { x: floorCorner.x, y: floorCorner.y, heightM: 2.65 });
    expect(reproj).not.toBeNull();
    expect(Math.hypot(reproj!.x - ceilPx.x, reproj!.y - ceilPx.y)).toBeLessThan(1.0);
  });

  it("orders scrambled quad vertices clockwise starting from top-left", () => {
    const scrambled: Pt[] = [
      { x: 320, y: 400 },
      { x: 100, y: 120 },
      { x: 110, y: 390 },
      { x: 300, y: 130 },
    ];
    const ordered = orderQuadClockwise(scrambled);
    expect(ordered[0]).toEqual({ x: 100, y: 120 });
    expect(ordered[1]).toEqual({ x: 300, y: 130 });
    expect(ordered[2]).toEqual({ x: 320, y: 400 });
    expect(ordered[3]).toEqual({ x: 110, y: 390 });
  });

  it("computes exact 2D rigid Procrustes alignment for multi-frame floor fusion", () => {
    const dst: Pt[] = [
      { x: 0, y: 0 },
      { x: 3.1, y: 0 },
      { x: 3.1, y: 2.2 },
    ];
    // Rotate dst by 42 degrees and shift by (-1.3, 2.7)
    const ang = (42 * Math.PI) / 180;
    const src = dst.map((p) => ({
      x: p.x * Math.cos(ang) - p.y * Math.sin(ang) - 1.3,
      y: p.x * Math.sin(ang) + p.y * Math.cos(ang) + 2.7,
    }));
    const tr = align2DRigid(src, dst);
    expect(tr).not.toBeNull();
    expect(tr!.rmsErrorM).toBeLessThan(1e-6);
    for (let i = 0; i < src.length; i++) {
      const mapped = applyRigid2D(tr!, src[i]);
      expect(mapped.x).toBeCloseTo(dst[i].x, 5);
      expect(mapped.y).toBeCloseTo(dst[i].y, 5);
    }
  });
});
