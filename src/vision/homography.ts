/**
 * Planar homography, single-view A4 camera pose estimation, vertical height triangulation,
 * and 2D rigid multi-frame alignment.
 *
 * Pure TypeScript, zero external dependencies, deterministic and 100% offline.
 * All metric lengths are in metres (matching Layout Bench's domain model).
 */

import type { Pt } from "../model/geometry";

/** ISO 216 A4 sheet exact physical dimensions in metres. */
export const A4_SHORT_M = 0.21;
export const A4_LONG_M = 0.297;
export const A4_ASPECT = A4_LONG_M / A4_SHORT_M; // ~1.41421356

export type A4Orientation = "portrait" | "landscape";

/** 4 corners in image pixels, ordered clockwise: [TL, TR, BR, BL]. */
export type Quad = [Pt, Pt, Pt, Pt];

/** 3×3 row-major matrix stored as 9 numbers. */
export type Mat3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CameraPose {
  /** Estimated focal length in pixels (assuming fx = fy = f). */
  focalPx: number;
  /** Principal point in image pixels. */
  cx: number;
  cy: number;
  /** Horizontal field of view in degrees implied by focalPx and image width. */
  fovDeg: number;
  /** Whether focal length came from perspective foreshortening or nominal fallback. */
  focalSource: "homography" | "nominal";
  /** 3×3 rotation matrix columns [r1, r2, r3] mapping plane coords (X, Y, Z) to camera coords. */
  r1: Vec3;
  r2: Vec3;
  r3: Vec3;
  /** Camera-frame translation vector of the plane origin (metres). */
  t: Vec3;
  /** Camera position in plane coordinates (metres), with Z > 0 above the plane. */
  cameraPos: Vec3;
}

export interface HomographyResult {
  /** Metric plane (metres) -> image pixels. */
  H: Mat3;
  /** Image pixels -> metric plane (metres). */
  Hinv: Mat3;
  /** RMS reprojection error of the 4 A4 corners in image pixels. */
  reprojErrorPx: number;
}

export interface RigidTransform2D {
  /** Rotation angle in radians. */
  angle: number;
  cos: number;
  sin: number;
  tx: number;
  ty: number;
  /** RMS alignment residual across matched points, in metres. */
  rmsErrorM: number;
}

// ---------------------------------------------------------------------------
// Basic vector & matrix helpers
// ---------------------------------------------------------------------------

const dot3 = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const norm3 = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
const scale3 = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const sub3 = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const add3 = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const cross3 = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const normalize3 = (a: Vec3): Vec3 => {
  const n = norm3(a);
  return n > 1e-12 ? scale3(a, 1 / n) : { x: 0, y: 0, z: 0 };
};

export function mat3Mul(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

export function invert3x3(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-15) return null;
  const invDet = 1 / det;
  return [
    A * invDet, D * invDet, G * invDet,
    B * invDet, E * invDet, H * invDet,
    C * invDet, F * invDet, I * invDet,
  ];
}

export function applyHomography(H: Mat3, p: Pt): Pt | null {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null;
  return {
    x: (H[0] * p.x + H[1] * p.y + H[2]) / w,
    y: (H[3] * p.x + H[4] * p.y + H[5]) / w,
  };
}

// ---------------------------------------------------------------------------
// Quad geometry helpers
// ---------------------------------------------------------------------------

/** Signed polygon area in image coordinates (y down: positive = clockwise on screen). */
export function signedArea(pts: readonly Pt[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/** True when a 4-vertex polygon is strictly convex and non-degenerate. */
export function isConvexQuad(q: readonly Pt[]): boolean {
  if (q.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cr) < 1e-6) return false;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Order 4 corners consistently clockwise in image space (y down), starting from
 * the top-left-most corner: [TL, TR, BR, BL].
 */
export function orderQuadClockwise(pts: readonly Pt[]): Quad {
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
  const sorted = [...pts].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );
  // Start from the corner with smallest (x + y), which is visually top-left
  let best = 0;
  let bestSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y;
    if (s < bestSum) {
      bestSum = s;
      best = i;
    }
  }
  const out = [
    sorted[best % 4],
    sorted[(best + 1) % 4],
    sorted[(best + 2) % 4],
    sorted[(best + 3) % 4],
  ];
  return out as Quad;
}

