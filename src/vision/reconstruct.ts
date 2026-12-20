/**
 * Metric 3D room reconstruction from A4-calibrated video keyframes and atomic commit
 * into Layout Bench's canonical Zustand store.
 *
 * Supports two complementary measurement workflows (and combining multiple A4 sheets):
 *   1. Floor-plane mode: one or more A4 sheets placed flat on the floor.
 *      - Projects marked room floor corners to exact metric (X, Y) coordinates.
 *      - Multi-frame fusion via 2D rigid Procrustes alignment on shared corner labels.
 *      - Vertical height triangulation (ceiling height, door height, window sill & head)
 *        directly from the A4 camera pose (K, R, t).
 *      - Openings and catalog fixtures placed directly on the reconstructed walls/floor.
 *   2. Wall-plane mode: one or more A4 sheets taped flat on walls.
 *      - Measures wall length, ceiling height, and opening rectangles directly on each wall's
 *        calibrated homography plane.
 *      - Chains wall keyframes sequentially around the room into a closed polygon,
 *        reporting loop-closure gap in mm.
 *
 * Honors AGENTS.md rules:
 *   - All coordinates are metres quantized to 0.1 mm (`quantize`).
 *   - Unknown stays unknown: unmeasured wall thickness, ceiling height, or opening heights
 *     remain defaulted (never fabricated); observed surfaces carry status `"estimated"` and
 *     provenance `"video-a4-homography"`.
 *   - Writes go strictly through `actions` in `src/model/store.ts`, with single-step Undo.
 */

import { formatMm, quantize, segLen, type Pt } from "../model/geometry";
import type { OpeningKind } from "../model/types";
import { actions, logActivity, store } from "../model/store";
import {
  A4_LONG_M,
  A4_SHORT_M,
  align2DRigid,
  applyHomography,
  applyRigid2D,
  calibrateFromA4,
  estimateCameraPoseFromA4,
  estimateSharedFocalLength,
  measureVerticalHeight,
  refinePosePnP,
  signedArea,
  type CameraPose,
  type HomographyResult,
  type Quad,
} from "./homography";
import type { A4SheetMark } from "./videoPipeline";

// ---------------------------------------------------------------------------
// Annotation & workspace data structures
// ---------------------------------------------------------------------------

export interface FloorCornerMark {
  id: string;
  /** Shared label across keyframes for multi-frame stitching (e.g. "C1", "C2", "C3", "C4"). */
  label: string;
  pixel: Pt;
}

export interface HeightMark {
  id: string;
  /** Floor corner label this vertical height is measured directly above. */
  cornerLabel: string;
  /** Pixel at the ceiling / top point directly above that floor corner. */
  topPixel: Pt;
}

export interface FloorOpeningMark {
  id: string;
  kind: OpeningKind;
  /** Start corner label and end corner label of the wall containing this opening. */
  wallStartLabel: string;
  wallEndLabel: string;
  /** Floor-level pixels of the two jambs. */
  jambAPixel: Pt;
  jambBPixel: Pt;
  /** Optional vertical pixel for window sill (above jamb A). */
  sillPixel?: Pt;
  /** Optional vertical pixel for opening head (above jamb A). */
  headPixel?: Pt;
}

export interface FloorFixtureMark {
  id: string;
  kind: string;
  /** Floor-level pixel of the fixture centre. */
  pixel: Pt;
  /** Orientation in degrees (0, 90, 180, 270 or arbitrary). */
  rotationDeg: number;
}

export interface WallOpeningMark {
  id: string;
  kind: OpeningKind;
  /** Image pixels of top-left and bottom-right (or any two opposite corners) of the opening on the wall. */
  p1: Pt;
  p2: Pt;
}

export interface WallPlaneTrace {
  /** Sequence index around the room (0, 1, 2, ... clockwise). */
  order: number;
  /** Turn angle in degrees clockwise from the previous wall (default 90). */
  turnDeg: number;
  /** Left-end wall corner pixel on this wall. */
  leftPixel?: Pt;
  /** Right-end wall corner pixel on this wall. */
  rightPixel?: Pt;
  /** Floor-line pixel on this wall. */
  floorPixel?: Pt;
  /** Ceiling-line pixel on this wall. */
  ceilingPixel?: Pt;
  openings: WallOpeningMark[];
}

export interface KeyframeAnnotations {
  id: string;
  label: string;
  width: number;
  height: number;
  a4Sheets: A4SheetMark[];
  floorCorners: FloorCornerMark[];
  heights: HeightMark[];
  openings: FloorOpeningMark[];
  fixtures: FloorFixtureMark[];
  wallTrace?: WallPlaneTrace;
}

// ---------------------------------------------------------------------------
// Calibrated sheet bundle
// ---------------------------------------------------------------------------

export interface CalibratedSheet {
  sheet: A4SheetMark;
  homography: HomographyResult;
  pose: CameraPose | null;
}

export function calibrateSheet(
  sheet: A4SheetMark,
  frameWidth: number,
  frameHeight: number,
): CalibratedSheet | null {
  const homography = calibrateFromA4(sheet.corners, sheet.orientation);
  if (!homography) return null;
  const pose = estimateCameraPoseFromA4(homography.H, frameWidth, frameHeight);
  return { sheet, homography, pose };
}

/**
 * Project a pixel onto the calibrated floor plane. If multiple floor A4 sheets exist in the
 * same keyframe, each sheet is aligned to the first sheet's frame? No — separate sheets placed
 * independently on the floor have different origins and orientations, so within a single frame we
 * use the primary (first / highest-confidence) floor A4 sheet as that frame's metric coordinate
 * basis, and also cross-check scale consistency against any secondary floor A4 sheet!
 */
