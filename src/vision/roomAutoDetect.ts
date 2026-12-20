/**
 * Rectified metric wall-plane boundary detector.
 *
 * Uses the calibrated A4 planar homography H (wall metres -> image pixels) to warp the
 * visible wall into a fronto-parallel metric coordinate grid where true vertical room corners
 * become exact image columns and true horizontal floor/ceiling lines become exact rows.
 * Projects Sobel directional edge energy along columns and rows (excluding the A4 sheet
 * itself) to propose Left/Right wall corners and Floor/Ceiling lines automatically.
 */

import type { Pt } from "../model/geometry";
import type { OpeningKind } from "../model/types";
import type { RawImage } from "./a4Detect";
import { A4_LONG_M, A4_SHORT_M, applyHomography, type A4Orientation, type Mat3 } from "./homography";

export interface DetectedWallOpening {
  kind: OpeningKind;
  p1: Pt;
  p2: Pt;
  widthM: number;
  heightM: number;
  sillM: number;
}

export interface DetectedWallBounds {
  leftPixel: Pt;
  rightPixel: Pt;
  floorPixel: Pt;
  ceilingPixel: Pt;
  estimatedLengthM: number;
  estimatedHeightM: number;
  confidence: number;
  openings: DetectedWallOpening[];
}

function sampleLuma(img: RawImage, x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || iy < 0 || ix >= img.width - 1 || iy >= img.height - 1) return -1;
  const fx = x - ix;
  const fy = y - iy;
  const at = (px: number, py: number) => {
    const i = (py * img.width + px) * 4;
    return 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
  };
  return (
    (at(ix, iy) * (1 - fx) + at(ix + 1, iy) * fx) * (1 - fy) +
    (at(ix, iy + 1) * (1 - fx) + at(ix + 1, iy + 1) * fx) * fy
  );
}

/**
 * Automatically estimate Left/Right wall corners and Floor/Ceiling lines on a wall-mounted
 * A4 calibrated keyframe by analyzing directional edge energy in the rectified metric wall plane.
 */
