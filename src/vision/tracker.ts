/**
 * Pyramidal Lucas-Kanade (KLT) optical flow tracker for propagating A4 quads across
 * consecutive video frames, plus Shi-Tomasi local corner snapping.
 *
 * Pure TypeScript, zero external dependencies, deterministic in Node and Web Workers.
 */

import type { Pt } from "../model/geometry";
import type { RawImage } from "./a4Detect";
import {
  applyHomography,
  estimateRectAspectRatio,
  isConvexQuad,
  orderQuadClockwise,
  solveHomography,
  type A4Orientation,
  type Quad,
} from "./homography";

interface GrayLevel {
  w: number;
  h: number;
  data: Float32Array;
}

function buildGrayPyramid(img: RawImage, levels = 3): GrayLevel[] {
  const { data, width, height } = img;
  const base = new Float32Array(width * height);
  for (let i = 0, j = 0; i < base.length; i++, j += 4) {
    base[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
  }
  const pyr: GrayLevel[] = [{ w: width, h: height, data: base }];
  for (let l = 1; l < levels; l++) {
    const prev = pyr[l - 1];
    const w = Math.max(8, prev.w >> 1);
    const h = Math.max(8, prev.h >> 1);
    const cur = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const sy = Math.min(prev.h - 2, y * 2);
      const r0 = sy * prev.w;
      const r1 = (sy + 1) * prev.w;
      for (let x = 0; x < w; x++) {
        const sx = Math.min(prev.w - 2, x * 2);
        cur[y * w + x] =
          0.25 * (prev.data[r0 + sx] + prev.data[r0 + sx + 1] + prev.data[r1 + sx] + prev.data[r1 + sx + 1]);
      }
    }
    pyr.push({ w, h, data: cur });
  }
  return pyr;
}

