/**
 * Swappable Vision Engine architecture for decoding video frames and analyzing them
 * (sharpness + A4 detection).
 *
 * Supported decode engines:
 *   - `webcodecs`: zero-dependency WebM (VP8/VP9/AV1) & MP4/MOV (H.264/H.265/VP9/AV1 with
 *     tkhd rotation) demuxers feeding native `VideoDecoder` + `OffscreenCanvas`, with
 *     streaming per-frame callbacks so decode and multi-worker analysis overlap in parallel.
 *   - `html-video`: `<video>` seek fallback for uncommon containers/codecs.
 *
 * Supported analysis engines:
 *   - `webgpu`: WGSL compute shader sharpness + multi-worker quad refinement (when GPU available).
 *   - `worker-pool`: multi-threaded Web Worker pool with zero-copy ArrayBuffer transfers.
 *   - `main-thread`: synchronous TypeScript baseline (Node/Vitest & restricted contexts).
 */

import { computeSharpness, detectA4Sheets, type DetectedA4, type RawImage } from "./a4Detect";
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from "./analysisWorker";
import { demuxMP4 } from "./mp4Demux";
import { demuxWebM } from "./webmDemux";
import { computeSharpnessWebGPU, getWebGPUDevice } from "./webgpuEngine";

export type DecodeEnginePreference = "auto" | "webcodecs" | "html-video";
export type AnalysisEnginePreference = "auto" | "webgpu" | "worker-pool" | "main-thread";

export type ResolvedDecodeEngineId = "webcodecs" | "html-video";
export type ResolvedAnalysisEngineId = "webgpu" | "worker-pool" | "main-thread";

export interface EngineSelection {
  decode?: DecodeEnginePreference;
  analysis?: AnalysisEnginePreference;
}

export interface PipelineTelemetry {
  decodeEngineUsed: ResolvedDecodeEngineId;
  analysisEngineUsed: ResolvedAnalysisEngineId;
  containerFormat: "webm" | "mp4" | "other";
  workerCount: number;
  sampledFrames: number;
  propagatedA4Frames: number;
  decodeMs: number;
  analysisMs: number;
  totalMs: number;
}

export interface FrameAnalysisResult {
  sharpness: number;
  detections: DetectedA4[];
  elapsedMs: number;
  /** Returned ArrayBuffer when `transferOwnership` was enabled on WorkerPoolAnalysisEngine. */
  returnedBuffer?: ArrayBuffer;
}

export interface FrameAnalysisEngine {
  readonly id: ResolvedAnalysisEngineId;
  readonly workerCount: number;
  /**
   * Analyze a single RGBA frame. When `transferOwnership` is true, the caller yields ownership
   * of `frame.data.buffer` for zero-copy Worker transfer (no extra ArrayBuffer clone).
   */
  analyzeOne(frame: RawImage, maxSheets?: number, transferOwnership?: boolean): Promise<FrameAnalysisResult>;
  analyzeBatch(frames: readonly RawImage[], maxSheets?: number): Promise<FrameAnalysisResult[]>;
  prewarm?(): void;
  dispose?(): void;
}

export interface DecodedSample {
  timestampSec: number;
  /** Full output dimensions for the kept keyframe. */
  width: number;
  height: number;
  /** Coarse analysis dimensions (<= 640 px max edge) for 4× faster Worker analysis. */
  analysisWidth: number;
  analysisHeight: number;
  /** Coarse RGBA bytes used for sharpness + A4 detection. */
  analysisRgba: Uint8ClampedArray;
  /** Optional GPU-resident full-res ImageBitmap (drawn & closed only for kept keyframes!). */
  bitmap?: ImageBitmap;
  /** Full-res RGBA fallback when ImageBitmap is unavailable. */
  fullRgba?: Uint8ClampedArray;
}

export interface VideoDecodeResult {
  samples: DecodedSample[];
  durationSec: number;
  decodeMs: number;
  engineUsed: ResolvedDecodeEngineId;
  containerFormat: "webm" | "mp4" | "other";
}

export interface VideoDecodeOptions {
  sampleCount: number;
  maxEdgePx: number;
  onProgress?: (fraction: number, status: string) => void;
  /** Optional streaming hook invoked as soon as each selected frame is decoded. */
  onSample?: (sample: DecodedSample, index: number) => void;
}

export interface VideoDecodeEngine {
  readonly id: ResolvedDecodeEngineId;
  isSupported(): boolean;
  decode(blob: Blob, options: VideoDecodeOptions): Promise<VideoDecodeResult | null>;
}