export function autoDetectWallBounds(
  img: RawImage,
  H: Mat3,
  Hinv: Mat3,
  orientation: A4Orientation,
): DetectedWallBounds | null {
  const a4W = orientation === "portrait" ? A4_SHORT_M : A4_LONG_M;
  const a4H = orientation === "portrait" ? A4_LONG_M : A4_SHORT_M;

  // Determine the metric bounding box of the visible frame on the wall plane (clamped sensibly)
  const frameCorners: Pt[] = [
    { x: 4, y: 4 },
    { x: img.width - 5, y: 4 },
    { x: img.width - 5, y: img.height - 5 },
    { x: 4, y: img.height - 5 },
  ];
  let minX = -3.2;
  let maxX = 3.2 + a4W;
  let minY = -2.2;
  let maxY = 2.2 + a4H;

  const projCorners = frameCorners
    .map((p) => applyHomography(Hinv, p))
    .filter((p): p is Pt => p !== null && Math.abs(p.x) < 12 && Math.abs(p.y) < 12);
  if (projCorners.length >= 3) {
    minX = Math.max(-4.5, Math.min(...projCorners.map((p) => p.x)));
    maxX = Math.min(4.5 + a4W, Math.max(...projCorners.map((p) => p.x)));
    minY = Math.max(-2.8, Math.min(...projCorners.map((p) => p.y)));
    maxY = Math.min(2.8 + a4H, Math.max(...projCorners.map((p) => p.y)));
  }

  // Metric resolution: 20 mm per pixel -> ~300x200 rectified grid (super fast, ~3 ms)
  const resM = 0.02;
  const gw = Math.max(40, Math.min(480, Math.round((maxX - minX) / resM)));
  const gh = Math.max(40, Math.min(340, Math.round((maxY - minY) / resM)));
  const grid = new Float32Array(gw * gh);
  const valid = new Uint8Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const wy = minY + (gy + 0.5) * resM;
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      const wx = minX + (gx + 0.5) * resM;
      const px = applyHomography(H, { x: wx, y: wy });
      if (!px) continue;
      const lv = sampleLuma(img, px.x, px.y);
      if (lv >= 0) {
        grid[row + gx] = lv;
        valid[row + gx] = 1;
      }
    }
  }

  // Exclude A4 sheet rectangle + small margin so its strong border isn't picked as a wall corner
  const a4x0 = Math.floor((0 - 0.06 - minX) / resM);
  const a4x1 = Math.ceil((a4W + 0.06 - minX) / resM);
  const a4y0 = Math.floor((0 - 0.06 - minY) / resM);
  const a4y1 = Math.ceil((a4H + 0.06 - minY) / resM);

  // Project vertical edge strength |dI/dx| onto columns, and horizontal |dI/dy| onto rows
  const colEnergy = new Float32Array(gw);
  const colCount = new Float32Array(gw);
  const rowEnergy = new Float32Array(gh);
  const rowCount = new Float32Array(gh);

  for (let gy = 2; gy < gh - 2; gy++) {
    const row = gy * gw;
    for (let gx = 2; gx < gw - 2; gx++) {
      const idx = row + gx;
      if (!valid[idx] || !valid[idx - 1] || !valid[idx + 1] || !valid[idx - gw] || !valid[idx + gw]) {
        continue;
      }
      // Skip pixels inside the A4 paper exclusion box
      if (gx >= a4x0 && gx <= a4x1 && gy >= a4y0 && gy <= a4y1) continue;

      const gxDiff = Math.abs(grid[idx + 1] - grid[idx - 1]);
      const gyDiff = Math.abs(grid[idx + gw] - grid[idx - gw]);
      // Emphasize clean edges (strong gradient orthogonal to line, quiet along line)
      if (gxDiff > 5 && gxDiff > gyDiff * 1.15) colEnergy[gx] += gxDiff;
      colCount[gx]++;
      if (gyDiff > 5 && gyDiff > gxDiff * 1.15) rowEnergy[gy] += gyDiff;
      rowCount[gy]++;
    }
  }

  const colScore = new Float32Array(gw);
  const rowScore = new Float32Array(gh);
  for (let x = 2; x < gw - 2; x++) {
    if (colCount[x] > gh * 0.25) colScore[x] = colEnergy[x] / Math.sqrt(colCount[x]);
  }
  for (let y = 2; y < gh - 2; y++) {
    if (rowCount[y] > gw * 0.25) rowScore[y] = rowEnergy[y] / Math.sqrt(rowCount[y]);
  }

  const bestPeakInRange = (arr: Float32Array, lo: number, hi: number): { idx: number; score: number } | null => {
    const a = Math.max(2, Math.floor(lo));
    const b = Math.min(arr.length - 3, Math.ceil(hi));
    if (a >= b) return null;
    let bestIdx = -1;
    let bestVal = 0;
    for (let i = a; i <= b; i++) {
      // 3-bin smoothed peak
      const v = arr[i - 1] * 0.25 + arr[i] * 0.5 + arr[i + 1] * 0.25;
      if (v > bestVal) {
        bestVal = v;
        bestIdx = i;
      }
    }
    return bestIdx >= 0 && bestVal > 6 ? { idx: bestIdx, score: bestVal } : null;
  };

  // Search left of A4 (wx < -0.15 m) and right of A4 (wx > a4W + 0.15 m)
  const leftXLim = (-0.15 - minX) / resM;
  const rightXLim = (a4W + 0.15 - minX) / resM;
  // In A4 plane coordinates (Y down, matching image Y): ceiling is Y < -0.15 m, floor is Y > a4H + 0.15 m
  const ceilYLim = (-0.15 - minY) / resM;
  const floorYLim = (a4H + 0.15 - minY) / resM;

  const leftPeak = bestPeakInRange(colScore, 3, leftXLim);
  const rightPeak = bestPeakInRange(colScore, rightXLim, gw - 4);
  const ceilPeak = bestPeakInRange(rowScore, 3, ceilYLim);
  const floorPeak = bestPeakInRange(rowScore, floorYLim, gh - 4);

  if (!leftPeak || !rightPeak || !ceilPeak || !floorPeak) return null;

  const wxL = minX + (leftPeak.idx + 0.5) * resM;
  const wxR = minX + (rightPeak.idx + 0.5) * resM;
  const wyCeil = minY + (ceilPeak.idx + 0.5) * resM;
  const wyFloor = minY + (floorPeak.idx + 0.5) * resM;

  const midX = (wxL + wxR) / 2;
  const midY = (wyCeil + wyFloor) / 2;

  const leftPixel = applyHomography(H, { x: wxL, y: midY });
  const rightPixel = applyHomography(H, { x: wxR, y: midY });
  const ceilingPixel = applyHomography(H, { x: midX, y: wyCeil });
  const floorPixel = applyHomography(H, { x: midX, y: wyFloor });
  if (!leftPixel || !rightPixel || !ceilingPixel || !floorPixel) return null;

  const estimatedLengthM = Math.abs(wxR - wxL);
  const estimatedHeightM = Math.abs(wyFloor - wyCeil);
  if (estimatedLengthM < 0.4 || estimatedHeightM < 1.0) return null;

  const avgScore = (leftPeak.score + rightPeak.score + ceilPeak.score + floorPeak.score) / 4;
  const confidence = Math.max(0.15, Math.min(0.95, avgScore / 80));

  // Detect rectangular window / door openings inside the rectified wall interior
  const openings = detectRectifiedOpenings(
    grid,
    valid,
    gw,
    gh,
    minX,
    minY,
    resM,
    leftPeak.idx,
    rightPeak.idx,
    ceilPeak.idx,
    floorPeak.idx,
    a4x0,
    a4x1,
    a4y0,
    a4y1,
    H,
  );

  return {
    leftPixel,
    rightPixel,
    floorPixel,
    ceilingPixel,
    estimatedLengthM,
    estimatedHeightM,
    confidence,
    openings,
  };
}