/** Return the 4 metric plane corners (metres) of an A4 sheet in [TL, TR, BR, BL] order. */
export function a4PlaneCorners(orientation: A4Orientation): Quad {
  const w = orientation === "portrait" ? A4_SHORT_M : A4_LONG_M;
  const h = orientation === "portrait" ? A4_LONG_M : A4_SHORT_M;
  return [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: 0, y: h },
  ];
}

// ---------------------------------------------------------------------------
// Linear solver (Gaussian elimination with partial pivoting)
// ---------------------------------------------------------------------------

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = r;
      }
    }
    if (!Number.isFinite(maxVal) || maxVal < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

/** Hartley isotropic normalization for numerical conditioning of DLT. */
function normalizePoints(pts: readonly Pt[]): { norm: Pt[]; T: Mat3 } {
  const n = pts.length;
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
  }
  mx /= n;
  my /= n;
  let meanDist = 0;
  for (const p of pts) meanDist += Math.hypot(p.x - mx, p.y - my);
  meanDist /= n;
  const s = meanDist > 1e-12 ? Math.SQRT2 / meanDist : 1;
  const T: Mat3 = [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1];
  const norm = pts.map((p) => ({ x: s * (p.x - mx), y: s * (p.y - my) }));
  return { norm, T };
}

/**
 * Solve the 2D planar homography mapping `src` points -> `dst` points using
 * Hartley-normalized Direct Linear Transform (DLT) + normal equations for >= 4 points.
 */
export function solveHomography(src: readonly Pt[], dst: readonly Pt[]): HomographyResult | null {
  if (src.length < 4 || src.length !== dst.length) return null;
  const ns = normalizePoints(src);
  const nd = normalizePoints(dst);

  // Build design matrix A (2n x 8) and rhs b (2n) with h_22 = 1 in normalized coordinates.
  // For exact 4-point case we solve directly; for >4 points we solve A^T A h = A^T b.
  const rows: number[][] = [];
  const rhs: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const x = ns.norm[i].x;
    const y = ns.norm[i].y;
    const u = nd.norm[i].x;
    const v = nd.norm[i].y;
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    rhs.push(u);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    rhs.push(v);
  }

  let h8: number[] | null;
  if (rows.length === 8) {
    h8 = solveLinearSystem(rows, rhs);
  } else {
    const AtA: number[][] = Array.from({ length: 8 }, () => new Array(8).fill(0));
    const Atb: number[] = new Array(8).fill(0);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const val = rhs[r];
      for (let i = 0; i < 8; i++) {
        Atb[i] += row[i] * val;
        for (let j = i; j < 8; j++) AtA[i][j] += row[i] * row[j];
      }
    }
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < i; j++) AtA[i][j] = AtA[j][i];
    }
    h8 = solveLinearSystem(AtA, Atb);
  }
  if (!h8) return null;

  const Hnorm: Mat3 = [h8[0], h8[1], h8[2], h8[3], h8[4], h8[5], h8[6], h8[7], 1];
  const TdstInv = invert3x3(nd.T);
  if (!TdstInv) return null;

  const Hraw = mat3Mul(mat3Mul(TdstInv, Hnorm), ns.T);
  const scale = Math.abs(Hraw[8]) > 1e-12 ? Hraw[8] : 1;
  const H = Hraw.map((v) => v / scale) as Mat3;
  const Hinv = invert3x3(H);
  if (!Hinv) return null;

  let errSq = 0;
  for (let i = 0; i < src.length; i++) {
    const proj = applyHomography(H, src[i]);
    if (!proj) return null;
    errSq += (proj.x - dst[i].x) ** 2 + (proj.y - dst[i].y) ** 2;
  }
  const reprojErrorPx = Math.sqrt(errSq / src.length);
  return { H, Hinv, reprojErrorPx };
}

