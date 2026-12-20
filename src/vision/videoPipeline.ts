/**
 * Browser-side video capture, streaming pipelined frame extraction, temporal KLT A4
 * propagation, sharpness ranking, and parallel JPEG thumbnail encoding.
 */

import { computeSharpness, detectA4Sheets, refineQuadSubpixel, type DetectedA4, type RawImage } from "./a4Detect";
import {
  decodeVideoWithEngine,
  resolveAnalysisEngine,
  type DecodedSample,
  type EngineSelection,
  type FrameAnalysisResult,
  type PipelineTelemetry,
} from "./engine";
import type { A4Orientation, Quad } from "./homography";
import { trackQuadKLT } from "./tracker";

export type A4Surface = "floor" | "wall";

export interface A4SheetMark {
  id: string;
  label: string;
  surface: A4Surface;
  orientation: A4Orientation;
  /** 4 corners in full-frame pixels, clockwise [TL, TR, BR, BL]. */
  corners: Quad;
  /** Whether this sheet was auto-detected (or KLT-tracked) vs placed manually. */
  autoDetected: boolean;
  trackedFromNeighbor?: boolean;
  confidence?: number;
}

export interface CapturedFrame {
  id: string;
  label: string;
  /** Timestamp in seconds within the source video (0 for still images). */
  timestampSec: number;
  width: number;
  height: number;
  dataUrl: string;
  sharpness: number;
  a4Sheets: A4SheetMark[];
}

export interface ExtractVideoOptions {
  sampleCount?: number;
  maxKeyframes?: number;
  maxEdgePx?: number;
  engines?: EngineSelection;
  onProgress?: (fraction: number, status: string) => void;
}

export interface ExtractVideoResult {
  keyframes: CapturedFrame[];
  durationSec: number;
  telemetry: PipelineTelemetry;
}

let frameCounter = 0;
export const nextVisionId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${(frameCounter++).toString(36)}`;

function detectionsToMarks(detections: DetectedA4[], defaultSurface: A4Surface = "floor"): A4SheetMark[] {
  return detections.map((det, idx) => ({
    id: nextVisionId("a4"),
    label: `A4 #${idx + 1}`,
    surface: defaultSurface,
    orientation: det.orientation,
    corners: det.corners,
    autoDetected: true,
    confidence: det.confidence,
  }));
}

function scaleQuad(quad: Quad, sx: number, sy: number): Quad {
  return [
    { x: quad[0].x * sx, y: quad[0].y * sy },
    { x: quad[1].x * sx, y: quad[1].y * sy },
    { x: quad[2].x * sx, y: quad[2].y * sy },
    { x: quad[3].x * sx, y: quad[3].y * sy },
  ];
}

function toImageData(rgba: Uint8ClampedArray, width: number, height: number): ImageData {
  if (rgba.buffer instanceof ArrayBuffer && rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength) {
    return new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height);
  }
  return new ImageData(new Uint8ClampedArray(rgba), width, height);
}