/** Detect rectangular bright windows and floor-reaching doorways inside the rectified wall box. */
function detectRectifiedOpenings(
  grid: Float32Array,
  valid: Uint8Array,
  gw: number,
  gh: number,
  minX: number,
  minY: number,
  resM: number,
  xL: number,
  xR: number,
  yCeil: number,
  yFloor: number,
  a4x0: number,
  a4x1: number,
  a4y0: number,
  a4y1: number,
  H: Mat3,
): DetectedWallOpening[] {
  const bx0 = Math.max(2, xL + 2);
  const bx1 = Math.min(gw - 3, xR - 2);
  const by0 = Math.max(2, yCeil + 2);
  const by1 = Math.min(gh - 3, yFloor - 1);
  if (bx1 - bx0 < 20 || by1 - by0 < 20) return [];

  // Estimate wall background median luminance inside the wall (excluding A4 box)
  const hist = new Uint32Array(256);
  let total = 0;
  for (let y = by0; y <= by1; y++) {
    const row = y * gw;
    for (let x = bx0; x <= bx1; x++) {
      if (!valid[row + x]) continue;
      if (x >= a4x0 && x <= a4x1 && y >= a4y0 && y <= a4y1) continue;
      hist[Math.min(255, Math.max(0, Math.round(grid[row + x])))]++;
      total++;
    }
  }
  if (total < 100) return [];
  let acc = 0;
  let wallMed = 140;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= total * 0.5) { wallMed = v; break; }
  }

  const found: DetectedWallOpening[] = [];
  const visited = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);

  const scanMask = (polarity: "bright" | "dark") => {
    visited.fill(0);
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        const start = y * gw + x;
        if (visited[start] || !valid[start]) continue;
        if (x >= a4x0 && x <= a4x1 && y >= a4y0 && y <= a4y1) continue;
        const lv = grid[start];
        const match = polarity === "bright" ? lv >= wallMed + 35 : lv <= wallMed - 32;
        if (!match) continue;

        let head = 0, tail = 0;
        queue[tail++] = start;
        visited[start] = 1;
        let area = 0;
        let rx0 = x, rx1 = x, ry0 = y, ry1 = y;
        let hitsA4 = false;

        while (head < tail) {
          const cur = queue[head++];
          const cx = cur % gw;
          const cy = (cur - cx) / gw;
          area++;
          if (cx < rx0) rx0 = cx;
          if (cx > rx1) rx1 = cx;
          if (cy < ry0) ry0 = cy;
          if (cy > ry1) ry1 = cy;
          if (cx >= a4x0 && cx <= a4x1 && cy >= a4y0 && cy <= a4y1) hitsA4 = true;

          for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
            if (nx < bx0 || nx > bx1 || ny < by0 || ny > by1) continue;
            const ni = ny * gw + nx;
            if (visited[ni] || !valid[ni]) continue;
            const nl = grid[ni];
            const nm = polarity === "bright" ? nl >= wallMed + 30 : nl <= wallMed - 28;
            if (nm) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }

        if (hitsA4) continue;
        const boxW = rx1 - rx0 + 1;
        const boxH = ry1 - ry0 + 1;
        const solidity = area / Math.max(1, boxW * boxH);
        if (solidity < 0.72) continue;

        const widthM = boxW * resM;
        const heightM = boxH * resM;
        const sillM = Math.max(0, (yFloor - ry1) * resM);

        let kind: OpeningKind | null = null;
        if (polarity === "dark" && sillM <= 0.25 && widthM >= 0.55 && widthM <= 1.35 && heightM >= 1.6 && heightM <= 2.35) {
          kind = "door";
        } else if (sillM >= 0.25 && widthM >= 0.45 && widthM <= 2.6 && heightM >= 0.45 && heightM <= 1.95) {
          kind = "window";
        }
        if (!kind) continue;

        const p1 = applyHomography(H, { x: minX + rx0 * resM, y: minY + ry0 * resM });
        const p2 = applyHomography(H, { x: minX + (rx1 + 1) * resM, y: minY + (ry1 + 1) * resM });
        if (!p1 || !p2) continue;

        found.push({
          kind,
          p1,
          p2,
          widthM: Math.round(widthM * 1000) / 1000,
          heightM: Math.round(heightM * 1000) / 1000,
          sillM: Math.round(sillM * 1000) / 1000,
        });
      }
    }
  };

  scanMask("bright");
  scanMask("dark");
  return found.slice(0, 4);
}