function sampleBilinear(lvl: GrayLevel, x: number, y: number): number {
  const cx = Math.max(0, Math.min(lvl.w - 1.001, x));
  const cy = Math.max(0, Math.min(lvl.h - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const r0 = y0 * lvl.w + x0;
  const r1 = r0 + lvl.w;
  const top = lvl.data[r0] * (1 - fx) + lvl.data[r0 + 1] * fx;
  const bot = lvl.data[r1] * (1 - fx) + lvl.data[r1 + 1] * fx;
  return top * (1 - fy) + bot * fy;
}

/** Track one 2D point from pyramid A to pyramid B via zero-mean coarse-to-fine Lucas-Kanade. */
function trackPointLK(
  pyrA: GrayLevel[],
  pyrB: GrayLevel[],
  pt: Pt,
  winRadius = 5,
  maxIters = 12,
): { pt: Pt; ok: boolean; minEig: number } {
  const levels = pyrA.length;
  let vx = 0;
  let vy = 0;
  let finestMinEig = 0;

  for (let l = levels - 1; l >= 0; l--) {
    const scale = 1 / (1 << l);
    const px = pt.x * scale;
    const py = pt.y * scale;
    const A = pyrA[l];
    const B = pyrB[l];
    vx *= 2;
    vy *= 2;
    if (l === levels - 1) { vx = 0; vy = 0; }

    if (px < winRadius + 2 || py < winRadius + 2 || px >= A.w - winRadius - 2 || py >= A.h - winRadius - 2) {
      return { pt, ok: false, minEig: 0 };
    }

    // Precompute spatial gradient tensor G and zero-mean template patch on A
    let gxx = 0, gxy = 0, gyy = 0;
    const patchSize = (2 * winRadius + 1) * (2 * winRadius + 1);
    const ixBuf = new Float32Array(patchSize);
    const iyBuf = new Float32Array(patchSize);
    const aBuf = new Float32Array(patchSize);
    let aMean = 0;
    let k = 0;
    for (let dy = -winRadius; dy <= winRadius; dy++) {
      for (let dx = -winRadius; dx <= winRadius; dx++) {
        const sx = px + dx;
        const sy = py + dy;
        const ix = 0.5 * (sampleBilinear(A, sx + 1, sy) - sampleBilinear(A, sx - 1, sy));
        const iy = 0.5 * (sampleBilinear(A, sx, sy + 1) - sampleBilinear(A, sx, sy - 1));
        const val = sampleBilinear(A, sx, sy);
        ixBuf[k] = ix;
        iyBuf[k] = iy;
        aBuf[k] = val;
        aMean += val;
        gxx += ix * ix;
        gxy += ix * iy;
        gyy += iy * iy;
        k++;
      }
    }
    aMean /= patchSize;
    for (let i = 0; i < patchSize; i++) aBuf[i] -= aMean;

    const det = gxx * gyy - gxy * gxy;
    const trace = gxx + gyy;
    const disc = Math.sqrt(Math.max(0, (gxx - gyy) * (gxx - gyy) + 4 * gxy * gxy));
    const minEig = 0.5 * (trace - disc);
    if (l === 0) finestMinEig = minEig;

    // Require non-degenerate 2D structure at the finest level (prevents 1D edge aperture drift)
    if (det < 1e-2 || (l === 0 && minEig < 20)) {
      if (l === 0) return { pt, ok: false, minEig };
      continue;
    }

    const bBuf = new Float32Array(patchSize);
    for (let iter = 0; iter < maxIters; iter++) {
      const qx0 = px + vx;
      const qy0 = py + vy;
      if (qx0 < winRadius + 1 || qy0 < winRadius + 1 || qx0 >= B.w - winRadius - 1 || qy0 >= B.h - winRadius - 1) {
        return { pt, ok: false, minEig: finestMinEig };
      }
      let bMean = 0;
      let idx = 0;
      for (let dy = -winRadius; dy <= winRadius; dy++) {
        for (let dx = -winRadius; dx <= winRadius; dx++) {
          const val = sampleBilinear(B, qx0 + dx, qy0 + dy);
          bBuf[idx++] = val;
          bMean += val;
        }
      }
      bMean /= patchSize;

      let bx = 0;
      let by = 0;
      for (let i = 0; i < patchSize; i++) {
        // Zero-mean photometric difference -> robust to auto-exposure, glare & soft shadows
        const diff = aBuf[i] - (bBuf[i] - bMean);
        bx += diff * ixBuf[i];
        by += diff * iyBuf[i];
      }
      const stepX = (gyy * bx - gxy * by) / det;
      const stepY = (-gxy * bx + gxx * by) / det;
      vx += stepX;
      vy += stepY;
      if (stepX * stepX + stepY * stepY < 1e-4) break;
    }
  }

  return { pt: { x: pt.x + vx, y: pt.y + vy }, ok: true, minEig: finestMinEig };
}

export interface TrackedQuadResult {
  corners: Quad;
  orientation: A4Orientation;
  /** Number of points passing forward-backward tracking consistency. */
  inliers: number;
  /** Mean forward-backward tracking error in pixels. */
  fbErrorPx: number;
}

/**
 * Propagate an A4 quadrilateral from `prevImg` into `nextImg` using zero-mean pyramidal
 * Lucas-Kanade tracking with forward-backward consistency check and robust homography fitting.
 * Useful when glare, auto-exposure shifts, or partial shadow causes single-frame A4 segmentation
 * to miss a frame.
 */
export function trackQuadKLT(
  prevImg: RawImage,
  nextImg: RawImage,
  prevQuad: Quad,
  orientation: A4Orientation,
): TrackedQuadResult | null {
  if (prevImg.width !== nextImg.width || prevImg.height !== nextImg.height) return null;
  const levels = Math.min(prevImg.width, prevImg.height) >= 320 ? 4 : 3;
  const pyrA = buildGrayPyramid(prevImg, levels);
  const pyrB = buildGrayPyramid(nextImg, levels);

  // Track the 4 primary A4 corners first (true 2D corner features, immune to 1D edge aperture drift),
  // plus 8 near-corner support points in case one corner is occluded.
  const cornerInliersSrc: Pt[] = [];
  const cornerInliersDst: Pt[] = [];
  let cornerFbSum = 0;

  for (let e = 0; e < 4; e++) {
    const p = prevQuad[e];
    const fwd = trackPointLK(pyrA, pyrB, p, 5, 14);
    if (!fwd.ok) continue;
    const bwd = trackPointLK(pyrB, pyrA, fwd.pt, 5, 14);
    if (!bwd.ok) continue;
    const fbErr = Math.hypot(bwd.pt.x - p.x, bwd.pt.y - p.y);
    if (fbErr > 3.0) continue;
    cornerInliersSrc.push(p);
    cornerInliersDst.push(fwd.pt);
    cornerFbSum += fbErr;
  }

  let srcInliers = cornerInliersSrc;
  let dstInliers = cornerInliersDst;
  let fbErrSum = cornerFbSum;

  // If fewer than 4 corners survived, augment with textured perimeter points around the sheet
  if (cornerInliersSrc.length < 4) {
    srcInliers = [...cornerInliersSrc];
    dstInliers = [...cornerInliersDst];
    for (let e = 0; e < 4; e++) {
      const a = prevQuad[e];
      const b = prevQuad[(e + 1) % 4];
      for (const t of [0.15, 0.5, 0.85]) {
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        const fwd = trackPointLK(pyrA, pyrB, p, 5, 14);
        if (!fwd.ok) continue;
        const bwd = trackPointLK(pyrB, pyrA, fwd.pt, 5, 14);
        if (!bwd.ok) continue;
        const fbErr = Math.hypot(bwd.pt.x - p.x, bwd.pt.y - p.y);
        if (fbErr > 2.5) continue;
        srcInliers.push(p);
        dstInliers.push(fwd.pt);
        fbErrSum += fbErr;
      }
    }
  }

  if (srcInliers.length < 4) return null;
  const hom = solveHomography(srcInliers, dstInliers);
  if (!hom || hom.reprojErrorPx > 4.0) return null;

  const warped: Pt[] = [];
  for (const c of prevQuad) {
    const wp = applyHomography(hom.H, c);
    if (!wp || wp.x < 2 || wp.y < 2 || wp.x > nextImg.width - 2 || wp.y > nextImg.height - 2) {
      return null;
    }
    warped.push(wp);
  }
  if (!isConvexQuad(warped)) return null;
  const ordered = orderQuadClockwise(warped);
  const aspectInfo = estimateRectAspectRatio(ordered, nextImg.width, nextImg.height);
  if (!aspectInfo || aspectInfo.ratioError > 0.45) return null;

  return {
    corners: ordered,
    orientation,
    inliers: srcInliers.length,
    fbErrorPx: Math.round((fbErrSum / srcInliers.length) * 100) / 100,
  };
}

/**
 * Snap a user click `pt` to the strongest local Shi-Tomasi corner (`min(λ1, λ2)`) within
 * `searchRadius` pixels, returning the original point if the neighborhood is flat.
 */
export function snapCornerToFeature(
  img: RawImage,
  pt: Pt,
  searchRadius = 10,
): { snapped: Pt; response: number; movedPx: number } {
  const { data, width, height } = img;
  const r = Math.max(3, Math.min(20, Math.round(searchRadius)));
  const xMin = Math.max(3, Math.floor(pt.x) - r);
  const xMax = Math.min(width - 4, Math.ceil(pt.x) + r);
  const yMin = Math.max(3, Math.floor(pt.y) - r);
  const yMax = Math.min(height - 4, Math.ceil(pt.y) + r);

  const lumaAt = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  };

  let bestResp = 80; // minimum corner strength threshold so flat walls don't drift
  let bestPt = pt;

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      let sxx = 0, sxy = 0, syy = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const ix = 0.5 * (lumaAt(x + dx + 1, y + dy) - lumaAt(x + dx - 1, y + dy));
          const iy = 0.5 * (lumaAt(x + dx, y + dy + 1) - lumaAt(x + dx, y + dy - 1));
          sxx += ix * ix;
          sxy += ix * iy;
          syy += iy * iy;
        }
      }
      // Shi-Tomasi score = smaller eigenvalue of 2x2 structure tensor
      const trace = sxx + syy;
      const disc = Math.sqrt(Math.max(0, (sxx - syy) * (sxx - syy) + 4 * sxy * sxy));
      const minEig = 0.5 * (trace - disc);
      // Slight radial preference toward the user's actual click so nearby noise doesn't steal focus
      const d2 = (x - pt.x) ** 2 + (y - pt.y) ** 2;
      const weighted = minEig / (1 + d2 / (r * r));
      if (weighted > bestResp) {
        bestResp = weighted;
        bestPt = { x, y };
      }
    }
  }

  return {
    snapped: bestPt,
    response: Math.round(bestResp),
    movedPx: Math.round(Math.hypot(bestPt.x - pt.x, bestPt.y - pt.y) * 10) / 10,
  };
}