/**
 * Calibrate a planar homography from an A4 sheet's 4 image corners [TL, TR, BR, BL].
 */
export function calibrateFromA4(
  imageQuad: Quad,
  orientation: A4Orientation,
): HomographyResult | null {
  if (!isConvexQuad(imageQuad)) return null;
  const planeCorners = a4PlaneCorners(orientation);
  return solveHomography(planeCorners, imageQuad);
}

// ---------------------------------------------------------------------------
// Aspect ratio check & camera pose (K, R, t) recovery from a single A4 quad
// ---------------------------------------------------------------------------

/**
 * Given a unit-square homography [0,1]^2 -> imageQuad, estimate the physical aspect ratio
 * (width / height) of the observed rectangle using a known or estimated focal length.
 * Useful for verifying whether a detected quadrilateral matches A4 (1.414 or 0.707)
 * and suggesting portrait vs landscape orientation.
 */
export function estimateRectAspectRatio(
  imageQuad: Quad,
  frameWidth: number,
  frameHeight: number,
  focalPx?: number,
): { aspect: number; suggestedOrientation: A4Orientation; ratioError: number } | null {
  const unit: Quad = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  const res = solveHomography(unit, imageQuad);
  if (!res) return null;
  const cx = frameWidth / 2;
  const cy = frameHeight / 2;
  const H = res.H;

  // Shift to centered image coordinates: Hc = T_c * H
  const h1x = H[0] - cx * H[6];
  const h1y = H[3] - cy * H[6];
  const h1z = H[6];
  const h2x = H[1] - cx * H[7];
  const h2y = H[4] - cy * H[7];
  const h2z = H[7];

  // Try estimating focal length from orthogonality h1^T K^-T K^-1 h2 = 0
  let f = focalPx ?? (frameWidth / (2 * Math.tan((62 * Math.PI) / 360)));
  if (!focalPx && Math.abs(h1z * h2z) > 1e-10) {
    const f2 = -(h1x * h2x + h1y * h2y) / (h1z * h2z);
    const fMin = frameWidth * 0.3;
    const fMax = frameWidth * 2.5;
    if (f2 > fMin * fMin && f2 < fMax * fMax) {
      f = Math.sqrt(f2);
    }
  }

  const len1 = Math.hypot(h1x / f, h1y / f, h1z);
  const len2 = Math.hypot(h2x / f, h2y / f, h2z);
  if (!(len1 > 1e-9 && len2 > 1e-9)) return null;
  const aspect = len1 / len2; // width / height

  const errPortrait = Math.abs(aspect - 1 / A4_ASPECT) / (1 / A4_ASPECT);
  const errLandscape = Math.abs(aspect - A4_ASPECT) / A4_ASPECT;
  const suggestedOrientation: A4Orientation = errPortrait <= errLandscape ? "portrait" : "landscape";
  const ratioError = Math.min(errPortrait, errLandscape);
  return { aspect, suggestedOrientation, ratioError };
}

/**
 * Recover approximate camera intrinsics K (focal length) and 3D pose (R, t) relative
 * to the A4 plane Z = 0 from the A4 homography H (plane metres -> image pixels).
 *
 * Uses the two homography metric constraints:
 *   (1) r1 · r2 = 0   =>  (h1x*h2x + h1y*h2y)/f^2 + h1z*h2z = 0
 *   (2) |r1| = |r2|   =>  (h1x^2 + h1y^2 - h2x^2 - h2y^2)/f^2 + (h1z^2 - h2z^2) = 0
 * Falls back gracefully to a nominal 62-degree horizontal FOV when the A4 sheet is
 * viewed nearly straight-on (where perspective foreshortening is weak).
 */