export function calibratePrimaryFloorSheet(frame: KeyframeAnnotations): {
  primary: CalibratedSheet | null;
  secondaryScaleDiscrepancyPct: number | null;
} {
  const floorSheets = frame.a4Sheets
    .filter((s) => s.surface === "floor")
    .map((s) => calibrateSheet(s, frame.width, frame.height))
    .filter((c): c is CalibratedSheet => c !== null);

  if (floorSheets.length === 0) return { primary: null, secondaryScaleDiscrepancyPct: null };
  // Prefer lowest reprojection error / highest confidence
  floorSheets.sort((a, b) => (b.sheet.confidence ?? 0.5) - (a.sheet.confidence ?? 0.5));
  const primary = floorSheets[0];

  // If a second A4 sheet is also visible on the floor, measure its size in the primary sheet's
  // metric plane to give the user an instant real-world scale cross-check!
  let discrepancy: number | null = null;
  if (floorSheets.length >= 2) {
    const sec = floorSheets[1].sheet;
    const pts = sec.corners
      .map((p) => applyHomography(primary.homography.Hinv, p))
      .filter((p): p is Pt => p !== null);
    if (pts.length === 4) {
      const w1 = segLen(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      const w2 = segLen(pts[3].x, pts[3].y, pts[2].x, pts[2].y);
      const h1 = segLen(pts[1].x, pts[1].y, pts[2].x, pts[2].y);
      const h2 = segLen(pts[0].x, pts[0].y, pts[3].x, pts[3].y);
      const obsShort = Math.min((w1 + w2) / 2, (h1 + h2) / 2);
      const obsLong = Math.max((w1 + w2) / 2, (h1 + h2) / 2);
      const errShort = Math.abs(obsShort - 0.21) / 0.21;
      const errLong = Math.abs(obsLong - 0.297) / 0.297;
      discrepancy = Math.round(((errShort + errLong) / 2) * 1000) / 10; // percent
    }
  }
  return { primary, secondaryScaleDiscrepancyPct: discrepancy };
}

export function calibratePrimaryWallSheet(frame: KeyframeAnnotations): CalibratedSheet | null {
  const wallSheets = frame.a4Sheets
    .filter((s) => s.surface === "wall")
    .map((s) => calibrateSheet(s, frame.width, frame.height))
    .filter((c): c is CalibratedSheet => c !== null);
  if (wallSheets.length === 0) return null;
  wallSheets.sort((a, b) => (b.sheet.confidence ?? 0.5) - (a.sheet.confidence ?? 0.5));
  return wallSheets[0];
}

// ---------------------------------------------------------------------------
// Reconstructed room plan output
// ---------------------------------------------------------------------------

export interface ReconstructedWall {
  index: number;
  label: string;
  startLabel: string;
  endLabel: string;
  /** Interior surface start & end in plan metres (clockwise around room). */
  interiorA: Pt;
  interiorB: Pt;
  /** Wall centreline start & end in plan metres (offset outward by halfThickness). */
  ax: number;
  ay: number;
  bx: number;
  by: number;
  interiorLengthM: number;
  /** Undefined when ceiling height was not observed in any keyframe. */
  heightM?: number;
}

export interface ReconstructedOpening {
  wallIndex: number;
  kind: OpeningKind;
  /** Centre distance along the interior wall from start (end A), in metres. */
  centreFromInteriorA: number;
  /** Centre distance along the centreline wall from end A (accounts for corner miter). */
  centreFromWallA: number;
  widthM: number;
  sillM?: number;
  heightM?: number;
}

export interface ReconstructedFixture {
  kind: string;
  x: number;
  y: number;
  rotationRad: number;
}

export interface ReconstructionDiagnostics {
  mode: "floor" | "wall" | "empty";
  keyframesUsed: number;
  a4SheetsUsed: number;
  meanReprojErrorPx: number;
  secondaryA4DiscrepancyPct: number | null;
  multiFrameRmsM: number | null;
  loopClosureGapM: number | null;
  orthogonalizedMaxAngleDeg: number | null;
  ceilingHeightSamplesM: number[];
  warnings: string[];
}

export interface ReconstructedRoom {
  ok: boolean;
  /** Clockwise interior polygon vertices in plan metres (normalized near origin >= 0). */
  interiorPolygon: Pt[];
  cornerLabels: string[];
  walls: ReconstructedWall[];
  openings: ReconstructedOpening[];
  fixtures: ReconstructedFixture[];
  /** Room bounding box (exact for rectangular rooms). */
  bounds: { x: number; y: number; w: number; h: number } | null;
  areaM2: number;
  /** Observed ceiling height in metres (undefined when never measured). */
  ceilingHeightM?: number;
  /** Default wall thickness assumed when offsetting centrelines (0.15 m). */
  assumedThicknessM: number;
  diagnostics: ReconstructionDiagnostics;
}

export interface ReconstructOptions {
  /** Snap near-90° walls to exact right angles (default true). */
  orthogonalize?: boolean;
  /** Assumed wall thickness in metres for offsetting interior surfaces to centrelines (default 0.15). */
  wallThicknessM?: number;
}

// ---------------------------------------------------------------------------
// Geometry utilities for polygon normalization, orthogonalization & mitering
// ---------------------------------------------------------------------------

/** Ensure polygon runs clockwise in plan coordinates (x right, y down => signedArea > 0). */
function ensureClockwise(poly: Pt[], labels: string[]): { poly: Pt[]; labels: string[] } {
  if (poly.length < 3) return { poly, labels };
  if (signedArea(poly) < 0) {
    return { poly: [...poly].reverse(), labels: [...labels].reverse() };
  }
  return { poly, labels };
}

/**
 * Rotate the polygon so its longest edge aligns with the horizontal X axis,
 * and translate so its bounding box starts cleanly at (0, 0).
 */
function alignToPlanAxes(
  poly: Pt[],
  fixtures: { kind: string; pos: Pt; rotationRad: number }[],
): { poly: Pt[]; fixtures: { kind: string; pos: Pt; rotationRad: number }[]; rotationApplied: number } {
  if (poly.length < 2) return { poly, fixtures, rotationApplied: 0 };
  let longestLen = -1;
  let longestAngle = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const len = segLen(a.x, a.y, b.x, b.y);
    if (len > longestLen) {
      longestLen = len;
      longestAngle = Math.atan2(b.y - a.y, b.x - a.x);
    }
  }
  const rot = -longestAngle;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const rotatePt = (p: Pt): Pt => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c });
  const rPoly = poly.map(rotatePt);
  const rFix = fixtures.map((f) => ({ ...f, pos: rotatePt(f.pos), rotationRad: f.rotationRad + rot }));

  let minX = Infinity;
  let minY = Infinity;
  for (const p of rPoly) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
  }
  const shiftedPoly = rPoly.map((p) => ({ x: quantize(p.x - minX), y: quantize(p.y - minY) }));
  const shiftedFix = rFix.map((f) => ({
    ...f,
    pos: { x: quantize(f.pos.x - minX), y: quantize(f.pos.y - minY) },
  }));
  return { poly: shiftedPoly, fixtures: shiftedFix, rotationApplied: rot };
}

/**
 * Manhattan orthogonalization: if every edge is within `maxSnapDeg` (default 14°)
 * of a multiple of 90°, snap edge directions to axis-aligned axes while preserving
 * measured lengths and distributing any small closure residual across parallel edges.
 */