// ---------------------------------------------------------------------------
// Analysis Engine 1: Synchronous Main-Thread Pure TypeScript (universal baseline)
// ---------------------------------------------------------------------------

export const mainThreadAnalysisEngine: FrameAnalysisEngine = {
  id: "main-thread",
  workerCount: 1,
  async analyzeOne(img: RawImage, maxSheets = 4): Promise<FrameAnalysisResult> {
    const t0 = performance.now();
    const sharpness = computeSharpness(img);
    const detections = detectA4Sheets(img, { maxSheets });
    return { sharpness, detections, elapsedMs: performance.now() - t0 };
  },
  async analyzeBatch(frames: readonly RawImage[], maxSheets = 4): Promise<FrameAnalysisResult[]> {
    return Promise.all(frames.map((img) => this.analyzeOne(img, maxSheets)));
  },
};

// ---------------------------------------------------------------------------
// Analysis Engine 2: Multi-Worker Pool with zero-copy ArrayBuffer transfers
// ---------------------------------------------------------------------------

class WorkerPoolAnalysisEngine implements FrameAnalysisEngine {
  readonly id: ResolvedAnalysisEngineId = "worker-pool";
  readonly workerCount: number;
  private workers: Worker[] = [];
  private nextJobId = 1;
  private pending = new Map<
    number,
    { resolve: (r: FrameAnalysisResult) => void; reject: (e: Error) => void }
  >();
  private rr = 0;

  constructor(poolSize?: number) {
    const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
    this.workerCount = Math.max(1, Math.min(4, poolSize ?? hw));
  }

  private ensureWorkers(): boolean {
    if (this.workers.length > 0) return true;
    if (typeof Worker === "undefined") return false;
    try {
      for (let i = 0; i < this.workerCount; i++) {
        const w = new Worker(new URL("./analysisWorker.ts", import.meta.url), { type: "module" });
        w.onmessage = (ev: MessageEvent<AnalysisWorkerResponse>) => {
          const msg = ev.data;
          const job = this.pending.get(msg.id);
          if (!job) return;
          this.pending.delete(msg.id);
          if (msg.error) job.reject(new Error(msg.error));
          else {
            job.resolve({
              sharpness: msg.sharpness,
              detections: msg.detections,
              elapsedMs: msg.elapsedMs,
              ...(msg.returnedBuffer ? { returnedBuffer: msg.returnedBuffer } : {}),
            });
          }
        };
        w.onerror = (err) => {
          for (const [id, job] of this.pending) {
            this.pending.delete(id);
            job.reject(new Error(err.message || "Analysis worker failed."));
          }
        };
        this.workers.push(w);
      }
      return true;
    } catch {
      this.dispose();
      return false;
    }
  }

  prewarm(): void {
    this.ensureWorkers();
  }

  async analyzeOne(img: RawImage, maxSheets = 4, transferOwnership = false): Promise<FrameAnalysisResult> {
    if (!this.ensureWorkers()) {
      return mainThreadAnalysisEngine.analyzeOne(img, maxSheets);
    }
    return new Promise<FrameAnalysisResult>((resolve, reject) => {
      const id = this.nextJobId++;
      this.pending.set(id, { resolve, reject });
      const canTransfer =
        transferOwnership &&
        img.data.byteOffset === 0 &&
        img.data.byteLength === img.data.buffer.byteLength &&
        img.data.buffer instanceof ArrayBuffer;
      const buf: ArrayBuffer = canTransfer
        ? (img.data.buffer as ArrayBuffer)
        : new Uint8ClampedArray(img.data).buffer;
      const req: AnalysisWorkerRequest = {
        id,
        buffer: buf,
        width: img.width,
        height: img.height,
        maxSheets,
        returnBuffer: canTransfer,
      };
      const worker = this.workers[this.rr++ % this.workers.length];
      worker.postMessage(req, [buf]);
    });
  }

  async analyzeBatch(frames: readonly RawImage[], maxSheets = 4): Promise<FrameAnalysisResult[]> {
    if (frames.length === 0) return [];
    if (!this.ensureWorkers()) {
      return mainThreadAnalysisEngine.analyzeBatch(frames, maxSheets);
    }
    return Promise.all(frames.map((img) => this.analyzeOne(img, maxSheets)));
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.pending.clear();
  }
}

let sharedWorkerPool: WorkerPoolAnalysisEngine | null = null;