export function estimateCameraPoseFromA4(
  H: Mat3,
  frameWidth: number,
  frameHeight: number,
  overrideFocalPx?: number,
): CameraPose | null {
  const cx = frameWidth / 2;
  const cy = frameHeight / 2;

  const h1x = H[0] - cx * H[6];
  const h1y = H[3] - cy * H[6];
  const h1z = H[6];

  const h2x = H[1] - cx * H[7];
  const h2y = H[4] - cy * H[7];
  const h2z = H[7];

  const h3x = H[2] - cx * H[8];
  const h3y = H[5] - cy * H[8];
  const h3z = H[8];

  const nominalF = frameWidth / (2 * Math.tan((62 * Math.PI) / 360));
  const fMin = frameWidth * 0.3;
  const fMax = frameWidth * 2.4;

  let focalPx = overrideFocalPx ?? nominalF;
  let focalSource: "homography" | "nominal" = overrideFocalPx ? "homography" : "nominal";

  if (!overrideFocalPx) {
    const candidates: { f2: number; weight: number }[] = [];
    const denom1 = h1z * h2z;
    if (Math.abs(denom1) > 1e-8) {
      const f2 = -(h1x * h2x + h1y * h2y) / denom1;
      if (f2 >= fMin * fMin && f2 <= fMax * fMax) {
        candidates.push({ f2, weight: Math.abs(denom1) });
      }
    }
    const denom2 = h1z * h1z - h2z * h2z;
    if (Math.abs(denom2) > 1e-8) {
      const f2 = -(h1x * h1x + h1y * h1y - h2x * h2x - h2y * h2y) / denom2;
      if (f2 >= fMin * fMin && f2 <= fMax * fMax) {
        candidates.push({ f2, weight: Math.abs(denom2) * 0.8 });
      }
    }
    if (candidates.length > 0) {
      // Weighted average in log-f space
      let wSum = 0;
      let logSum = 0;
      for (const c of candidates) {
        wSum += c.weight;
        logSum += c.weight * Math.log(Math.sqrt(c.f2));
      }
      focalPx = Math.exp(logSum / wSum);
      focalSource = "homography";
    }
  }

  // K^-1 * h_i
  const k1: Vec3 = { x: h1x / focalPx, y: h1y / focalPx, z: h1z };
  const k2: Vec3 = { x: h2x / focalPx, y: h2y / focalPx, z: h2z };
  const k3: Vec3 = { x: h3x / focalPx, y: h3y / focalPx, z: h3z };

  const n1 = norm3(k1);
  const n2 = norm3(k2);
  if (!(n1 > 1e-9 && n2 > 1e-9)) return null;

  // Ensure the plane origin lies in front of the camera (t.z > 0)
  let sign = 1;
  if (k3.z < 0) sign = -1;
  const lambda = sign / ((n1 + n2) / 2);

  // Symmetric orthonormalization of r1 and r2 in the plane they span
  const u1 = normalize3(scale3(k1, lambda));
  const u2 = normalize3(scale3(k2, lambda));
  const mid = normalize3(add3(u1, u2));
  const diff = normalize3(sub3(u1, u2));
  let r1: Vec3;
  let r2: Vec3;
  if (norm3(mid) > 1e-6 && norm3(diff) > 1e-6) {
    const s = Math.SQRT1_2;
    r1 = normalize3(add3(scale3(mid, s), scale3(diff, s)));
    r2 = normalize3(sub3(scale3(mid, s), scale3(diff, s)));
  } else {
    r1 = u1;
    r2 = normalize3(sub3(u2, scale3(u1, dot3(u1, u2))));
  }
  const r3 = normalize3(cross3(r1, r2));
  const t = scale3(k3, lambda);

  // Camera position in plane coordinates: C = -R^T t
  const cameraPos: Vec3 = {
    x: -dot3(r1, t),
    y: -dot3(r2, t),
    z: -dot3(r3, t),
  };

  const fovDeg = (2 * Math.atan(frameWidth / (2 * focalPx)) * 180) / Math.PI;
  return { focalPx, cx, cy, fovDeg, focalSource, r1, r2, r3, t, cameraPos };
}