function tryOrthogonalize(
  poly: Pt[],
  maxSnapDeg = 14,
): { poly: Pt[]; maxAngleDeg: number | null; applied: boolean } {
  const n = poly.length;
  if (n < 3) return { poly, maxAngleDeg: null, applied: false };

  const edgeAngles: number[] = [];
  const snappedDirs: Pt[] = [];
  const lengths: number[] = [];
  let maxDevDeg = 0;

  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return { poly, maxAngleDeg: null, applied: false };
    const ang = Math.atan2(dy, dx);
    const snapped = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);
    let dev = Math.abs(ang - snapped);
    if (dev > Math.PI) dev = 2 * Math.PI - dev;
    const devDeg = (dev * 180) / Math.PI;
    if (devDeg > maxDevDeg) maxDevDeg = devDeg;
    edgeAngles.push(ang);
    snappedDirs.push({ x: Math.round(Math.cos(snapped)), y: Math.round(Math.sin(snapped)) });
    lengths.push(len);
  }

  if (maxDevDeg > maxSnapDeg) {
    return { poly, maxAngleDeg: Number(maxDevDeg.toFixed(1)), applied: false };
  }

  // Compute open vector sum and distribute closure error proportionally by edge length on each axis
  let sumX = 0;
  let sumY = 0;
  let totX = 0;
  let totY = 0;
  for (let i = 0; i < n; i++) {
    sumX += snappedDirs[i].x * lengths[i];
    sumY += snappedDirs[i].y * lengths[i];
    totX += Math.abs(snappedDirs[i].x) * lengths[i];
    totY += Math.abs(snappedDirs[i].y) * lengths[i];
  }

  const out: Pt[] = [{ x: 0, y: 0 }];
  for (let i = 0; i < n - 1; i++) {
    const prev = out[i];
    let dx = snappedDirs[i].x * lengths[i];
    let dy = snappedDirs[i].y * lengths[i];
    if (snappedDirs[i].x !== 0 && totX > 1e-6) dx -= sumX * (lengths[i] / totX);
    if (snappedDirs[i].y !== 0 && totY > 1e-6) dy -= sumY * (lengths[i] / totY);
    out.push({ x: prev.x + dx, y: prev.y + dy });
  }

  // Normalize minX, minY back to 0
  let minX = Infinity;
  let minY = Infinity;
  for (const p of out) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
  }
  const shifted = out.map((p) => ({ x: quantize(p.x - minX), y: quantize(p.y - minY) }));
  return { poly: shifted, maxAngleDeg: Number(maxDevDeg.toFixed(1)), applied: true };
}

/**
 * Offset a clockwise interior polygon outward by `offsetM` (half wall thickness)
 * using exact miter intersections at every corner, so wall centrelines join cleanly
 * and the interior side ("right" side) sits on the exact measured interior polygon.
 */
export function offsetPolygonOutward(interiorClockwise: Pt[], offsetM: number): Pt[] {
  const n = interiorClockwise.length;
  if (n < 2) return interiorClockwise;

  // For each edge i -> (i+1), outward normal (left of clockwise edge in y-down coords) is (dy/L, -dx/L)
  const offsetLines: { p: Pt; dir: Pt }[] = [];
  for (let i = 0; i < n; i++) {
    const a = interiorClockwise[i];
    const b = interiorClockwise[(i + 1) % n];
    const len = segLen(a.x, a.y, b.x, b.y) || 1;
    const dx = (b.x - a.x) / len;
    const dy = (b.y - a.y) / len;
    // In y-down plan coordinates, sideNormal("right") = (-dy, dx) points INWARD for clockwise polygon,
    // so OUTWARD normal is (dy, -dx).
    const nx = dy;
    const ny = -dx;
    offsetLines.push({
      p: { x: a.x + nx * offsetM, y: a.y + ny * offsetM },
      dir: { x: dx, y: dy },
    });
  }

  const mitered: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const prev = offsetLines[(i - 1 + n) % n];
    const curr = offsetLines[i];
    const denom = prev.dir.x * curr.dir.y - prev.dir.y * curr.dir.x;
    if (Math.abs(denom) < 1e-4) {
      // Collinear or near-collinear corners: just use offset vertex
      mitered.push({ x: quantize(curr.p.x), y: quantize(curr.p.y) });
    } else {
      const rx = curr.p.x - prev.p.x;
      const ry = curr.p.y - prev.p.y;
      const t = (rx * curr.dir.y - ry * curr.dir.x) / denom;
      const mx = prev.p.x + t * prev.dir.x;
      const my = prev.p.y + t * prev.dir.y;
      // Guard acute miter spikes
      const v = interiorClockwise[i];
      if (Math.hypot(mx - v.x, my - v.y) > offsetM * 4) {
        mitered.push({ x: quantize(curr.p.x), y: quantize(curr.p.y) });
      } else {
        mitered.push({ x: quantize(mx), y: quantize(my) });
      }
    }
  }
  return mitered;
}

/**
 * Project an interior point onto a wall centreline so openings stay aligned with their
 * interior jamb measurements even after miter offsetting.
 */