async function finalizeKeptSample(
  sample: DecodedSample,
  detectionsAtAnalysisRes: DetectedA4[],
): Promise<{ dataUrl: string; refinedDetections: DetectedA4[] }> {
  const sx = sample.width / sample.analysisWidth;
  const sy = sample.height / sample.analysisHeight;
  const needsUpscale = Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4;
  let refined = detectionsAtAnalysisRes.map((d) => ({
    ...d,
    corners: needsUpscale ? scaleQuad(d.corners, sx, sy) : d.corners,
  }));

  if (typeof OffscreenCanvas !== "undefined" && typeof FileReader !== "undefined") {
    try {
      const oc = new OffscreenCanvas(sample.width, sample.height);
      const ctx = oc.getContext("2d", { willReadFrequently: needsUpscale && refined.length > 0 });
      if (ctx) {
        if (sample.bitmap) {
          ctx.drawImage(sample.bitmap, 0, 0, sample.width, sample.height);
        } else if (sample.fullRgba) {
          ctx.putImageData(toImageData(sample.fullRgba, sample.width, sample.height), 0, 0);
        } else {
          ctx.putImageData(toImageData(sample.analysisRgba, sample.analysisWidth, sample.analysisHeight), 0, 0);
        }
        // Refine sub-pixel edges on full-resolution pixels (~0.4 ms/quad) when analysis ran downscaled
        if (needsUpscale && refined.length > 0) {
          const fullImgData = ctx.getImageData(0, 0, sample.width, sample.height);
          const fullRaw: RawImage = { data: fullImgData.data, width: sample.width, height: sample.height };
          refined = refined.map((d) => ({ ...d, corners: refineQuadSubpixel(fullRaw, d.corners) }));
        }
        const blob = await oc.convertToBlob({ type: "image/jpeg", quality: 0.9 });
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("JPEG blob encode failed"));
          reader.readAsDataURL(blob);
        });
        return { dataUrl, refinedDetections: refined };
      }
    } catch {
      // fall through to HTMLCanvasElement
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = sample.width;
  canvas.height = sample.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: needsUpscale && refined.length > 0 });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  if (sample.bitmap) {
    ctx.drawImage(sample.bitmap, 0, 0, sample.width, sample.height);
  } else if (sample.fullRgba) {
    ctx.putImageData(toImageData(sample.fullRgba, sample.width, sample.height), 0, 0);
  } else {
    ctx.putImageData(toImageData(sample.analysisRgba, sample.analysisWidth, sample.analysisHeight), 0, 0);
  }
  if (needsUpscale && refined.length > 0) {
    const fullImgData = ctx.getImageData(0, 0, sample.width, sample.height);
    const fullRaw: RawImage = { data: fullImgData.data, width: sample.width, height: sample.height };
    refined = refined.map((d) => ({ ...d, corners: refineQuadSubpixel(fullRaw, d.corners) }));
  }
  return { dataUrl: canvas.toDataURL("image/jpeg", 0.9), refinedDetections: refined };
}