/**
 * Jointly estimate a single shared camera focal length (in pixels) across multiple A4
 * homographies from the same video/camera. Pools both orthogonality and equal-norm
 * constraints from all oblique frames and rejects outliers via weighted median, reducing
 * single-frame focal ambiguity for 3D vertical height triangulation.
 */
export function estimateSharedFocalLength(
  observations: readonly { H: Mat3; width: number; height: number }[],
): { focalPx: number; fovDeg: number; supportCount: number } | null {
  if (observations.length === 0) return null;
  const refW = observations[0].width;
  const estimates: { fNorm: number; weight: number }[] = [];

  for (const obs of observations) {
    const { H, width, height } = obs;
    const cx = width / 2;
    const cy = height / 2;
    const h1x = H[0] - cx * H[6];
    const h1y = H[3] - cy * H[6];
    const h1z = H[6];
    const h2x = H[1] - cx * H[7];
    const h2y = H[4] - cy * H[7];
    const h2z = H[7];

    const fMin = width * 0.3;
    const fMax = width * 2.5;

    const denom1 = h1z * h2z;
    if (Math.abs(denom1) > 1e-8) {
      const f2 = -(h1x * h2x + h1y * h2y) / denom1;
      if (f2 >= fMin * fMin && f2 <= fMax * fMax) {
        estimates.push({ fNorm: Math.sqrt(f2) / width, weight: Math.abs(denom1) });
      }
    }
    const denom2 = h1z * h1z - h2z * h2z;
    if (Math.abs(denom2) > 1e-8) {
      const f2 = -(h1x * h1x + h1y * h1y - h2x * h2x - h2y * h2y) / denom2;
      if (f2 >= fMin * fMin && f2 <= fMax * fMax) {
        estimates.push({ fNorm: Math.sqrt(f2) / width, weight: Math.abs(denom2) * 0.8 });
      }
    }
  }

  if (estimates.length === 0) return null;
  estimates.sort((a, b) => a.fNorm - b.fNorm);
  const totalW = estimates.reduce((s, e) => s + e.weight, 0);
  let acc = 0;
  let medianNorm = estimates[Math.floor(estimates.length / 2)].fNorm;
  for (const e of estimates) {
    acc += e.weight;
    if (acc >= totalW / 2) {
      medianNorm = e.fNorm;
      break;
    }
  }

  // Refine with weighted log-mean of inliers within ±25% of the weighted median
  let wSum = 0;
  let logSum = 0;
  let support = 0;
  for (const e of estimates) {
    if (Math.abs(e.fNorm - medianNorm) / medianNorm <= 0.25) {
      wSum += e.weight;
      logSum += e.weight * Math.log(e.fNorm);
      support++;
    }
  }
  const fNormFinal = wSum > 0 ? Math.exp(logSum / wSum) : medianNorm;
  const focalPx = fNormFinal * refW;
  const fovDeg = (2 * Math.atan(refW / (2 * focalPx)) * 180) / Math.PI;
  return { focalPx, fovDeg, supportCount: support };
}

// ---------------------------------------------------------------------------
// 6-DOF Levenberg-Marquardt Planar PnP Refinement (eliminates 2 unphysical shear DOFs)
// ---------------------------------------------------------------------------

function rodriguesMat(wx: number, wy: number, wz: number): number[][] {
  const th = Math.hypot(wx, wy, wz);
  if (th < 1e-12) {
    return [
      [1, -wz, wy],
      [wz, 1, -wx],
      [-wy, wx, 1],
    ];
  }
  const kx = wx / th;
  const ky = wy / th;
  const kz = wz / th;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const v = 1 - c;
  return [
    [c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s],
    [ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s],
    [kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v],
  ];
}