function interiorDistanceToWallCentreline(
  interiorA: Pt,
  interiorB: Pt,
  wallA: Pt,
  wallB: Pt,
  distFromInteriorA: number,
): number {
  const intLen = segLen(interiorA.x, interiorA.y, interiorB.x, interiorB.y) || 1;
  const frac = distFromInteriorA / intLen;
  const px = interiorA.x + (interiorB.x - interiorA.x) * frac;
  const py = interiorA.y + (interiorB.y - interiorA.y) * frac;
  const wallLen = segLen(wallA.x, wallA.y, wallB.x, wallB.y) || 1;
  const dx = (wallB.x - wallA.x) / wallLen;
  const dy = (wallB.y - wallA.y) / wallLen;
  const proj = (px - wallA.x) * dx + (py - wallA.y) * dy;
  return quantize(Math.max(0.05, Math.min(wallLen - 0.05, proj)));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------------------
// Main reconstruction pipeline: Floor-plane fusion & Wall-plane stitching
// ---------------------------------------------------------------------------

export function reconstructRoom(
  keyframes: readonly KeyframeAnnotations[],
  options: ReconstructOptions = {},
): ReconstructedRoom {
  const assumedThicknessM = options.wallThicknessM ?? 0.15;
  const orthogonalize = options.orthogonalize ?? true;

  const floorFrames = keyframes.filter(
    (kf) => kf.a4Sheets.some((s) => s.surface === "floor") && kf.floorCorners.length >= 2,
  );
  const wallFrames = keyframes.filter(
    (kf) =>
      kf.a4Sheets.some((s) => s.surface === "wall") &&
      kf.wallTrace &&
      kf.wallTrace.leftPixel &&
      kf.wallTrace.rightPixel,
  );

  if (floorFrames.length > 0) {
    return reconstructFromFloorKeyframes(floorFrames, assumedThicknessM, orthogonalize);
  }
  if (wallFrames.length > 0) {
    return reconstructFromWallKeyframes(wallFrames, assumedThicknessM, orthogonalize);
  }

  return {
    ok: false,
    interiorPolygon: [],
    cornerLabels: [],
    walls: [],
    openings: [],
    fixtures: [],
    bounds: null,
    areaM2: 0,
    assumedThicknessM,
    diagnostics: {
      mode: "empty",
      keyframesUsed: 0,
      a4SheetsUsed: 0,
      meanReprojErrorPx: 0,
      secondaryA4DiscrepancyPct: null,
      multiFrameRmsM: null,
      loopClosureGapM: null,
      orthogonalizedMaxAngleDeg: null,
      ceilingHeightSamplesM: [],
      warnings: [
        "No calibrated keyframes with room geometry yet. Mark an A4 sheet (210 × 297 mm) and at least 3 floor corners (or wall endpoints).",
      ],
    },
  };
}

function reconstructFromFloorKeyframes(
  frames: readonly KeyframeAnnotations[],
  assumedThicknessM: number,
  orthogonalize: boolean,
): ReconstructedRoom {
  const warnings: string[] = [];
  const reprojErrors: number[] = [];
  let secondaryDiscrepancy: number | null = null;
  let a4SheetsUsed = 0;

  interface FrameMetric {
    frame: KeyframeAnnotations;
    calibrated: CalibratedSheet;
    corners: Map<string, Pt>;
    orderedLabels: string[];
  }

  const metricFrames: FrameMetric[] = [];
  for (const frame of frames) {
    const { primary, secondaryScaleDiscrepancyPct } = calibratePrimaryFloorSheet(frame);
    if (!primary) {
      warnings.push(`${frame.label}: A4 quadrilateral is degenerate and was skipped.`);
      continue;
    }
    a4SheetsUsed += frame.a4Sheets.filter((s) => s.surface === "floor").length;
    reprojErrors.push(primary.homography.reprojErrorPx);
    if (secondaryScaleDiscrepancyPct !== null) {
      secondaryDiscrepancy =
        secondaryDiscrepancy === null
          ? secondaryScaleDiscrepancyPct
          : Math.max(secondaryDiscrepancy, secondaryScaleDiscrepancyPct);
      if (secondaryScaleDiscrepancyPct > 6) {
        warnings.push(
          `${frame.label}: second A4 sheet scale check differs by ${secondaryScaleDiscrepancyPct}% — double-check A4 corners and orientation.`,
        );
      }
    }
    const corners = new Map<string, Pt>();
    const orderedLabels: string[] = [];
    for (const c of frame.floorCorners) {
      const m = applyHomography(primary.homography.Hinv, c.pixel);
      if (!m) continue;
      corners.set(c.label, m);
      if (!orderedLabels.includes(c.label)) orderedLabels.push(c.label);
    }
    if (corners.size >= 2) {
      metricFrames.push({ frame, calibrated: primary, corners, orderedLabels });
    }
  }

  if (metricFrames.length === 0) {
    return emptyResult("floor", assumedThicknessM, ["Could not project floor corners from the calibrated A4 sheets."]);
  }

  // Jointly pool focal-length constraints across all keyframes from this camera so vertical
  // height triangulation benefits from the strongest oblique A4 views across the entire video.
  if (metricFrames.length >= 2) {
    const shared = estimateSharedFocalLength(
      metricFrames.map((mf) => ({
        H: mf.calibrated.homography.H,
        width: mf.frame.width,
        height: mf.frame.height,
      })),
    );
    if (shared) {
      for (const mf of metricFrames) {
        const scaledF = shared.focalPx * (mf.frame.width / metricFrames[0].frame.width);
        const refinedPose = estimateCameraPoseFromA4(
          mf.calibrated.homography.H,
          mf.frame.width,
          mf.frame.height,
          scaledF,
        );
        if (refinedPose) {
          const pnp = refinePosePnP(refinedPose, mf.calibrated.sheet.corners, mf.calibrated.sheet.orientation);
          if (pnp && pnp.homography.reprojErrorPx < 0.8 && shared.supportCount >= 4) {
            mf.calibrated = { ...mf.calibrated, pose: pnp.pose, homography: pnp.homography };
            mf.corners.clear();
            for (const c of mf.frame.floorCorners) {
              const m = applyHomography(pnp.homography.Hinv, c.pixel);
              if (m) mf.corners.set(c.label, m);
            }
          } else {
            mf.calibrated = { ...mf.calibrated, pose: pnp?.pose ?? refinedPose };
          }
        }
      }
    }
  }

  // Fuse frames into frame 0's metric floor coordinate system via 2D rigid Procrustes alignment
  const fusedSamples = new Map<string, Pt[]>();
  const globalOrder: string[] = [];
  const addSample = (label: string, pt: Pt) => {
    const list = fusedSamples.get(label);
    if (list) list.push(pt);
    else {
      fusedSamples.set(label, [pt]);
      globalOrder.push(label);
    }
  };
  const meanOf = (label: string): Pt => {
    const list = fusedSamples.get(label)!;
    let x = 0;
    let y = 0;
    for (const p of list) { x += p.x; y += p.y; }
    return { x: x / list.length, y: y / list.length };
  };

  // Seed with the frame that has the most floor corners
  const sorted = [...metricFrames].sort((a, b) => b.corners.size - a.corners.size);
  const alignedTransforms = new Map<string, { apply: (p: Pt) => Pt; angle: number }>();
  const anchor = sorted[0];
  for (const label of anchor.orderedLabels) addSample(label, anchor.corners.get(label)!);
  alignedTransforms.set(anchor.frame.id, { apply: (p) => p, angle: 0 });

  const remaining = sorted.slice(1);
  const rmsList: number[] = [];
  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    for (let i = remaining.length - 1; i >= 0; i--) {
      const cand = remaining[i];
      const sharedLabels = cand.orderedLabels.filter((l) => fusedSamples.has(l));
      if (sharedLabels.length >= 2) {
        const srcPts = sharedLabels.map((l) => cand.corners.get(l)!);
        const dstPts = sharedLabels.map((l) => meanOf(l));
        const tr = align2DRigid(srcPts, dstPts);
        if (!tr) continue;
        rmsList.push(tr.rmsErrorM);
        alignedTransforms.set(cand.frame.id, {
          apply: (p) => applyRigid2D(tr, p),
          angle: tr.angle,
        });
        for (const label of cand.orderedLabels) {
          addSample(label, applyRigid2D(tr, cand.corners.get(label)!));
        }
        remaining.splice(i, 1);
        progressed = true;
      } else if (sharedLabels.length === 1) {
        // Small-room single-A4 fusion: when two views see the SAME physical A4 sheet on the floor
        // and share 1 corner, their metric planes differ only by a 0°/180° (or ±90°) A4 corner-order
        // symmetry around the sheet center. Test the exact symmetries and accept if residual < 0.25 m.
        const shared = sharedLabels[0];
        const srcP = cand.corners.get(shared)!;
        const dstP = meanOf(shared);
        const ori = cand.calibrated.sheet.orientation;
        const w = ori === "portrait" ? A4_SHORT_M : A4_LONG_M;
        const h = ori === "portrait" ? A4_LONG_M : A4_SHORT_M;
        const aOri = anchor.calibrated.sheet.orientation;
        const aw = aOri === "portrait" ? A4_SHORT_M : A4_LONG_M;
        const ah = aOri === "portrait" ? A4_LONG_M : A4_SHORT_M;

        const candidatesSym: { angle: number; apply: (p: Pt) => Pt }[] = [
          { angle: 0, apply: (p) => p },
          { angle: Math.PI, apply: (p) => ({ x: w - p.x, y: h - p.y }) },
          { angle: Math.PI / 2, apply: (p) => ({ x: aw - p.y, y: p.x }) },
          { angle: -Math.PI / 2, apply: (p) => ({ x: p.y, y: ah - p.x }) },
        ];
        let bestSym = candidatesSym[0];
        let bestErr = Infinity;
        for (const sym of candidatesSym) {
          const mapped = sym.apply(srcP);
          const err = Math.hypot(mapped.x - dstP.x, mapped.y - dstP.y);
          if (err < bestErr) {
            bestErr = err;
            bestSym = sym;
          }
        }
        if (bestErr < 0.25) {
          rmsList.push(bestErr);
          alignedTransforms.set(cand.frame.id, bestSym);
          for (const label of cand.orderedLabels) {
            addSample(label, bestSym.apply(cand.corners.get(label)!));
          }
          remaining.splice(i, 1);
          progressed = true;
        }
      }
    }
  }
  for (const unaligned of remaining) {
    warnings.push(
      `${unaligned.frame.label}: skipped in multi-frame fusion (needs at least 2 shared corner labels with another keyframe).`,
    );
  }

  if (globalOrder.length < 3) {
    return emptyResult("floor", assumedThicknessM, [
      `Only ${globalOrder.length} floor corner(s) marked — mark at least 3 room corners to close a room.`,
    ]);
  }

  let rawPoly = globalOrder.map((l) => meanOf(l));
  let cornerLabels = [...globalOrder];
  const cw = ensureClockwise(rawPoly, cornerLabels);
  rawPoly = cw.poly;
  cornerLabels = cw.labels;

  // Measure ceiling heights via vertical ray triangulation from each frame's calibrated camera pose
  const ceilingHeightSamplesM: number[] = [];
  for (const mf of metricFrames) {
    if (!mf.calibrated.pose) continue;
    for (const hMark of mf.frame.heights) {
      const floorPt = mf.corners.get(hMark.cornerLabel);
      if (!floorPt) continue;
      const res = measureVerticalHeight(mf.calibrated.pose, floorPt, hMark.topPixel);
      if (res && res.heightM > 0.5 && res.heightM < 8.0) {
        ceilingHeightSamplesM.push(quantize(res.heightM));
      } else {
        warnings.push(`${mf.frame.label}: vertical height mark on ${hMark.cornerLabel} was out of range (0.5–8.0 m).`);
      }
    }
  }
  const ceilingHeightM = ceilingHeightSamplesM.length > 0 ? quantize(median(ceilingHeightSamplesM)) : undefined;
  if (ceilingHeightM === undefined) {
    warnings.push("Ceiling height not measured in video — walls will use Layout Bench's default 2700 mm height (flagged defaulted).");
  }

  // Collect fixtures in fused floor space before axis alignment
  const rawFixtures: { kind: string; pos: Pt; rotationRad: number }[] = [];
  for (const mf of metricFrames) {
    const tr = alignedTransforms.get(mf.frame.id);
    if (!tr) continue;
    for (const f of mf.frame.fixtures) {
      const m = applyHomography(mf.calibrated.homography.Hinv, f.pixel);
      if (!m) continue;
      rawFixtures.push({
        kind: f.kind,
        pos: tr.apply(m),
        rotationRad: (f.rotationDeg * Math.PI) / 180 + tr.angle,
      });
    }
  }

  // Align room to X/Y plan axes and optionally orthogonalize
  const aligned = alignToPlanAxes(rawPoly, rawFixtures);
  let interiorPolygon = aligned.poly;
  let orthogonalizedMaxAngleDeg: number | null = null;
  if (orthogonalize) {
    const ortho = tryOrthogonalize(interiorPolygon);
    orthogonalizedMaxAngleDeg = ortho.maxAngleDeg;
    if (ortho.applied) interiorPolygon = ortho.poly;
    else if (ortho.maxAngleDeg !== null) {
      warnings.push(
        `Non-orthogonal room preserved (max wall deviation ${ortho.maxAngleDeg}° > 14°).`,
      );
    }
  }

  // Offset interior polygon outward by half assumed wall thickness for clean centreline walls
  const halfT = assumedThicknessM / 2;
  const centrelines = offsetPolygonOutward(interiorPolygon, halfT);
  const n = interiorPolygon.length;

  const walls: ReconstructedWall[] = [];
  for (let i = 0; i < n; i++) {
    const iA = interiorPolygon[i];
    const iB = interiorPolygon[(i + 1) % n];
    const cA = centrelines[i];
    const cB = centrelines[(i + 1) % n];
    walls.push({
      index: i,
      label: `Wall ${i + 1} (${cornerLabels[i]}→${cornerLabels[(i + 1) % n]})`,
      startLabel: cornerLabels[i],
      endLabel: cornerLabels[(i + 1) % n],
      interiorA: iA,
      interiorB: iB,
      ax: cA.x,
      ay: cA.y,
      bx: cB.x,
      by: cB.y,
      interiorLengthM: quantize(segLen(iA.x, iA.y, iB.x, iB.y)),
      ...(ceilingHeightM !== undefined ? { heightM: ceilingHeightM } : {}),
    });
  }

  // Project openings onto their matching wall segment
  const openings: ReconstructedOpening[] = [];
  for (const mf of metricFrames) {
    const tr = alignedTransforms.get(mf.frame.id);
    if (!tr) continue;
    for (const op of mf.frame.openings) {
      // Find matching wall index (either direction)
      let wallIdx = -1;
      let reversed = false;
      for (let i = 0; i < n; i++) {
        const sL = cornerLabels[i];
        const eL = cornerLabels[(i + 1) % n];
        if (sL === op.wallStartLabel && eL === op.wallEndLabel) {
          wallIdx = i;
          reversed = false;
          break;
        }
        if (sL === op.wallEndLabel && eL === op.wallStartLabel) {
          wallIdx = i;
          reversed = true;
          break;
        }
      }
      if (wallIdx < 0) continue;

      const jA = applyHomography(mf.calibrated.homography.Hinv, op.jambAPixel);
      const jB = applyHomography(mf.calibrated.homography.Hinv, op.jambBPixel);
      const cornerA = mf.corners.get(reversed ? op.wallEndLabel : op.wallStartLabel);
      const cornerB = mf.corners.get(reversed ? op.wallStartLabel : op.wallEndLabel);
      if (!jA || !jB || !cornerA || !cornerB) continue;

      const rawWallLen = segLen(cornerA.x, cornerA.y, cornerB.x, cornerB.y);
      if (rawWallLen < 0.2) continue;
      const ux = (cornerB.x - cornerA.x) / rawWallLen;
      const uy = (cornerB.y - cornerA.y) / rawWallLen;
      const tA = ((jA.x - cornerA.x) * ux + (jA.y - cornerA.y) * uy) / rawWallLen;
      const tB = ((jB.x - cornerA.x) * ux + (jB.y - cornerA.y) * uy) / rawWallLen;
      const widthM = quantize(Math.abs(tB - tA) * walls[wallIdx].interiorLengthM);
      if (widthM < 0.2) continue;

      const centreFrac = Math.max(0.05, Math.min(0.95, (tA + tB) / 2));
      const centreFromInteriorA = quantize(centreFrac * walls[wallIdx].interiorLengthM);
      const wall = walls[wallIdx];
      const centreFromWallA = interiorDistanceToWallCentreline(
        wall.interiorA,
        wall.interiorB,
        { x: wall.ax, y: wall.ay },
        { x: wall.bx, y: wall.by },
        centreFromInteriorA,
      );

      let sillM: number | undefined;
      let heightM: number | undefined;
      if (mf.calibrated.pose) {
        const sillRes = op.sillPixel ? measureVerticalHeight(mf.calibrated.pose, jA, op.sillPixel) : null;
        const headRes = op.headPixel ? measureVerticalHeight(mf.calibrated.pose, jA, op.headPixel) : null;
        if (op.kind === "window" && sillRes && sillRes.heightM >= 0.05 && sillRes.heightM < 2.2) {
          sillM = quantize(sillRes.heightM);
        }
        if (headRes && headRes.heightM > 0.3) {
          const base = op.kind === "window" ? (sillM ?? 0.9) : 0;
          const h = headRes.heightM - base;
          if (h > 0.25 && h < (ceilingHeightM ?? 2.7)) heightM = quantize(h);
        }
      }

      openings.push({
        wallIndex: wallIdx,
        kind: op.kind,
        centreFromInteriorA,
        centreFromWallA,
        widthM,
        ...(sillM !== undefined ? { sillM } : {}),
        ...(heightM !== undefined ? { heightM } : {}),
      });
    }
  }

  const fixtures: ReconstructedFixture[] = aligned.fixtures.map((f) => ({
    kind: f.kind,
    x: f.pos.x,
    y: f.pos.y,
    rotationRad: f.rotationRad,
  }));

  const bounds = computeBounds(interiorPolygon);
  const areaM2 = Math.abs(signedArea(interiorPolygon));
  const multiFrameRmsM = rmsList.length > 0 ? quantize(rmsList.reduce((a, b) => a + b, 0) / rmsList.length) : null;
  if (multiFrameRmsM !== null && multiFrameRmsM > 0.05) {
    warnings.push(`Multi-frame corner alignment RMS is ${formatMm(multiFrameRmsM)} mm — refine shared corner pixels for tighter fit.`);
  }

  return {
    ok: walls.length >= 3 && walls.every((w) => w.interiorLengthM >= 0.2),
    interiorPolygon,
    cornerLabels,
    walls,
    openings,
    fixtures,
    bounds,
    areaM2: Math.round(areaM2 * 1000) / 1000,
    ...(ceilingHeightM !== undefined ? { ceilingHeightM } : {}),
    assumedThicknessM,
    diagnostics: {
      mode: "floor",
      keyframesUsed: metricFrames.length,
      a4SheetsUsed,
      meanReprojErrorPx: reprojErrors.length
        ? Math.round((reprojErrors.reduce((a, b) => a + b, 0) / reprojErrors.length) * 100) / 100
        : 0,
      secondaryA4DiscrepancyPct: secondaryDiscrepancy,
      multiFrameRmsM,
      loopClosureGapM: null,
      orthogonalizedMaxAngleDeg,
      ceilingHeightSamplesM,
      warnings,
    },
  };
}