/** Draw any video or image source to a bounded canvas and run sharpness + A4 detection. */
export function analyzeCanvasSource(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
  meta: { label: string; timestampSec: number; maxEdgePx?: number; defaultSurface?: A4Surface },
): CapturedFrame {
  const maxEdge = meta.maxEdgePx ?? 1280;
  const scale = Math.min(1, maxEdge / Math.max(srcWidth, srcHeight, 1));
  const width = Math.max(16, Math.round(srcWidth * scale));
  const height = Math.max(16, Math.round(srcHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  ctx.drawImage(source, 0, 0, width, height);

  const imageData = ctx.getImageData(0, 0, width, height);
  const raw: RawImage = { data: imageData.data, width, height };
  const sharpness = computeSharpness(raw);
  const detections = detectA4Sheets(raw, { maxSheets: 4 });
  const dataUrl = canvas.toDataURL("image/jpeg", 0.9);

  return {
    id: nextVisionId("kf"),
    label: meta.label,
    timestampSec: meta.timestampSec,
    width,
    height,
    dataUrl,
    sharpness,
    a4Sheets: detectionsToMarks(detections, meta.defaultSurface ?? "floor"),
  };
}

/** Decode a dataUrl into raw RGBA ImageData (used for re-detection, snapping, and auto wall bounds). */
export async function dataUrlToRawImage(dataUrl: string): Promise<RawImage> {
  const img = await loadImageElement(dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { data: imageData.data, width: canvas.width, height: canvas.height };
}

/** Re-run automatic A4 detection on an already-captured frame's data URL using the selected analysis engine. */
export async function redetectA4OnDataUrl(
  dataUrl: string,
  defaultSurface: A4Surface = "floor",
  engines?: EngineSelection,
): Promise<A4SheetMark[]> {
  const raw = await dataUrlToRawImage(dataUrl);
  const analysisEngine = await resolveAnalysisEngine(engines?.analysis ?? "auto");
  const result = await analysisEngine.analyzeOne(raw, 4);
  return detectionsToMarks(result.detections, defaultSurface);
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image."));
    img.src = src;
  });
}

/** Load an uploaded room photo as a calibrated-ready keyframe with auto A4 detection. */
export async function loadImageFileAsKeyframe(
  file: File,
  index = 1,
  defaultSurface: A4Surface = "floor",
  engines?: EngineSelection,
): Promise<CapturedFrame> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    const maxEdge = 1280;
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH, 1));
    const width = Math.max(16, Math.round(srcW * scale));
    const height = Math.max(16, Math.round(srcH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    ctx.drawImage(img, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);

    const analysisEngine = await resolveAnalysisEngine(engines?.analysis ?? "auto");
    const result = await analysisEngine.analyzeOne({ data: imageData.data, width, height }, 4);

    return {
      id: nextVisionId("kf"),
      label: file.name.replace(/\.[^.]+$/, "") || `Photo ${index}`,
      timestampSec: 0,
      width,
      height,
      dataUrl: canvas.toDataURL("image/jpeg", 0.9),
      sharpness: result.sharpness,
      a4Sheets: detectionsToMarks(result.detections, defaultSurface),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Streaming pipelined keyframe extraction:
 *   1. Decodes frames via WebCodecs (WebM/MP4/MOV) or HTMLVideoElement fallback.
 *   2. Dispatches each decoded frame IMMEDIATELY to the selected analysis engine
 *      (WebGPU / Worker Pool / Main Thread) so decode and multi-core analysis overlap.
 *   3. Runs temporal KLT A4 quad propagation from neighboring frames if a frame lost
 *      an A4 detection due to glare or motion shadow.
 *   4. Encodes JPEG thumbnails in parallel only for the final selected keyframes.
 */
export async function extractKeyframesFromVideo(
  blobOrUrl: Blob | string,
  options: ExtractVideoOptions = {},
): Promise<ExtractVideoResult> {
  const tStart = performance.now();
  const sampleCount = Math.max(2, Math.min(24, options.sampleCount ?? 12));
  const maxKeyframes = Math.max(1, Math.min(12, options.maxKeyframes ?? 6));
  const maxEdgePx = options.maxEdgePx ?? 1280;

  const blob =
    typeof blobOrUrl === "string"
      ? await (await fetch(blobOrUrl)).blob()
      : blobOrUrl;

  const analysisEngine = await resolveAnalysisEngine(options.engines?.analysis ?? "auto");
  const streamedAnalysis: Promise<FrameAnalysisResult>[] = [];
  let analysisStartMs = 0;

  // Overlap decode + worker analysis when using an async off-main-thread engine.
  // For pure worker-pool, use zero-copy round-trip ArrayBuffer transfer (0 MB cloned!).
  const useStreaming = analysisEngine.id !== "main-thread";
  const zeroCopyTransfer = analysisEngine.id === "worker-pool";

  const decoded = await decodeVideoWithEngine(
    blob,
    {
      sampleCount,
      maxEdgePx,
      onProgress: options.onProgress,
      ...(useStreaming
        ? {
            onSample: (sample) => {
              if (analysisStartMs === 0) analysisStartMs = performance.now();
              const aliased = sample.fullRgba === sample.analysisRgba;
              streamedAnalysis.push(
                analysisEngine
                  .analyzeOne(
                    { data: sample.analysisRgba, width: sample.analysisWidth, height: sample.analysisHeight },
                    4,
                    zeroCopyTransfer,
                  )
                  .then((res) => {
                    if (res.returnedBuffer) {
                      const restored = new Uint8ClampedArray(res.returnedBuffer);
                      sample.analysisRgba = restored;
                      if (aliased) sample.fullRgba = restored;
                    }
                    return res;
                  }),
              );
            },
          }
        : {}),
    },
    options.engines?.decode ?? "auto",
  );

  options.onProgress?.(
    0.75,
    `Analyzing ${decoded.samples.length} frames via ${analysisEngine.id} (${analysisEngine.workerCount} thread${analysisEngine.workerCount === 1 ? "" : "s"})…`,
  );

  let analysisResults: FrameAnalysisResult[];
  let analysisMs: number;
  if (useStreaming && streamedAnalysis.length === decoded.samples.length) {
    analysisResults = await Promise.all(streamedAnalysis);
    analysisMs = performance.now() - (analysisStartMs || tStart);
  } else {
    const tA0 = performance.now();
    analysisResults = await analysisEngine.analyzeBatch(
      decoded.samples.map((s) => ({ data: s.analysisRgba, width: s.analysisWidth, height: s.analysisHeight })),
      4,
    );
    analysisMs = performance.now() - tA0;
  }

  // Sort samples & analysis results chronologically
  const items = decoded.samples
    .map((sample, idx) => ({ sample, res: analysisResults[idx], tracked: false }))
    .sort((a, b) => a.sample.timestampSec - b.sample.timestampSec);

  // Temporal KLT propagation at compact analysis resolution (~4× faster): if any frame missed A4 detection,
  // track from an immediate neighbor using pyramidal Lucas-Kanade with forward-backward verification.
  let propagatedA4Frames = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].res.detections.length > 0) continue;
    const neighbor =
      (i > 0 && items[i - 1].res.detections.length > 0 ? items[i - 1] : null) ??
      (i + 1 < items.length && items[i + 1].res.detections.length > 0 ? items[i + 1] : null);
    if (!neighbor) continue;
    const srcDet = neighbor.res.detections[0];
    const tracked = trackQuadKLT(
      { data: neighbor.sample.analysisRgba, width: neighbor.sample.analysisWidth, height: neighbor.sample.analysisHeight },
      { data: items[i].sample.analysisRgba, width: items[i].sample.analysisWidth, height: items[i].sample.analysisHeight },
      srcDet.corners,
      srcDet.orientation,
    );
    if (tracked) {
      items[i].res = {
        ...items[i].res,
        detections: [
          {
            corners: tracked.corners,
            orientation: tracked.orientation,
            confidence: Math.max(0.45, (srcDet.confidence ?? 0.7) * 0.9),
            aspectError: srcDet.aspectError,
            areaFraction: srcDet.areaFraction,
          },
        ],
      };
      items[i].tracked = true;
      propagatedA4Frames++;
    }
  }

  options.onProgress?.(0.92, "Selecting sharpest frames with A4 sheets…");

  const maxSharp = Math.max(1, ...items.map((x) => x.res.sharpness));
  const scored = items.map((item, idx) => {
    const hasA4 = item.res.detections.length > 0 ? 1 : 0;
    const bestA4Conf = item.res.detections.reduce((m, d) => Math.max(m, d.confidence ?? 0.5), 0);
    const sharpNorm = item.res.sharpness / maxSharp;
    return { ...item, idx, score: hasA4 * 2.0 + bestA4Conf * 1.2 + sharpNorm };
  });

  let picked: typeof scored;
  if (scored.length <= maxKeyframes) {
    picked = scored;
  } else {
    picked = [];
    for (let b = 0; b < maxKeyframes; b++) {
      const start = Math.floor((b * scored.length) / maxKeyframes);
      const end = Math.max(start + 1, Math.floor(((b + 1) * scored.length) / maxKeyframes));
      const slice = scored.slice(start, end).sort((a, b2) => b2.score - a.score);
      if (slice[0]) picked.push(slice[0]);
    }
  }
  picked.sort((a, b) => a.sample.timestampSec - b.sample.timestampSec);

  // Release GPU ImageBitmaps for discarded candidate frames immediately
  const keptSamples = new Set(picked.map((p) => p.sample));
  for (const s of decoded.samples) {
    if (!keptSamples.has(s)) s.bitmap?.close();
  }

  let finalized: { dataUrl: string; refinedDetections: DetectedA4[] }[];
  try {
    finalized = await Promise.all(
      picked.map((p) => finalizeKeptSample(p.sample, p.res.detections)),
    );
  } finally {
    for (const p of picked) p.sample.bitmap?.close();
  }

  const keyframes: CapturedFrame[] = picked.map((p, idx) => ({
    id: nextVisionId("kf"),
    label: `Frame ${p.sample.timestampSec.toFixed(1)}s`,
    timestampSec: p.sample.timestampSec,
    width: p.sample.width,
    height: p.sample.height,
    dataUrl: finalized[idx].dataUrl,
    sharpness: p.res.sharpness,
    a4Sheets: detectionsToMarks(finalized[idx].refinedDetections, "floor").map((m) =>
      p.tracked ? { ...m, trackedFromNeighbor: true } : m,
    ),
  }));

  const telemetry: PipelineTelemetry = {
    decodeEngineUsed: decoded.engineUsed,
    analysisEngineUsed: analysisEngine.id,
    containerFormat: decoded.containerFormat,
    workerCount: analysisEngine.workerCount,
    sampledFrames: decoded.samples.length,
    propagatedA4Frames,
    decodeMs: Math.round(decoded.decodeMs),
    analysisMs: Math.round(analysisMs),
    totalMs: Math.round(performance.now() - tStart),
  };

  options.onProgress?.(1, "Done.");
  return { keyframes, durationSec: decoded.durationSec, telemetry };
}

/** Pick the best supported MediaRecorder MIME type in the current browser. */
export function preferredRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = [
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4",
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}