function getOrCreateWorkerPool(): WorkerPoolAnalysisEngine {
  if (!sharedWorkerPool) sharedWorkerPool = new WorkerPoolAnalysisEngine();
  return sharedWorkerPool;
}

// ---------------------------------------------------------------------------
// Analysis Engine 3: Hybrid WebGPU Compute Shader + Worker Pool
// ---------------------------------------------------------------------------

class WebGPUHybridAnalysisEngine implements FrameAnalysisEngine {
  readonly id: ResolvedAnalysisEngineId = "webgpu";
  get workerCount(): number {
    return getOrCreateWorkerPool().workerCount;
  }

  prewarm(): void {
    getOrCreateWorkerPool().prewarm();
    void getWebGPUDevice();
  }

  async analyzeOne(img: RawImage, maxSheets = 4): Promise<FrameAnalysisResult> {
    const t0 = performance.now();
    const [gpuSharp, workerRes] = await Promise.all([
      computeSharpnessWebGPU(img),
      getOrCreateWorkerPool().analyzeOne(img, maxSheets),
    ]);
    return {
      sharpness: gpuSharp ?? workerRes.sharpness,
      detections: workerRes.detections,
      elapsedMs: performance.now() - t0,
    };
  }

  async analyzeBatch(frames: readonly RawImage[], maxSheets = 4): Promise<FrameAnalysisResult[]> {
    return Promise.all(frames.map((f) => this.analyzeOne(f, maxSheets)));
  }
}

const sharedWebGPUEngine = new WebGPUHybridAnalysisEngine();

/** Pre-warm worker threads (and optional WebGPU adapter) when the studio opens. */
export function prewarmAnalysisEngine(preference: AnalysisEnginePreference = "auto"): void {
  if (preference === "main-thread") return;
  if (typeof Worker !== "undefined" && typeof window !== "undefined") {
    getOrCreateWorkerPool().prewarm();
  }
  if (preference === "webgpu") {
    void getWebGPUDevice();
  }
}

export async function resolveAnalysisEngine(
  preference: AnalysisEnginePreference = "auto",
): Promise<FrameAnalysisEngine> {
  if (preference === "main-thread") return mainThreadAnalysisEngine;
  const workerSupported = typeof Worker !== "undefined" && typeof window !== "undefined";
  if (!workerSupported) return mainThreadAnalysisEngine;
  if (preference === "webgpu") {
    const dev = await getWebGPUDevice();
    if (dev) return sharedWebGPUEngine;
  }
  return getOrCreateWorkerPool();
}

export function getAnalysisEngine(preference: AnalysisEnginePreference = "auto"): FrameAnalysisEngine {
  if (preference === "main-thread") return mainThreadAnalysisEngine;
  const workerSupported = typeof Worker !== "undefined" && typeof window !== "undefined";
  if (!workerSupported) return mainThreadAnalysisEngine;
  return getOrCreateWorkerPool();
}

// ---------------------------------------------------------------------------
// Decode Engine 1: WebCodecs VideoDecoder (WebM + MP4/MOV + rotation + streaming)
// ---------------------------------------------------------------------------

function create2DSurface(width: number, height: number): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  return { canvas, ctx };
}

interface UnifiedDemux {
  format: "webm" | "mp4";
  codecCandidates: string[];
  description?: Uint8Array;
  width: number;
  height: number;
  rotationDeg: 0 | 90 | 180 | 270;
  durationSec: number;
  chunks: { timestampUs: number; keyframe: boolean; data: Uint8Array }[];
}

function demuxForWebCodecs(arrayBuffer: ArrayBuffer): UnifiedDemux | null {
  const webm = demuxWebM(arrayBuffer);
  if (webm) {
    return {
      format: "webm",
      codecCandidates: webm.webcodecsCandidates,
      description: webm.codecPrivate,
      width: webm.width,
      height: webm.height,
      rotationDeg: 0,
      durationSec: webm.durationSec,
      chunks: webm.chunks,
    };
  }
  const mp4 = demuxMP4(arrayBuffer);
  if (mp4) {
    return {
      format: "mp4",
      codecCandidates: [mp4.codec],
      description: mp4.description,
      width: mp4.width,
      height: mp4.height,
      rotationDeg: mp4.rotationDeg,
      durationSec: mp4.durationSec,
      chunks: mp4.chunks,
    };
  }
  return null;
}