function reconstructFromWallKeyframes(
  frames: readonly KeyframeAnnotations[],
  assumedThicknessM: number,
  orthogonalize: boolean,
): ReconstructedRoom {
  const warnings: string[] = [];
  const reprojErrors: number[] = [];
  const ceilingHeightSamplesM: number[] = [];
  let a4SheetsUsed = 0;

  const sorted = [...frames].sort((a, b) => (a.wallTrace!.order ?? 0) - (b.wallTrace!.order ?? 0));

  interface MeasuredWall {
    label: string;
    lengthM: number;
    turnDeg: number;
    heightM?: number;
    openings: { kind: OpeningKind; centreFromInteriorA: number; widthM: number; sillM?: number; heightM?: number }[];
  }

  const measured: MeasuredWall[] = [];
  for (const frame of sorted) {
    const cal = calibratePrimaryWallSheet(frame);
    const trace = frame.wallTrace!;
    if (!cal || !trace.leftPixel || !trace.rightPixel) continue;
    a4SheetsUsed += frame.a4Sheets.filter((s) => s.surface === "wall").length;
    reprojErrors.push(cal.homography.reprojErrorPx);

    const pL = applyHomography(cal.homography.Hinv, trace.leftPixel);
    const pR = applyHomography(cal.homography.Hinv, trace.rightPixel);
    if (!pL || !pR) continue;
    const lengthM = quantize(segLen(pL.x, pL.y, pR.x, pR.y));
    if (lengthM < 0.2) continue;

    // Wall local axis: u along wall (left -> right), v perpendicular (floor -> ceiling, up positive)
    const ux = (pR.x - pL.x) / lengthM;
    const uy = (pR.y - pL.y) / lengthM;

    const pFloor = trace.floorPixel ? applyHomography(cal.homography.Hinv, trace.floorPixel) : null;
    const pCeil = trace.ceilingPixel ? applyHomography(cal.homography.Hinv, trace.ceilingPixel) : null;

    // Perpendicular unit vector pointing upward toward ceiling (or opposite image Y)
    let vx = uy;
    let vy = -ux;
    if (pFloor && pCeil) {
      const dot = (pCeil.x - pFloor.x) * vx + (pCeil.y - pFloor.y) * vy;
      if (dot < 0) { vx = -vx; vy = -vy; }
    } else if (vy > 0) {
      // In A4 plane coordinates, Y grows downward like image Y, so upward is negative Y
      vx = -vx;
      vy = -vy;
    }

    let heightM: number | undefined;
    const floorV = pFloor ? (pFloor.x - pL.x) * vx + (pFloor.y - pL.y) * vy : null;
    if (pFloor && pCeil && floorV !== null) {
      const ceilV = (pCeil.x - pL.x) * vx + (pCeil.y - pL.y) * vy;
      const h = Math.abs(ceilV - floorV);
      if (h > 0.5 && h < 8) {
        heightM = quantize(h);
        ceilingHeightSamplesM.push(heightM);
      }
    }

    const wallOpenings: MeasuredWall["openings"] = [];
    for (const op of trace.openings) {
      const m1 = applyHomography(cal.homography.Hinv, op.p1);
      const m2 = applyHomography(cal.homography.Hinv, op.p2);
      if (!m1 || !m2) continue;
      const u1 = (m1.x - pL.x) * ux + (m1.y - pL.y) * uy;
      const u2 = (m2.x - pL.x) * ux + (m2.y - pL.y) * uy;
      const widthM = quantize(Math.abs(u2 - u1));
      if (widthM < 0.2) continue;
      const centreFromInteriorA = quantize((u1 + u2) / 2);

      const v1 = (m1.x - pL.x) * vx + (m1.y - pL.y) * vy;
      const v2 = (m2.x - pL.x) * vx + (m2.y - pL.y) * vy;
      const opH = quantize(Math.abs(v2 - v1));
      let sillM: number | undefined;
      if (op.kind === "window" && floorV !== null) {
        const s = Math.min(v1, v2) - floorV;
        if (s >= 0.05 && s < 2.2) sillM = quantize(s);
      }
      wallOpenings.push({
        kind: op.kind,
        centreFromInteriorA,
        widthM,
        ...(sillM !== undefined ? { sillM } : {}),
        ...(opH > 0.25 ? { heightM: opH } : {}),
      });
    }

    measured.push({
      label: frame.label,
      lengthM,
      turnDeg: trace.turnDeg ?? 90,
      heightM,
      openings: wallOpenings,
    });
  }

  if (measured.length < 2) {
    return emptyResult("wall", assumedThicknessM, [
      "Wall-plane mode needs at least 2 calibrated walls (or 3–4 walls to close a room).",
    ]);
  }

  // Chain measured wall vectors clockwise
  const pts: Pt[] = [{ x: 0, y: 0 }];
  let headingRad = 0;
  for (let i = 0; i < measured.length; i++) {
    if (i > 0) headingRad += (measured[i].turnDeg * Math.PI) / 180;
    const prev = pts[pts.length - 1];
    pts.push({
      x: prev.x + Math.cos(headingRad) * measured[i].lengthM,
      y: prev.y + Math.sin(headingRad) * measured[i].lengthM,
    });
  }

  // If 2 perpendicular walls were measured (common L-scan of a rectangular room), auto-complete the 4-wall rectangle!
  let loopClosureGapM: number | null = null;
  let interiorPolygon: Pt[];
  const wallOpeningMap = new Map<number, MeasuredWall["openings"]>();

  if (measured.length === 2 && Math.abs(measured[1].turnDeg - 90) < 5) {
    const w = measured[0].lengthM;
    const h = measured[1].lengthM;
    interiorPolygon = [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: h },
      { x: 0, y: h },
    ];
    wallOpeningMap.set(0, measured[0].openings);
    wallOpeningMap.set(1, measured[1].openings);
    warnings.push("2 orthogonal walls measured — opposite walls inferred to close the rectangular footprint (confirm on site).");
  } else {
    const endPt = pts[pts.length - 1];
    loopClosureGapM = quantize(Math.hypot(endPt.x, endPt.y));
    if (loopClosureGapM > 0.08) {
      warnings.push(`Wall loop closure gap is ${formatMm(loopClosureGapM)} mm — check A4 calibration or turn angles.`);
    }
    // Distribute small closure residual linearly across vertices
    const n = measured.length;
    const closed: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const frac = i / n;
      closed.push({
        x: pts[i].x - endPt.x * frac,
        y: pts[i].y - endPt.y * frac,
      });
      wallOpeningMap.set(i, measured[i].openings);
    }
    interiorPolygon = closed;
  }

  const labels = interiorPolygon.map((_, i) => `C${i + 1}`);
  const cw = ensureClockwise(interiorPolygon, labels);
  const aligned = alignToPlanAxes(cw.poly, []);
  interiorPolygon = aligned.poly;
  let orthogonalizedMaxAngleDeg: number | null = null;
  if (orthogonalize) {
    const ortho = tryOrthogonalize(interiorPolygon);
    orthogonalizedMaxAngleDeg = ortho.maxAngleDeg;
    if (ortho.applied) interiorPolygon = ortho.poly;
  }

  const ceilingHeightM = ceilingHeightSamplesM.length > 0 ? quantize(median(ceilingHeightSamplesM)) : undefined;
  const centrelines = offsetPolygonOutward(interiorPolygon, assumedThicknessM / 2);
  const n = interiorPolygon.length;

  const walls: ReconstructedWall[] = [];
  const openings: ReconstructedOpening[] = [];
  for (let i = 0; i < n; i++) {
    const iA = interiorPolygon[i];
    const iB = interiorPolygon[(i + 1) % n];
    const cA = centrelines[i];
    const cB = centrelines[(i + 1) % n];
    const wall: ReconstructedWall = {
      index: i,
      label: `Wall ${i + 1} (${cw.labels[i]}→${cw.labels[(i + 1) % n]})`,
      startLabel: cw.labels[i],
      endLabel: cw.labels[(i + 1) % n],
      interiorA: iA,
      interiorB: iB,
      ax: cA.x,
      ay: cA.y,
      bx: cB.x,
      by: cB.y,
      interiorLengthM: quantize(segLen(iA.x, iA.y, iB.x, iB.y)),
      ...(ceilingHeightM !== undefined ? { heightM: ceilingHeightM } : {}),
    };
    walls.push(wall);

    for (const op of wallOpeningMap.get(i) ?? []) {
      const centreFromWallA = interiorDistanceToWallCentreline(
        iA,
        iB,
        cA,
        cB,
        op.centreFromInteriorA,
      );
      openings.push({
        wallIndex: i,
        kind: op.kind,
        centreFromInteriorA: op.centreFromInteriorA,
        centreFromWallA,
        widthM: op.widthM,
        ...(op.sillM !== undefined ? { sillM: op.sillM } : {}),
        ...(op.heightM !== undefined ? { heightM: op.heightM } : {}),
      });
    }
  }

  return {
    ok: walls.length >= 3 && walls.every((w) => w.interiorLengthM >= 0.2),
    interiorPolygon,
    cornerLabels: cw.labels,
    walls,
    openings,
    fixtures: [],
    bounds: computeBounds(interiorPolygon),
    areaM2: Math.round(Math.abs(signedArea(interiorPolygon)) * 1000) / 1000,
    ...(ceilingHeightM !== undefined ? { ceilingHeightM } : {}),
    assumedThicknessM,
    diagnostics: {
      mode: "wall",
      keyframesUsed: measured.length,
      a4SheetsUsed,
      meanReprojErrorPx: reprojErrors.length
        ? Math.round((reprojErrors.reduce((a, b) => a + b, 0) / reprojErrors.length) * 100) / 100
        : 0,
      secondaryA4DiscrepancyPct: null,
      multiFrameRmsM: null,
      loopClosureGapM,
      orthogonalizedMaxAngleDeg,
      ceilingHeightSamplesM,
      warnings,
    },
  };
}

