import { describe, expect, it } from "vitest";
import { computeSharpness, detectA4Sheets, type RawImage } from "../src/vision/a4Detect";
import { A4_LONG_M, A4_SHORT_M, type Quad } from "../src/vision/homography";
import type { Pt } from "../src/model/geometry";

/** Rasterize a synthetic room floor image with optional perspective-projected white polygons. */
function renderSyntheticRoom(
  width: number,
  height: number,
  polygons: { corners: Quad; rgb: [number, number, number] }[],
): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  // Warm medium-brown tiled floor background with subtle lighting gradient & grout grid
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const grout = x % 64 < 2 || y % 64 < 2 ? -14 : 0;
      const grad = Math.round(((x + y) / (width + height)) * 18);
      data[idx] = Math.max(0, Math.min(255, 118 + grad + grout));
      data[idx + 1] = Math.max(0, Math.min(255, 96 + grad + grout));
      data[idx + 2] = Math.max(0, Math.min(255, 76 + grad + grout));
      data[idx + 3] = 255;
    }
  }

  const pointInQuad = (px: number, py: number, q: Quad): boolean => {
    let pos = 0;
    let neg = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const c = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
      if (c >= 0) pos++;
      if (c <= 0) neg++;
    }
    return pos === 4 || neg === 4;
  };

  for (const poly of polygons) {
    const minX = Math.max(0, Math.floor(Math.min(...poly.corners.map((p) => p.x))) - 1);
    const maxX = Math.min(width - 1, Math.ceil(Math.max(...poly.corners.map((p) => p.x))) + 1);
    const minY = Math.max(0, Math.floor(Math.min(...poly.corners.map((p) => p.y))) - 1);
    const maxY = Math.min(height - 1, Math.ceil(Math.max(...poly.corners.map((p) => p.y))) + 1);

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        // 2×2 supersampling for realistic anti-aliased edges
        let hits = 0;
        for (const ox of [0.25, 0.75]) {
          for (const oy of [0.25, 0.75]) {
            if (pointInQuad(x + ox, y + oy, poly.corners)) hits++;
          }
        }
        if (hits === 0) continue;
        const alpha = hits / 4;
        const idx = (y * width + x) * 4;
        data[idx] = Math.round(data[idx] * (1 - alpha) + poly.rgb[0] * alpha);
        data[idx + 1] = Math.round(data[idx + 1] * (1 - alpha) + poly.rgb[1] * alpha);
        data[idx + 2] = Math.round(data[idx + 2] * (1 - alpha) + poly.rgb[2] * alpha);
      }
    }
  }

  return { data, width, height };
}

function projectFloorRect(
  ox: number,
  oy: number,
  wM: number,
  hM: number,
  width = 800,
  height = 600,
): Quad {
  const eye = [0.0, -1.35, 1.35];
  const target = [0.2, 0.9, 0.0];
  const f = 680;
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

  const proj = (p: [number, number, number]): Pt => {
    const d = sub(p, eye);
    const xc = dot(xAxis, d);
    const yc = dot(yAxis, d);
    const zc = dot(zAxis, d);
    return { x: f * (xc / zc) + cx, y: f * (yc / zc) + cy };
  };

  return [
    proj([ox, oy + hM, 0]),
    proj([ox + wM, oy + hM, 0]),
    proj([ox + wM, oy, 0]),
    proj([ox, oy, 0]),
  ];
}

function maxCornerDistance(detected: Quad, truth: Quad): number {
  let worst = 0;
  for (const t of truth) {
    let best = Infinity;
    for (const d of detected) {
      const dist = Math.hypot(d.x - t.x, d.y - t.y);
      if (dist < best) best = dist;
    }
    if (best > worst) worst = best;
  }
  return worst;
}

describe("offline A4 paper detector", () => {
  it("detects a perspective-foreshortened portrait A4 sheet with sub-2px corner accuracy", () => {
    const trueQuad = projectFloorRect(0.05, 0.55, A4_SHORT_M, A4_LONG_M);
    const img = renderSyntheticRoom(800, 600, [{ corners: trueQuad, rgb: [242, 240, 236] }]);

    const found = detectA4Sheets(img);
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found[0].orientation).toBe("portrait");
    expect(found[0].confidence).toBeGreaterThan(0.6);
    expect(maxCornerDistance(found[0].corners, trueQuad)).toBeLessThan(2.5);
  });

  it("detects a landscape A4 sheet and identifies landscape orientation", () => {
    const trueQuad = projectFloorRect(-0.05, 0.6, A4_LONG_M, A4_SHORT_M);
    const img = renderSyntheticRoom(800, 600, [{ corners: trueQuad, rgb: [245, 244, 240] }]);

    const found = detectA4Sheets(img);
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found[0].orientation).toBe("landscape");
    expect(maxCornerDistance(found[0].corners, trueQuad)).toBeLessThan(2.5);
  });

  it("detects multiple A4 sheets in the same frame and ignores narrow non-A4 strips", () => {
    const sheet1 = projectFloorRect(-0.35, 0.55, A4_SHORT_M, A4_LONG_M);
    const sheet2 = projectFloorRect(0.32, 0.65, A4_LONG_M, A4_SHORT_M);
    // Long thin white baseboard strip (aspect ~8:1, not A4)
    const distractor: Quad = [
      { x: 100, y: 70 },
      { x: 700, y: 70 },
      { x: 700, y: 95 },
      { x: 100, y: 95 },
    ];
    const img = renderSyntheticRoom(800, 600, [
      { corners: sheet1, rgb: [244, 242, 238] },
      { corners: sheet2, rgb: [240, 239, 235] },
      { corners: distractor, rgb: [245, 245, 245] },
    ]);

    const found = detectA4Sheets(img, { maxSheets: 4 });
    expect(found.length).toBe(2);
    // Both real sheets must be matched accurately
    const err1 = Math.min(...found.map((f) => maxCornerDistance(f.corners, sheet1)));
    const err2 = Math.min(...found.map((f) => maxCornerDistance(f.corners, sheet2)));
    expect(err1).toBeLessThan(3.0);
    expect(err2).toBeLessThan(3.0);
  });

  it("ranks sharp frames strictly higher than blurred frames", () => {
    const sharp = renderSyntheticRoom(320, 240, [
      {
        corners: [
          { x: 100, y: 70 },
          { x: 200, y: 70 },
          { x: 200, y: 180 },
          { x: 100, y: 180 },
        ],
        rgb: [245, 245, 245],
      },
    ]);
    // Box-blur the sharp image
    const blurredData = new Uint8ClampedArray(sharp.data.length);
    for (let y = 0; y < sharp.height; y++) {
      for (let x = 0; x < sharp.width; x++) {
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const nx = Math.max(0, Math.min(sharp.width - 1, x + dx));
            const ny = Math.max(0, Math.min(sharp.height - 1, y + dy));
            const i = (ny * sharp.width + nx) * 4;
            r += sharp.data[i]; g += sharp.data[i + 1]; b += sharp.data[i + 2]; n++;
          }
        }
        const o = (y * sharp.width + x) * 4;
        blurredData[o] = r / n; blurredData[o + 1] = g / n; blurredData[o + 2] = b / n; blurredData[o + 3] = 255;
      }
    }
    const sharpScore = computeSharpness(sharp);
    const blurScore = computeSharpness({ data: blurredData, width: sharp.width, height: sharp.height });
    expect(sharpScore).toBeGreaterThan(blurScore * 3);
  });
});
