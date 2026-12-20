/**
 * Pure offline client-side A4 paper detector and image sharpness scorer.
 *
 * Operates directly on raw RGBA pixel buffers ({ data, width, height }) with zero external
 * libraries and zero DOM dependency, so it runs identically in browsers and Vitest.
 *
 * Detects one or more flat A4 sheets (210 × 297 mm) in a video frame or photo via:
 *   1. Adaptive whiteness / local-contrast segmentation (handles indoor lighting & shadows)
 *   2. Connected components + convex hull + minimum-area-loss reduction to 4 corners
 *   3. Perspective A4 aspect-ratio verification (297 / 210 ≈ 1.4142)
 *   4. Sub-pixel edge-gradient line fitting and intersection on the full-resolution image
 */

import type { Pt } from "../model/geometry";
import {
  estimateRectAspectRatio,
  isConvexQuad,
  orderQuadClockwise,
  signedArea,
  type A4Orientation,
  type Quad,
} from "./homography";

export interface RawImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface DetectedA4 {
  /** Sub-pixel corners in full-frame image coordinates, clockwise [TL, TR, BR, BL]. */
  corners: Quad;
  /** Confidence score in [0, 1]. */
  confidence: number;
  /** Suggested orientation from perspective-corrected aspect ratio. */
  orientation: A4Orientation;
  /** Relative aspect-ratio error vs ISO 216 A4 (0 = exact 1.4142). */
  aspectError: number;
  /** Quad area as a fraction of the full frame. */
  areaFraction: number;
}

export interface DetectA4Options {
  /** Maximum number of A4 sheets to return per frame (default 4). */
  maxSheets?: number;
  /** Allow quads that touch the image border (default false; clipped sheets lack true corners). */
  allowBorderTouch?: boolean;
}

// ---------------------------------------------------------------------------
// Sharpness scoring (Laplacian variance)
// ---------------------------------------------------------------------------

/**
 * Compute a focus/sharpness score using the variance of the 4-neighbour discrete
 * Laplacian on a downsampled luminance grid. Higher = sharper, less motion blur.
 */
export function computeSharpness(img: RawImage): number {
  const { data, width, height } = img;
  if (width < 6 || height < 6) return 0;
  const step = Math.max(1, Math.floor(Math.max(width, height) / 320));
  const gw = Math.floor(width / step);
  const gh = Math.floor(height / step);
  if (gw < 4 || gh < 4) return 0;

  const luma = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    const sy = y * step;
    for (let x = 0; x < gw; x++) {
      const idx = (sy * width + x * step) * 4;
      luma[y * gw + x] = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    }
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < gh - 1; y++) {
    const row = y * gw;
    for (let x = 1; x < gw - 1; x++) {
      const lap =
        luma[row - gw + x] +
        luma[row + gw + x] +
        luma[row + x - 1] +
        luma[row + x + 1] -
        4 * luma[row + x];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return Math.max(0, sumSq / count - mean * mean);
}

// ---------------------------------------------------------------------------
// Luminance, saturation, and integral image helpers
// ---------------------------------------------------------------------------

function fullLumaAt(img: RawImage, x: number, y: number): number {
  const cx = Math.max(0, Math.min(img.width - 1.001, x));
  const cy = Math.max(0, Math.min(img.height - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const x1 = x0 + 1;
  const y1 = y0 + 1;
  const lumaAt = (ix: number, iy: number) => {
    const idx = (iy * img.width + ix) * 4;
    return 0.299 * img.data[idx] + 0.587 * img.data[idx + 1] + 0.114 * img.data[idx + 2];
  };
  const top = lumaAt(x0, y0) * (1 - fx) + lumaAt(x1, y0) * fx;
  const bot = lumaAt(x0, y1) * (1 - fx) + lumaAt(x1, y1) * fx;
  return top * (1 - fy) + bot * fy;
}

function downsampleLumaSat(img: RawImage, maxDim = 480): {
  w: number;
  h: number;
  luma: Float32Array;
  sat: Float32Array;
  scaleX: number;
  scaleY: number;
} {
  const longest = Math.max(img.width, img.height);
  const ratio = longest > maxDim ? maxDim / longest : 1;
  const w = Math.max(16, Math.round(img.width * ratio));
  const h = Math.max(16, Math.round(img.height * ratio));
  const scaleX = img.width / w;
  const scaleY = img.height / h;

  const luma = new Float32Array(w * h);
  const sat = new Float32Array(w * h);
  const { data, width, height } = img;

  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor((y + 0.5) * scaleY));
    const rowOff = sy * width;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.floor((x + 0.5) * scaleX));
      const idx = (rowOff + sx) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const out = y * w + x;
      luma[out] = 0.299 * r + 0.587 * g + 0.114 * b;
      sat[out] = mx > 1 ? (mx - mn) / mx : 0;
    }
  }
  return { w, h, luma, sat, scaleX, scaleY };
}