function drawFrameRotated(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  frame: VideoFrame,
  outW: number,
  outH: number,
  rotationDeg: 0 | 90 | 180 | 270,
): void {
  if (rotationDeg === 0) {
    ctx.drawImage(frame, 0, 0, outW, outH);
    return;
  }
  ctx.save();
  if (rotationDeg === 90) {
    ctx.translate(outW, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(frame, 0, 0, outH, outW);
  } else if (rotationDeg === 180) {
    ctx.translate(outW, outH);
    ctx.rotate(Math.PI);
    ctx.drawImage(frame, 0, 0, outW, outH);
  } else {
    ctx.translate(0, outH);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(frame, 0, 0, outH, outW);
  }
  ctx.restore();
}

export const webcodecsDecodeEngine: VideoDecodeEngine = {
  id: "webcodecs",
  isSupported(): boolean {
    return (
      typeof VideoDecoder !== "undefined" &&
      typeof EncodedVideoChunk !== "undefined" &&
      typeof VideoDecoder.isConfigSupported === "function"
    );
  },

  async decode(blob: Blob, options: VideoDecodeOptions): Promise<VideoDecodeResult | null> {
    if (!this.isSupported()) return null;
    const t0 = performance.now();
    const arrayBuffer = await blob.arrayBuffer();
    const demux = demuxForWebCodecs(arrayBuffer);
    if (!demux || demux.chunks.length === 0) return null;

    let chosenConfig: VideoDecoderConfig | null = null;
    for (const codec of demux.codecCandidates) {
      const cfg: VideoDecoderConfig = {
        codec,
        ...(demux.width > 0 ? { codedWidth: demux.width } : {}),
        ...(demux.height > 0 ? { codedHeight: demux.height } : {}),
        ...(demux.description && demux.description.byteLength > 0
          ? { description: demux.description }
          : {}),
      };
      try {
        const support = await VideoDecoder.isConfigSupported(cfg);
        if (support.supported) {
          chosenConfig = cfg;
          break;
        }
      } catch {
        // try next candidate
      }
    }
    if (!chosenConfig) return null;

    const totalChunks = demux.chunks.length;
    const wantedIndices = new Set<number>();
    if (totalChunks <= options.sampleCount) {
      for (let i = 0; i < totalChunks; i++) wantedIndices.add(i);
    } else {
      for (let s = 0; s < options.sampleCount; s++) {
        const idx = Math.min(
          totalChunks - 1,
          Math.floor(((s + 0.5) * totalChunks) / options.sampleCount),
        );
        wantedIndices.add(idx);
      }
    }

    const samples: DecodedSample[] = [];
    let surface: ReturnType<typeof create2DSurface> | null = null;
    let outW = 0;
    let outH = 0;
    let outputIdx = 0;
    let decodeError: Error | null = null;
    const swapped = demux.rotationDeg === 90 || demux.rotationDeg === 270;

    options.onProgress?.(0.1, `WebCodecs decoding ${totalChunks} ${demux.format.toUpperCase()} frames (${chosenConfig.codec})…`);

    const decoder = new VideoDecoder({
      output: (frame) => {
        const myIdx = outputIdx++;
        try {
          if (!wantedIndices.has(myIdx)) return;
          const rawW = frame.displayWidth || frame.codedWidth || demux.width || 640;
          const rawH = frame.displayHeight || frame.codedHeight || demux.height || 480;
          const rotW = swapped ? rawH : rawW;
          const rotH = swapped ? rawW : rawH;
          if (!surface) {
            const fullScale = Math.min(1, options.maxEdgePx / Math.max(rotW, rotH, 1));
            outW = Math.max(16, Math.round(rotW * fullScale));
            outH = Math.max(16, Math.round(rotH * fullScale));
            surface = create2DSurface(outW, outH);
          }
          drawFrameRotated(surface.ctx, frame, outW, outH, demux.rotationDeg);
          const imgData = surface.ctx.getImageData(0, 0, outW, outH);
          const sample: DecodedSample = {
            timestampSec: Number((Math.max(0, frame.timestamp) / 1e6).toFixed(2)),
            width: outW,
            height: outH,
            analysisWidth: outW,
            analysisHeight: outH,
            analysisRgba: imgData.data,
            fullRgba: imgData.data,
          };
          const sampleIdx = samples.length;
          samples.push(sample);
          options.onSample?.(sample, sampleIdx);
        } finally {
          frame.close();
        }
      },
      error: (err) => {
        decodeError = err instanceof Error ? err : new Error(String(err));
      },
    });

    try {
      decoder.configure(chosenConfig);
      for (const ch of demux.chunks) {
        decoder.decode(
          new EncodedVideoChunk({
            type: ch.keyframe ? "key" : "delta",
            timestamp: ch.timestampUs,
            data: ch.data,
          }),
        );
      }
      await decoder.flush();
      if (decodeError) throw decodeError;
    } catch {
      return null;
    } finally {
      if (decoder.state !== "closed") decoder.close();
    }

    if (samples.length === 0) return null;
    return {
      samples,
      durationSec: demux.durationSec,
      decodeMs: performance.now() - t0,
      engineUsed: "webcodecs",
      containerFormat: demux.format,
    };
  },
};

// ---------------------------------------------------------------------------
// Decode Engine 2: HTMLVideoElement seek fallback
// ---------------------------------------------------------------------------

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const clamped = Math.max(0, Math.min(timeSec, Math.max(0, (video.duration || 0) - 0.02)));
    if (Math.abs(video.currentTime - clamped) < 0.01 && video.readyState >= 2) {
      resolve();
      return;
    }
    const onSeeked = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error("Failed to seek video frame.")); };
    const timer = window.setTimeout(() => { cleanup(); resolve(); }, 3500);
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    video.currentTime = clamped;
  });
}