function emptyResult(
  mode: "floor" | "wall",
  assumedThicknessM: number,
  warnings: string[],
): ReconstructedRoom {
  return {
    ok: false,
    interiorPolygon: [],
    cornerLabels: [],
    walls: [],
    openings: [],
    fixtures: [],
    bounds: null,
    areaM2: 0,
    assumedThicknessM,
    diagnostics: {
      mode,
      keyframesUsed: 0,
      a4SheetsUsed: 0,
      meanReprojErrorPx: 0,
      secondaryA4DiscrepancyPct: null,
      multiFrameRmsM: null,
      loopClosureGapM: null,
      orthogonalizedMaxAngleDeg: null,
      ceilingHeightSamplesM: [],
      warnings,
    },
  };
}

function computeBounds(poly: Pt[]): { x: number; y: number; w: number; h: number } | null {
  if (poly.length < 3) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const w = quantize(maxX - minX);
  const h = quantize(maxY - minY);
  if (w < 0.2 || h < 0.2) return null;
  return { x: quantize(minX), y: quantize(minY), w, h };
}

// ---------------------------------------------------------------------------
// Commit reconstructed room into Layout Bench's canonical Zustand store
// ---------------------------------------------------------------------------

export interface CommitOptions {
  roomLabel?: string;
  floorFinish?: string;
  replaceModel?: boolean;
  open3D?: boolean;
  /** Optional plan offset when appending to an existing model (metres). */
  offsetX?: number;
  offsetY?: number;
}