function buildIntegral(src: Float32Array, w: number, h: number): Float64Array {
  const stride = w + 1;
  const integ = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;
    const srcRow = y * w;
    for (let x = 0; x < w; x++) {
      rowSum += src[srcRow + x];
      integ[dstRow + x + 1] = integ[prevRow + x + 1] + rowSum;
    }
  }
  return integ;
}

// ---------------------------------------------------------------------------
// Convex hull & quad reduction
// ---------------------------------------------------------------------------

function convexHull(pts: Pt[]): Pt[] {
  if (pts.length <= 3) return pts;
  const sorted = [...pts].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Pt[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Reduce a convex polygon to 4 vertices by iteratively dropping the vertex whose removal
 * sacrifices the smallest triangle area. Perspective-distorted rectangles cleanly reduce
 * right onto their 4 corners.
 */
function reduceHullToQuad(hull: Pt[]): Quad | null {
  if (hull.length < 4) return null;
  const pts = [...hull];
  while (pts.length > 4) {
    let minArea = Infinity;
    let dropIdx = 0;
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n];
      const curr = pts[i];
      const next = pts[(i + 1) % n];
      const triArea = Math.abs(
        (curr.x - prev.x) * (next.y - prev.y) - (curr.y - prev.y) * (next.x - prev.x),
      );
      if (triArea < minArea) {
        minArea = triArea;
        dropIdx = i;
      }
    }
    pts.splice(dropIdx, 1);
  }
  if (!isConvexQuad(pts)) return null;
  return orderQuadClockwise(pts);
}

// ---------------------------------------------------------------------------
// Sub-pixel edge-line refinement
// ---------------------------------------------------------------------------

interface Line2D {
  /** Unit normal (nx, ny) and offset d such that nx*x + ny*y = d. */
  nx: number;
  ny: number;
  d: number;
}

function fitLineTLS(pts: Pt[]): Line2D | null {
  if (pts.length < 3) return null;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length;
  my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  // Normal is eigenvector of smallest eigenvalue of 2x2 covariance matrix
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // Direction of largest variance is (cos(theta), sin(theta)), so normal is (-sin, cos)
  let nx = -Math.sin(theta);
  let ny = Math.cos(theta);
  const vNorm = sxx * nx * nx + 2 * sxy * nx * ny + syy * ny * ny;
  const vDir = sxx * ny * ny - 2 * sxy * nx * ny + syy * nx * nx;
  if (vNorm > vDir) {
    // Swap if theta picked the minor axis
    const tmp = nx;
    nx = ny;
    ny = -tmp;
  }
  const d = nx * mx + ny * my;
  return { nx, ny, d };
}

function intersectLines(a: Line2D, b: Line2D): Pt | null {
  const det = a.nx * b.ny - a.ny * b.nx;
  if (Math.abs(det) < 1e-6) return null;
  return {
    x: (a.d * b.ny - a.ny * b.d) / det,
    y: (a.nx * b.d - a.d * b.nx) / det,
  };
}

/**
 * Refine a quad's 4 corners to sub-pixel precision on a full-resolution image
 * by finding the strongest bright-to-dark luminance gradient along each edge normal.
 */