export const htmlVideoDecodeEngine: VideoDecodeEngine = {
  id: "html-video",
  isSupported(): boolean {
    return typeof document !== "undefined";
  },

  async decode(blob: Blob, options: VideoDecodeOptions): Promise<VideoDecodeResult | null> {
    if (!this.isSupported()) return null;
    const t0 = performance.now();
    const objectUrl = URL.createObjectURL(blob);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = objectUrl;

    try {
      await new Promise<void>((resolve, reject) => {
        const onLoaded = () => { cleanup(); resolve(); };
        const onError = () => {
          cleanup();
          reject(new Error("Could not load video metadata. Check that the browser supports this video codec."));
        };
        const cleanup = () => {
          video.removeEventListener("loadeddata", onLoaded);
          video.removeEventListener("error", onError);
        };
        video.addEventListener("loadeddata", onLoaded, { once: true });
        video.addEventListener("error", onError, { once: true });
        video.load();
      });

      let duration = video.duration;
      if (!Number.isFinite(duration) || duration <= 0) {
        await seekVideo(video, 1e6);
        duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
        await seekVideo(video, 0);
      }

      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;
      const scale = Math.min(1, options.maxEdgePx / Math.max(vw, vh, 1));
      const outW = Math.max(16, Math.round(vw * scale));
      const outH = Math.max(16, Math.round(vh * scale));
      const { ctx: fullCtx } = create2DSurface(outW, outH);

      const steps = duration < 0.8 ? 1 : options.sampleCount;
      const samples: DecodedSample[] = [];
      for (let i = 0; i < steps; i++) {
        const t = steps === 1 ? 0 : (duration * (i + 0.5)) / steps;
        options.onProgress?.((i / steps) * 0.7, `Seeking frame ${i + 1} of ${steps} (${t.toFixed(1)} s)…`);
        await seekVideo(video, t);
        fullCtx.drawImage(video, 0, 0, outW, outH);
        const fullData = fullCtx.getImageData(0, 0, outW, outH).data;
        const sample: DecodedSample = {
          timestampSec: Number(t.toFixed(2)),
          width: outW,
          height: outH,
          analysisWidth: outW,
          analysisHeight: outH,
          analysisRgba: fullData,
          fullRgba: fullData,
        };
        const sampleIdx = samples.length;
        samples.push(sample);
        options.onSample?.(sample, sampleIdx);
      }

      return {
        samples,
        durationSec: duration,
        decodeMs: performance.now() - t0,
        engineUsed: "html-video",
        containerFormat: "other",
      };
    } finally {
      video.src = "";
      URL.revokeObjectURL(objectUrl);
    }
  },
};

export async function decodeVideoWithEngine(
  blob: Blob,
  options: VideoDecodeOptions,
  preference: DecodeEnginePreference = "auto",
): Promise<VideoDecodeResult> {
  if (preference === "webcodecs" || preference === "auto") {
    if (webcodecsDecodeEngine.isSupported()) {
      const res = await webcodecsDecodeEngine.decode(blob, options);
      if (res) return res;
    }
    if (preference === "webcodecs") {
      throw new Error("WebCodecs decode engine could not decode this video (unsupported container or codec).");
    }
  }
  const fallback = await htmlVideoDecodeEngine.decode(blob, options);
  if (!fallback) throw new Error("Could not decode video frames in this browser.");
  return fallback;
}