function mul3x3(A: number[][], B: number[][]): number[][] {
  return [0, 1, 2].map((i) =>
    [0, 1, 2].map((j) => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]),
  );
}

/**
 * Refine a 6-DOF rigid planar pose (R, t) against the 4 A4 image corners via Levenberg-Marquardt
 * optimization with camera intrinsics (focalPx, cx, cy) held fixed.
 *
 * Compared to unconstrained 8-DOF DLT, enforcing exact 210 × 297 mm metric rigidity eliminates
 * 2 unphysical shear/aspect degrees of freedom and cuts distant room-corner extrapolation error
 * by ~4–5× under sub-pixel corner noise.
 */
export function refinePosePnP(
  initialPose: CameraPose,
  imageQuad: Quad,
  orientation: A4Orientation,
  maxIters = 15,
): { pose: CameraPose; homography: HomographyResult } | null {
  const planePts = a4PlaneCorners(orientation);
  const { focalPx: F, cx: CX, cy: CY } = initialPose;

  let R: number[][] = [
    [initialPose.r1.x, initialPose.r2.x, initialPose.r3.x],
    [initialPose.r1.y, initialPose.r2.y, initialPose.r3.y],
    [initialPose.r1.z, initialPose.r2.z, initialPose.r3.z],
  ];
  let t: [number, number, number] = [initialPose.t.x, initialPose.t.y, initialPose.t.z];

  const evalRes = (Rm: number[][], tm: [number, number, number]): number[] | null => {
    const res: number[] = [];
    for (let i = 0; i < 4; i++) {
      const X = planePts[i].x;
      const Y = planePts[i].y;
      const xc = Rm[0][0] * X + Rm[0][1] * Y + tm[0];
      const yc = Rm[1][0] * X + Rm[1][1] * Y + tm[1];
      const zc = Rm[2][0] * X + Rm[2][1] * Y + tm[2];
      if (!(zc > 0.05)) return null;
      res.push((F * xc) / zc + CX - imageQuad[i].x, (F * yc) / zc + CY - imageQuad[i].y);
    }
    return res;
  };

  let r = evalRes(R, t);
  if (!r) return null;
  let cost = r.reduce((s, v) => s + v * v, 0);
  let lambda = 1e-3;
  const eps = 1e-6;

  for (let iter = 0; iter < maxIters; iter++) {
    const J: number[][] = Array.from({ length: 8 }, () => new Array(6).fill(0));
    let jacOk = true;
    for (let k = 0; k < 6; k++) {
      const d = [0, 0, 0, 0, 0, 0];
      d[k] = eps;
      const Rn = k < 3 ? mul3x3(rodriguesMat(d[0], d[1], d[2]), R) : R;
      const tn: [number, number, number] = k >= 3 ? [t[0] + d[3], t[1] + d[4], t[2] + d[5]] : t;
      const rn = evalRes(Rn, tn);
      if (!rn) { jacOk = false; break; }
      for (let i = 0; i < 8; i++) J[i][k] = (rn[i] - r[i]) / eps;
    }
    if (!jacOk) break;

    const JtJ: number[][] = Array.from({ length: 6 }, () => new Array(6).fill(0));
    const Jtr: number[] = new Array(6).fill(0);
    for (let i = 0; i < 8; i++) {
      for (let a = 0; a < 6; a++) {
        Jtr[a] -= J[i][a] * r[i];
        for (let b = 0; b < 6; b++) JtJ[a][b] += J[i][a] * J[i][b];
      }
    }
    for (let a = 0; a < 6; a++) JtJ[a][a] += lambda * (JtJ[a][a] + 1e-4);

    const step = solveLinearSystem(JtJ, Jtr);
    if (!step) break;

    const Rn = mul3x3(rodriguesMat(step[0], step[1], step[2]), R);
    const tn: [number, number, number] = [t[0] + step[3], t[1] + step[4], t[2] + step[5]];
    const rn = evalRes(Rn, tn);
    if (!rn) {
      lambda *= 4;
      continue;
    }
    const cn = rn.reduce((s, v) => s + v * v, 0);
    if (cn < cost) {
      const improved = cost - cn;
      R = Rn;
      t = tn;
      r = rn;
      cost = cn;
      lambda = Math.max(1e-7, lambda * 0.5);
      if (improved < 1e-8) break;
    } else {
      lambda = Math.min(1e6, lambda * 4);
    }
  }

  // Build exact rigid planar homography H = K [r1 r2 t]
  const Hraw: Mat3 = [
    F * R[0][0] + CX * R[2][0], F * R[0][1] + CX * R[2][1], F * t[0] + CX * t[2],
    F * R[1][0] + CY * R[2][0], F * R[1][1] + CY * R[2][1], F * t[1] + CY * t[2],
    R[2][0], R[2][1], t[2],
  ];
  const sc = Math.abs(Hraw[8]) > 1e-12 ? Hraw[8] : 1;
  const H = Hraw.map((v) => v / sc) as Mat3;
  const Hinv = invert3x3(H);
  if (!Hinv) return null;

  const r1: Vec3 = { x: R[0][0], y: R[1][0], z: R[2][0] };
  const r2: Vec3 = { x: R[0][1], y: R[1][1], z: R[2][1] };
  const r3: Vec3 = { x: R[0][2], y: R[1][2], z: R[2][2] };
  const tv: Vec3 = { x: t[0], y: t[1], z: t[2] };
  const cameraPos: Vec3 = {
    x: -dot3(r1, tv),
    y: -dot3(r2, tv),
    z: -dot3(r3, tv),
  };

  return {
    pose: { ...initialPose, r1, r2, r3, t: tv, cameraPos },
    homography: { H, Hinv, reprojErrorPx: Math.sqrt(cost / 4) },
  };
}