export function refineQuadSubpixel(img: RawImage, quad: Quad): Quad {
  const lines: (Line2D | null)[] = [];
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    if (len < 12) {
      lines.push(null);
      continue;
    }
    // Outward normal pointing away from the quad center
    let nx = ey / len;
    let ny = -ex / len;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    if ((midX - cx) * nx + (midY - cy) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    const searchRadius = Math.max(4, Math.min(10, Math.round(len * 0.08)));
    const stations = Math.max(10, Math.min(28, Math.round(len / 8)));
    const hits: Pt[] = [];

    for (let s = 0; s < stations; s++) {
      const t = 0.14 + (0.72 * s) / (stations - 1);
      const px = a.x + ex * t;
      const py = a.y + ey * t;
      let bestG = 8; // minimum gradient drop (bright inside -> darker outside)
      let bestK = 0;
      const grads: number[] = [];
      for (let k = -searchRadius; k <= searchRadius; k++) {
        const lIn = fullLumaAt(img, px + nx * (k - 1), py + ny * (k - 1));
        const lOut = fullLumaAt(img, px + nx * (k + 1), py + ny * (k + 1));
        const g = lIn - lOut;
        grads.push(g);
        if (g > bestG) {
          bestG = g;
          bestK = k;
        }
      }
      if (bestG > 8) {
        const idx = bestK + searchRadius;
        let sub = bestK;
        if (idx > 0 && idx < grads.length - 1) {
          const gL = grads[idx - 1];
          const gC = grads[idx];
          const gR = grads[idx + 1];
          const denom = gL - 2 * gC + gR;
          if (Math.abs(denom) > 1e-3) {
            sub = bestK + Math.max(-0.5, Math.min(0.5, 0.5 * (gL - gR) / denom));
          }
        }
        hits.push({ x: px + nx * sub, y: py + ny * sub });
      }
    }

    let line = fitLineTLS(hits);
    // One robust IRLS-style inlier refit to reject outlier edge hits (e.g. floor grout lines)
    if (line && hits.length >= 6) {
      const inliers = hits.filter((p) => Math.abs(line!.nx * p.x + line!.ny * p.y - line!.d) <= 1.8);
      if (inliers.length >= 4) {
        const refit = fitLineTLS(inliers);
        if (refit) line = refit;
      }
    }
    lines.push(line);
  }

  if (lines.some((l) => l === null)) return quad;
  const refined: Pt[] = [];
  for (let i = 0; i < 4; i++) {
    const prev = lines[(i + 3) % 4]!;
    const curr = lines[i]!;
    const pt = intersectLines(prev, curr);
    if (!pt) return quad;
    // Guard against wild extrapolation if an edge fit failed
    if (Math.hypot(pt.x - quad[i].x, pt.y - quad[i].y) > Math.max(14, img.width * 0.03)) {
      return quad;
    }
    refined.push(pt);
  }
  if (!isConvexQuad(refined)) return quad;
  return orderQuadClockwise(refined);
}

// ---------------------------------------------------------------------------
// Candidate extraction from binary paper mask
// ---------------------------------------------------------------------------

interface RawCandidate {
  corners: Quad;
  solidity: number;
  interiorLuma: number;
  contrast: number;
  interiorSat: number;
}

interface WorkScratch {
  mask: Uint8Array;
  visited: Uint8Array;
  queue: Int32Array;
  boundX: Int32Array;
  boundY: Int32Array;
}

