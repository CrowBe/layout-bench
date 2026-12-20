/**
 * Off-main-thread Web Worker for frame sharpness scoring and A4 paper detection.
 *
 * Receives zero-copy transferred RGBA ArrayBuffers and returns sharpness + detected A4 quads,
 * keeping the UI thread responsive and allowing multi-core parallel keyframe analysis.
 */

import { computeSharpness, detectA4Sheets, type DetectedA4 } from "./a4Detect";

export interface AnalysisWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  maxSheets: number;
  /** When true, transfer the ArrayBuffer back to the caller (zero-copy round-trip). */
  returnBuffer?: boolean;
}

export interface AnalysisWorkerResponse {
  id: number;
  sharpness: number;
  detections: DetectedA4[];
  elapsedMs: number;
  returnedBuffer?: ArrayBuffer;
  error?: string;
}

const workerScope = self as unknown as {
  postMessage(message: AnalysisWorkerResponse, transfer?: Transferable[]): void;
};

self.onmessage = (event: MessageEvent<AnalysisWorkerRequest>) => {
  const { id, buffer, width, height, maxSheets, returnBuffer } = event.data;
  const t0 = performance.now();
  try {
    const raw = { data: new Uint8ClampedArray(buffer), width, height };
    const sharpness = computeSharpness(raw);
    const detections = detectA4Sheets(raw, { maxSheets });
    const res: AnalysisWorkerResponse = {
      id,
      sharpness,
      detections,
      elapsedMs: performance.now() - t0,
      ...(returnBuffer ? { returnedBuffer: buffer } : {}),
    };
    if (returnBuffer) {
      workerScope.postMessage(res, [buffer]);
    } else {
      workerScope.postMessage(res);
    }
  } catch (err) {
    const res: AnalysisWorkerResponse = {
      id,
      sharpness: 0,
      detections: [],
      elapsedMs: performance.now() - t0,
      ...(returnBuffer ? { returnedBuffer: buffer } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
    if (returnBuffer) {
      workerScope.postMessage(res, [buffer]);
    } else {
      workerScope.postMessage(res);
    }
  }
};