/**
 * Given a calibrated floor camera pose (Z = 0 is the floor, Z goes vertically UP or DOWN
 * matching camera side), a metric floor point (floorPt.x, floorPt.y, 0), and an image pixel
 * `topPixel` vertically above that floor point (e.g. ceiling corner or door head),
 * compute the metric height above the floor in metres.
 *
 * Solves the closest point between the camera ray through `topPixel` and the vertical
 * line P(z) = (floorPt.x, floorPt.y, z) in 3D plane coordinates.
 */
export function measureVerticalHeight(
  pose: CameraPose,
  floorPt: Pt,
  topPixel: Pt,
): { heightM: number; rayMissM: number } | null {
  // Ray direction in camera coords: d_cam = [(u - cx)/f, (v - cy)/f, 1]
  const dxCam = (topPixel.x - pose.cx) / pose.focalPx;
  const dyCam = (topPixel.y - pose.cy) / pose.focalPx;
  const dCam: Vec3 = normalize3({ x: dxCam, y: dyCam, z: 1 });

  // Transform ray direction into plane coords: d_world = R^T * d_cam
  const dWorld: Vec3 = {
    x: dot3(pose.r1, dCam),
    y: dot3(pose.r2, dCam),
    z: dot3(pose.r3, dCam),
  };

  // Upward normal direction: the side of the floor plane where the camera lives
  const upSign = pose.cameraPos.z >= 0 ? 1 : -1;

  // Ray: R(s) = C + s * dWorld, s > 0
  // Vertical line: L(h) = (floorPt.x, floorPt.y, upSign * h)
  // Minimize ||C + s * dWorld - L(h)||^2 over (s, h):
  // In XY plane alone: s projects closest to (floorPt.x, floorPt.y)
  const dxy2 = dWorld.x * dWorld.x + dWorld.y * dWorld.y;
  if (dxy2 < 1e-9) return null; // ray is parallel to vertical line

  const rx = floorPt.x - pose.cameraPos.x;
  const ry = floorPt.y - pose.cameraPos.y;
  const s = (rx * dWorld.x + ry * dWorld.y) / dxy2;
  if (!(s > 0.05)) return null; // behind camera

  const rayPt = add3(pose.cameraPos, scale3(dWorld, s));
  const heightM = upSign * rayPt.z;
  const rayMissM = Math.hypot(rayPt.x - floorPt.x, rayPt.y - floorPt.y);

  if (!Number.isFinite(heightM)) return null;
  return { heightM, rayMissM };
}