function extractMaskCandidates(
  scratch: WorkScratch,
  luma: Float32Array,
  sat: Float32Array,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  allowBorderTouch: boolean,
): RawCandidate[] {
  const { mask, visited, queue, boundX, boundY } = scratch;
  visited.fill(0);
  const minArea = Math.max(24, Math.round(w * h * 0.00045));
  const maxArea = Math.round(w * h * 0.45);
  const candidates: RawCandidate[] = [];

  for (let y = 1; y < h - 1; y++) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x++) {
      const start = rowOff + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let area = 0;
      let touchesBorder = false;
      let lumaSum = 0;
      let satSum = 0;
      let minX = x, maxX = x, minY = y, maxY = y;
      let boundLen = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % w;
        const cy = (cur - cx) / w;
        area++;
        lumaSum += luma[cur];
        satSum += sat[cur];
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx <= 1 || cy <= 1 || cx >= w - 2 || cy >= h - 2) touchesBorder = true;

        let isBoundary = false;
        const n0 = cur - 1;
        const n1 = cur + 1;
        const n2 = cur - w;
        const n3 = cur + w;
        if (cx > 0 && mask[n0]) { if (!visited[n0]) { visited[n0] = 1; queue[tail++] = n0; } } else isBoundary = true;
        if (cx < w - 1 && mask[n1]) { if (!visited[n1]) { visited[n1] = 1; queue[tail++] = n1; } } else isBoundary = true;
        if (cy > 0 && mask[n2]) { if (!visited[n2]) { visited[n2] = 1; queue[tail++] = n2; } } else isBoundary = true;
        if (cy < h - 1 && mask[n3]) { if (!visited[n3]) { visited[n3] = 1; queue[tail++] = n3; } } else isBoundary = true;

        if (isBoundary) {
          boundX[boundLen] = cx;
          boundY[boundLen] = cy;
          boundLen++;
        }
      }

      if (area < minArea || area > maxArea) continue;
      if (touchesBorder && !allowBorderTouch) continue;
      if (maxX - minX < 8 || maxY - minY < 8) continue;

      const boundary: Pt[] = new Array(boundLen);
      for (let i = 0; i < boundLen; i++) boundary[i] = { x: boundX[i], y: boundY[i] };

      const hull = convexHull(boundary);
      const quadWork = reduceHullToQuad(hull);
      if (!quadWork) continue;

      const quadArea = Math.abs(signedArea(quadWork));
      if (quadArea < minArea) continue;
      const solidity = area / quadArea;
      // Reject non-rectangular shapes (L-shapes, blobs, thin noisy arcs)
      if (solidity < 0.76 || solidity > 1.15) continue;

      // Measure surround luminance just outside the quad edges
      let surroundSum = 0;
      let surroundCount = 0;
      const qcx = (quadWork[0].x + quadWork[1].x + quadWork[2].x + quadWork[3].x) / 4;
      const qcy = (quadWork[0].y + quadWork[1].y + quadWork[2].y + quadWork[3].y) / 4;
      for (let e = 0; e < 4; e++) {
        const a = quadWork[e];
        const b = quadWork[(e + 1) % 4];
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        let nx = (b.y - a.y) / len;
        let ny = -(b.x - a.x) / len;
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        if ((midX - qcx) * nx + (midY - qcy) * ny < 0) { nx = -nx; ny = -ny; }
        for (const t of [0.25, 0.5, 0.75]) {
          const sx = Math.round(a.x + (b.x - a.x) * t + nx * 5);
          const sy = Math.round(a.y + (b.y - a.y) * t + ny * 5);
          if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
            surroundSum += luma[sy * w + sx];
            surroundCount++;
          }
        }
      }
      const interiorLuma = lumaSum / area;
      const surroundLuma = surroundCount > 0 ? surroundSum / surroundCount : 0;
      const contrast = interiorLuma - surroundLuma;
      if (contrast < 14) continue;

      const fullCorners = quadWork.map((p) => ({
        x: (p.x + 0.5) * scaleX,
        y: (p.y + 0.5) * scaleY,
      })) as Quad;

      candidates.push({
        corners: fullCorners,
        solidity,
        interiorLuma,
        contrast,
        interiorSat: satSum / area,
      });
    }
  }
  return candidates;
}

function quadCentroid(q: Quad): Pt {
  return {
    x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4,
    y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4,
  };
}

/**
 * Detect one or more flat A4 paper sheets in a raw RGBA frame.
 * Returns detections ranked by confidence (highest first), non-overlapping.
 */