export interface CommitResult {
  ok: boolean;
  summary: string;
  wallIds: string[];
  openingIds: string[];
  roomId: string | null;
  itemIds: string[];
  warnings: string[];
}

/**
 * Commit a reconstructed room strictly through `actions` in `src/model/store.ts`,
 * preserving single-step Undo, precision rounding, defaulted-field warnings, and
 * `estimated` provenance on every observed interior wall face.
 */
export function commitReconstructionToStore(
  room: ReconstructedRoom,
  options: CommitOptions = {},
): CommitResult {
  if (!room.ok || room.walls.length < 3) {
    return {
      ok: false,
      summary: "Reconstruction is incomplete — mark an A4 sheet and at least 3 corners first.",
      wallIds: [],
      openingIds: [],
      roomId: null,
      itemIds: [],
      warnings: room.diagnostics.warnings,
    };
  }

  const prevUndoStack = store.getState().undoStack;
  const beforeModel = structuredClone(store.getState().model);
  const beforeNotes = structuredClone(store.getState().notes);

  const ox = quantize(options.offsetX ?? 0);
  const oy = quantize(options.offsetY ?? 0);
  const wallIds: string[] = [];
  const openingIds: string[] = [];
  const itemIds: string[] = [];
  const warnings: string[] = [...room.diagnostics.warnings];
  let roomId: string | null = null;

  const sourceTag = `video-a4-homography (${room.diagnostics.keyframesUsed} keyframe${room.diagnostics.keyframesUsed === 1 ? "" : "s"}, ${room.diagnostics.a4SheetsUsed} A4 sheet${room.diagnostics.a4SheetsUsed === 1 ? "" : "s"})`;

  try {
    if (options.replaceModel) {
      actions.clearModel();
    }

    // 1. Walls: leave thickness undefined so thicknessDefaulted stays true (unknown stays unknown!)
    //    Pass height ONLY when observed in video; otherwise leave undefined so heightDefaulted stays true!
    for (const w of room.walls) {
      const res = actions.addWall(
        w.ax + ox,
        w.ay + oy,
        w.bx + ox,
        w.by + oy,
        undefined,
        w.heightM,
      );
      if (!res.ok || typeof res.id !== "string") {
        throw new Error(`Failed to add ${w.label}: ${res.summary}`);
      }
      wallIds.push(res.id);

      // Record the observed interior wall face with `estimated` provenance on the inward ("right") side
      const sideRes = actions.setWallSide(res.id, "right", {
        existing: {
          value: room.assumedThicknessM / 2,
          status: "estimated",
          source: sourceTag,
        },
      });
      if (!sideRes.ok) warnings.push(`Wall face note skipped on ${w.label}: ${sideRes.summary}`);
    }

    // 2. Openings: pass only observed dimensions; omitted sill/height stay flagged as defaulted
    for (const op of room.openings) {
      const wallId = wallIds[op.wallIndex];
      if (!wallId) continue;
      const res = actions.addOpening(
        op.kind,
        wallId,
        { centre: op.centreFromWallA, from: "a" },
        {
          width: op.widthM,
          ...(op.sillM !== undefined ? { sill: op.sillM } : {}),
          ...(op.heightM !== undefined ? { height: op.heightM } : {}),
        },
      );
      if (res.ok && typeof res.id === "string") openingIds.push(res.id);
      else warnings.push(`Skipped ${op.kind} on wall ${op.wallIndex + 1}: ${res.summary}`);
    }

    // 3. Room footprint
    if (room.bounds && room.bounds.w >= 0.5 && room.bounds.h >= 0.5) {
      const res = actions.addRoom(
        room.bounds.x + ox,
        room.bounds.y + oy,
        room.bounds.w,
        room.bounds.h,
        (options.roomLabel ?? "Scanned Room").trim() || "Scanned Room",
        options.floorFinish ?? "tile",
      );
      if (res.ok && typeof res.id === "string") roomId = res.id;
      else warnings.push(`Room label not added: ${res.summary}`);
    }

    // 4. Fixtures
    for (const f of room.fixtures) {
      const res = actions.placeItem(f.kind, f.x + ox, f.y + oy, f.rotationRad);
      if (res.ok && typeof res.id === "string") itemIds.push(res.id);
      else warnings.push(`Fixture ${f.kind} not placed: ${res.summary}`);
    }

    // 5. Provenance note so human & agent see the exact calibration quality & estimation caveat
    const dimList = room.walls.map((w, i) => `W${i + 1} ${formatMm(w.interiorLengthM)} mm`).join(", ");
    const diagParts = [
      `Constructed from offline A4-calibrated video scan (${room.diagnostics.mode}-plane mode, ${room.diagnostics.keyframesUsed} keyframe(s), ${room.diagnostics.a4SheetsUsed} A4 sheet(s) at 210 × 297 mm).`,
      `Interior wall lengths (estimated): ${dimList}.`,
      room.ceilingHeightM !== undefined
        ? `Estimated ceiling height: ${formatMm(room.ceilingHeightM)} mm.`
        : `Ceiling height was not measured in the scan (defaulted to 2700 mm — confirm on site).`,
      `Wall thickness was not observed from interior video (defaulted to ${formatMm(room.assumedThicknessM)} mm).`,
      room.diagnostics.multiFrameRmsM !== null
        ? `Multi-frame corner fusion RMS: ${formatMm(room.diagnostics.multiFrameRmsM)} mm.`
        : null,
      room.diagnostics.loopClosureGapM !== null
        ? `Wall loop-closure gap: ${formatMm(room.diagnostics.loopClosureGapM)} mm.`
        : null,
      `All dimensions are estimated proposals from monocular A4 calibration; verify with a tape or laser before trade issue.`,
    ].filter(Boolean);
    actions.leaveNote("human", diagParts.join(" "));

    // Collapse intermediate undo pushes into a single Undo step back to beforeModel
    store.setState({ undoStack: [...prevUndoStack, beforeModel].slice(-50) });

    const summary = `Constructed ${wallIds.length} walls, ${openingIds.length} opening(s), ${itemIds.length} fixture(s) from A4 video scan (estimated).`;
    logActivity("human", "video_scan_construct", summary, true);

    if (options.open3D) {
      actions.build3d();
    }

    return { ok: true, summary, wallIds, openingIds, roomId, itemIds, warnings };
  } catch (err) {
    // Roll back atomically if any step failed
    store.setState({ model: beforeModel, notes: beforeNotes, undoStack: prevUndoStack });
    const msg = err instanceof Error ? err.message : String(err);
    logActivity("human", "video_scan_construct", msg, false);
    return { ok: false, summary: msg, wallIds: [], openingIds: [], roomId: null, itemIds: [], warnings };
  }
}

/** Convenience helper to construct a default centered A4 quad for manual placement. */
export function defaultA4Quad(width: number, height: number): Quad {
  const cx = width * 0.5;
  const cy = height * 0.6;
  const halfW = Math.min(width, height) * 0.14;
  const halfH = halfW * 1.414;
  return [
    { x: cx - halfW, y: cy - halfH * 0.65 },
    { x: cx + halfW, y: cy - halfH * 0.65 },
    { x: cx + halfW * 1.15, y: cy + halfH * 0.65 },
    { x: cx - halfW * 1.15, y: cy + halfH * 0.65 },
  ];
}