/**
 * Project a 3D point in plane coordinates (X, Y, heightM above floor) into image pixels
 * using a calibrated CameraPose. Useful for verifying reprojection & synthetic tests.
 */
export function project3DPoint(pose: CameraPose, pt: { x: number; y: number; heightM: number }): Pt | null {
  const upSign = pose.cameraPos.z >= 0 ? 1 : -1;
  const z = upSign * pt.heightM;
  // P_cam = R * P_world + t
  const xc = pose.r1.x * pt.x + pose.r2.x * pt.y + pose.r3.x * z + pose.t.x;
  const yc = pose.r1.y * pt.x + pose.r2.y * pt.y + pose.r3.y * z + pose.t.y;
  const zc = pose.r1.z * pt.x + pose.r2.z * pt.y + pose.r3.z * z + pose.t.z;
  if (!(zc > 1e-6)) return null;
  return {
    x: pose.focalPx * (xc / zc) + pose.cx,
    y: pose.focalPx * (yc / zc) + pose.cy,
  };
}

// ---------------------------------------------------------------------------
// 2D Rigid Alignment (Procrustes / Kabsch) for multi-frame floor stitching
// ---------------------------------------------------------------------------

/**
 * Compute the optimal 2D rigid transform (rotation + translation, scale = 1 because
 * every keyframe is already calibrated to exact metres via its A4 sheet!) mapping
 * `srcPts` onto `dstPts`.
 * Requires at least 2 distinct point pairs.
 */
export function align2DRigid(srcPts: readonly Pt[], dstPts: readonly Pt[]): RigidTransform2D | null {
  const n = srcPts.length;
  if (n < 2 || n !== dstPts.length) return null;

  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    sx += srcPts[i].x;
    sy += srcPts[i].y;
    dx += dstPts[i].x;
    dy += dstPts[i].y;
  }
  sx /= n; sy /= n; dx /= n; dy /= n;

  let cSum = 0;
  let sSum = 0;
  let spread = 0;
  for (let i = 0; i < n; i++) {
    const px = srcPts[i].x - sx;
    const py = srcPts[i].y - sy;
    const qx = dstPts[i].x - dx;
    const qy = dstPts[i].y - dy;
    spread += px * px + py * py;
    cSum += px * qx + py * qy;
    sSum += px * qy - py * qx;
  }
  if (spread < 1e-9) return null;

  const angle = Math.atan2(sSum, cSum);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const tx = dx - (cos * sx - sin * sy);
  const ty = dy - (sin * sx + cos * sy);

  let errSq = 0;
  for (let i = 0; i < n; i++) {
    const rx = cos * srcPts[i].x - sin * srcPts[i].y + tx;
    const ry = sin * srcPts[i].x + cos * srcPts[i].y + ty;
    errSq += (rx - dstPts[i].x) ** 2 + (ry - dstPts[i].y) ** 2;
  }
  return { angle, cos, sin, tx, ty, rmsErrorM: Math.sqrt(errSq / n) };
}

export function applyRigid2D(tr: RigidTransform2D, p: Pt): Pt {
  return {
    x: tr.cos * p.x - tr.sin * p.y + tr.tx,
    y: tr.sin * p.x + tr.cos * p.y + tr.ty,
  };
}