export function detectA4Sheets(img: RawImage, options: DetectA4Options = {}): DetectedA4[] {
  const maxSheets = options.maxSheets ?? 4;
  const allowBorderTouch = options.allowBorderTouch ?? false;
  if (img.width < 32 || img.height < 32) return [];

  const { w, h, luma, sat, scaleX, scaleY } = downsampleLumaSat(img, 640);
  const integ = buildIntegral(luma, w, h);
  const radius = Math.max(18, Math.round(Math.min(w, h) * 0.14));

  // Compute 80th percentile luminance for a global bright-paper pass (helps when the A4 sheet is large)
  const hist = new Uint32Array(256);
  for (let i = 0; i < luma.length; i++) hist[Math.min(255, Math.max(0, Math.round(luma[i])))]++;
  let acc = 0;
  let p82 = 175;
  const target = luma.length * 0.82;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) { p82 = v; break; }
  }

  // Precompute local luminance contrast once (reused across local threshold passes)
  const nPix = w * h;
  const localDiff = new Float32Array(nPix);
  const stride = w + 1;
  for (let y = 0; y < h; y++) {
    const y0 = y > radius ? y - radius : 0;
    const y1 = y + radius + 1 < h ? y + radius + 1 : h;
    const y0Row = y0 * stride;
    const y1Row = y1 * stride;
    const dy = y1 - y0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > radius ? x - radius : 0;
      const x1 = x + radius + 1 < w ? x + radius + 1 : w;
      const sum =
        integ[y1Row + x1] -
        integ[y0Row + x1] -
        integ[y1Row + x0] +
        integ[y0Row + x0];
      localDiff[row + x] = luma[row + x] - sum / ((x1 - x0) * dy);
    }
  }

  // Three complementary segmentation passes handle bright sunlit rooms, dim rooms, and large close-up sheets
  const passes: { delta: number; minLuma: number; maxSat: number; mode: "local" | "global" }[] = [
    { delta: 24, minLuma: 115, maxSat: 0.25, mode: "local" },
    { delta: 14, minLuma: 92, maxSat: 0.28, mode: "local" },
    { delta: 0, minLuma: Math.max(145, p82), maxSat: 0.22, mode: "global" },
  ];

  const scratch: WorkScratch = {
    mask: new Uint8Array(nPix),
    visited: new Uint8Array(nPix),
    queue: new Int32Array(nPix),
    boundX: new Int32Array(nPix),
    boundY: new Int32Array(nPix),
  };
  const { mask } = scratch;
  const scored: DetectedA4[] = [];
  const fullArea = img.width * img.height;

  for (let passIdx = 0; passIdx < passes.length; passIdx++) {
    const pass = passes[passIdx];
    // Pass 3 (global threshold) is only needed as a fallback when local passes found no confident sheet
    // (e.g. a very close-up A4 sheet filling >20% of the frame where local box-mean rises).
    if (pass.mode === "global" && scored.some((s) => s.confidence >= 0.78)) break;

    const minL = pass.minLuma;
    const maxS = pass.maxSat;
    if (pass.mode === "global") {
      for (let i = 0; i < nPix; i++) {
        mask[i] = luma[i] >= minL && sat[i] <= maxS ? 1 : 0;
      }
    } else {
      const delta = pass.delta;
      for (let i = 0; i < nPix; i++) {
        mask[i] = luma[i] >= minL && sat[i] <= maxS && localDiff[i] >= delta ? 1 : 0;
      }
    }

    const rawCandidates = extractMaskCandidates(
      scratch,
      luma,
      sat,
      w,
      h,
      scaleX,
      scaleY,
      allowBorderTouch,
    );

    for (const c of rawCandidates) {
      const refined = refineQuadSubpixel(img, c.corners);
      const areaFrac = Math.abs(signedArea(refined)) / fullArea;
      if (areaFrac < 0.00045 || areaFrac > 0.48) continue;

      const aspectInfo = estimateRectAspectRatio(refined, img.width, img.height);
      if (!aspectInfo) continue;
      // Reject shapes far from A4 proportions (1.414) — e.g. long thin baseboards or ceiling strips.
      // Distant floor sheets (~50-80 px) can have up to ~35% perspective ratio sensitivity under subpixel noise,
      // so allow up to 0.45 while still checking 2D edge proportions stay reasonable.
      const topW = Math.hypot(refined[1].x - refined[0].x, refined[1].y - refined[0].y);
      const botW = Math.hypot(refined[2].x - refined[3].x, refined[2].y - refined[3].y);
      const leftH = Math.hypot(refined[3].x - refined[0].x, refined[3].y - refined[0].y);
      const rightH = Math.hypot(refined[2].x - refined[1].x, refined[2].y - refined[1].y);
      const imgRatio = ((topW + botW) / 2) / Math.max(1, (leftH + rightH) / 2);
      if (imgRatio < 0.3 || imgRatio > 3.5) continue;
      if (aspectInfo.ratioError > 0.45) continue;

      // Combine aspect match, rectangular solidity, whiteness contrast, and low saturation into [0, 1]
      const aspectScore = Math.max(0, 1 - aspectInfo.ratioError / 0.45);
      const solidScore = Math.max(0, Math.min(1, (c.solidity - 0.76) / 0.22));
      const contrastScore = Math.max(0, Math.min(1, c.contrast / 70));
      const satScore = Math.max(0, Math.min(1, 1 - c.interiorSat / 0.3));
      const confidence = Math.max(
        0.05,
        Math.min(0.99, 0.42 * aspectScore + 0.24 * solidScore + 0.22 * contrastScore + 0.12 * satScore),
      );

      scored.push({
        corners: refined,
        confidence,
        orientation: aspectInfo.suggestedOrientation,
        aspectError: aspectInfo.ratioError,
        areaFraction: areaFrac,
      });
    }
  }

  // Sort best-first and deduplicate overlapping detections across threshold passes
  scored.sort((a, b) => b.confidence - a.confidence);
  const kept: DetectedA4[] = [];
  for (const det of scored) {
    const c1 = quadCentroid(det.corners);
    const r1 = Math.sqrt(det.areaFraction * fullArea) * 0.5;
    const dup = kept.some((k) => {
      const c2 = quadCentroid(k.corners);
      const r2 = Math.sqrt(k.areaFraction * fullArea) * 0.5;
      return Math.hypot(c1.x - c2.x, c1.y - c2.y) < Math.max(r1, r2) * 0.75;
    });
    if (!dup) {
      kept.push(det);
      if (kept.length >= maxSheets) break;
    }
  }

  return kept;
}
