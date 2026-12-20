/**
 * Video Scan Studio — 100% offline in-browser room video capture and A4-calibrated
 * metric 3D reconstruction pipeline into Layout Bench.
 *
 * Pipeline stages:
 *   1. Capture / Import: live browser camera video (MediaRecorder), drag-and-drop or
 *      uploaded video, or room photos -> automatic sharpness scoring & A4 sheet detection.
 *   2. Calibrate A4: inspect & refine 1+ A4 sheet quads (210 × 297 mm) with a zoomed
 *      4× sub-pixel loupe, Floor vs Wall surface mode, Portrait vs Landscape orientation,
 *      and live reprojection / FOV / dual-A4 scale cross-check.
 *   3. Extract Geometry: trace floor corners (with shared-corner multi-frame Procrustes
 *      stitching), vertical ceiling heights via camera pose ray-intersection, doors &
 *      windows, fixtures, or wall-plane elevations & sequence stitching.
 *   4. Review & Construct: 2D metric SVG preview, architectural dimension table,
 *      diagnostics & uncertainty disclosure, optional Manhattan 90° snap, and atomic
 *      commit via `store.ts` actions into 2D/3D.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { CATALOG } from "../model/catalog";
import { formatMm, segLen, type Pt } from "../model/geometry";
import { useAppStore } from "../model/store";
import type { OpeningKind } from "../model/types";
import {
  applyHomography,
  measureVerticalHeight,
  type A4Orientation,
  type Quad,
} from "../vision/homography";
import {
  calibratePrimaryFloorSheet,
  calibratePrimaryWallSheet,
  calibrateSheet,
  commitReconstructionToStore,
  defaultA4Quad,
  reconstructRoom,
  type FloorCornerMark,
  type FloorFixtureMark,
  type FloorOpeningMark,
  type HeightMark,
  type KeyframeAnnotations,
  type ReconstructedRoom,
  type WallOpeningMark,
  type WallPlaneTrace,
} from "../vision/reconstruct";
import {
  analyzeCanvasSource,
  dataUrlToRawImage,
  extractKeyframesFromVideo,
  loadImageFileAsKeyframe,
  nextVisionId,
  preferredRecorderMimeType,
  redetectA4OnDataUrl,
  type A4SheetMark,
  type A4Surface,
  type CapturedFrame,
} from "../vision/videoPipeline";
import {
  prewarmAnalysisEngine,
  type AnalysisEnginePreference,
  type DecodeEnginePreference,
  type PipelineTelemetry,
} from "../vision/engine";
import { autoDetectWallBounds } from "../vision/roomAutoDetect";
import { snapCornerToFeature } from "../vision/tracker";
import type { RawImage } from "../vision/a4Detect";

type Step = "capture" | "calibrate" | "extract" | "review";
type FloorTool = "corner" | "height" | "door" | "window" | "fixture";
type WallTool = "left" | "right" | "floor" | "ceiling" | "door" | "window";

type MarkUndoEntry =
  | { frameId: string; kind: "floorCorner"; id: string }
  | { frameId: string; kind: "height"; id: string }
  | { frameId: string; kind: "floorOpening"; id: string }
  | { frameId: string; kind: "fixture"; id: string }
  | { frameId: string; kind: "wallOpening"; id: string }
  | {
      frameId: string;
      kind: "wallPoint";
      field: "leftPixel" | "rightPixel" | "floorPixel" | "ceilingPixel";
      prev?: Pt;
    };

interface ScanFrame extends CapturedFrame {
  floorCorners: FloorCornerMark[];
  heights: HeightMark[];
  openings: FloorOpeningMark[];
  fixtures: FloorFixtureMark[];
  wallTrace?: WallPlaneTrace;
}

const CORNER_LABELS = ["TL", "TR", "BR", "BL"] as const;
const SHEET_COLORS = ["#e07b39", "#3b82b6", "#4f9e57", "#9b59b6"];
const FLOOR_FINISHES = ["tile", "oak", "concrete", "carpet"] as const;

const STEP_META: readonly { id: Step; num: number; shortLabel: string; hint: string }[] = [
  {
    id: "capture",
    num: 1,
    shortLabel: "Capture",
    hint: "Record or drop a room video or photos with a flat A4 sheet (210 × 297 mm) clearly in view.",
  },
  {
    id: "calibrate",
    num: 2,
    shortLabel: "Calibrate A4",
    hint: "Verify the 4 A4 corner handles (TL, TR, BR, BL) and confirm whether the sheet is on the floor or a wall.",
  },
  {
    id: "extract",
    num: 3,
    shortLabel: "Extract geometry",
    hint: "Mark floor corners, ceiling height, openings, or fixtures directly on the calibrated image.",
  },
  {
    id: "review",
    num: 4,
    shortLabel: "Review & 3D",
    hint: "Inspect estimated wall dimensions and defaulted fields, then construct your 2D/3D plan.",
  },
];

const DECODE_LABELS: Record<DecodeEnginePreference, string> = {
  auto: "Auto (WebCodecs)",
  webcodecs: "WebCodecs",
  "html-video": "HTML Video",
};

const ANALYSIS_LABELS: Record<AnalysisEnginePreference, string> = {
  auto: "Auto (Workers)",
  webgpu: "WebGPU + Workers",
  "worker-pool": "Worker pool",
  "main-thread": "Main thread",
};

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function toScanFrame(captured: CapturedFrame): ScanFrame {
  return {
    ...captured,
    floorCorners: [],
    heights: [],
    openings: [],
    fixtures: [],
  };
}

function toAnnotations(frame: ScanFrame): KeyframeAnnotations {
  return {
    id: frame.id,
    label: frame.label,
    width: frame.width,
    height: frame.height,
    a4Sheets: frame.a4Sheets,
    floorCorners: frame.floorCorners,
    heights: frame.heights,
    openings: frame.openings,
    fixtures: frame.fixtures,
    wallTrace: frame.wallTrace,
  };
}

export function VideoScanStudio({ onClose }: { onClose: () => void }) {
  const existingWallCount = useAppStore((s) => s.model.walls.length);

  const [step, setStep] = useState<Step>("capture");
  const [frames, setFrames] = useState<ScanFrame[]>([]);
  const [activeFrameId, setActiveFrameId] = useState<string | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  // Camera & recorded/imported video state
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const reviewVideoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const [cameraOn, setCameraOn] = useState(false);
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [decodeEngine, setDecodeEngine] = useState<DecodeEnginePreference>("auto");
  const [analysisEngine, setAnalysisEngine] = useState<AnalysisEnginePreference>("auto");
  const [telemetry, setTelemetry] = useState<PipelineTelemetry | null>(null);
  const [snapToFeatures, setSnapToFeatures] = useState(false);
  const activeRawRef = useRef<{ frameId: string; raw: RawImage } | null>(null);

  // Calibration & extraction tool state
  const [selectedSheetId, setSelectedSheetId] = useState<string | null>(null);
  const [floorTool, setFloorTool] = useState<FloorTool>("corner");
  const [wallTool, setWallTool] = useState<WallTool>("left");
  const [nextCornerLabel, setNextCornerLabel] = useState<string>("C1");
  const [heightCornerLabel, setHeightCornerLabel] = useState<string>("C1");
  const [openingWallKey, setOpeningWallKey] = useState<string>("");
  const [pendingOpening, setPendingOpening] = useState<{
    kind: OpeningKind;
    jambA?: Pt;
    jambB?: Pt;
    sill?: Pt;
  } | null>(null);
  const [pendingWallBox, setPendingWallBox] = useState<{ kind: OpeningKind; p1: Pt } | null>(null);
  const [fixtureKind, setFixtureKind] = useState<string>("toilet");
  const [fixtureRotDeg, setFixtureRotDeg] = useState<number>(0);
  const [markHistory, setMarkHistory] = useState<MarkUndoEntry[]>([]);

  // Review / construct options
  const [roomLabel, setRoomLabel] = useState("Scanned Room");
  const [floorFinish, setFloorFinish] = useState<string>("tile");
  const [orthogonalize, setOrthogonalize] = useState(true);
  const [replaceModel, setReplaceModel] = useState(existingWallCount === 0);

  // Dragging A4 corner + zoom loupe state
  const svgRef = useRef<SVGSVGElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeImgRef = useRef<HTMLImageElement | null>(null);
  const [dragging, setDragging] = useState<{ sheetId: string; cornerIdx: number; pt: Pt } | null>(null);

  const activeFrame = useMemo(
    () => frames.find((f) => f.id === activeFrameId) ?? frames[0] ?? null,
    [frames, activeFrameId],
  );

  const placeableCatalog = useMemo(
    () => CATALOG.filter((c) => !c.installationMounting),
    [],
  );

  // Pre-warm worker pool on open (eliminates cold startup latency) and clean up on unmount
  useEffect(() => {
    prewarmAnalysisEngine(analysisEngine);
    return () => {
      stopCameraStream();
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Recording timer
  useEffect(() => {
    if (!recording) return;
    const t0 = Date.now();
    const id = window.setInterval(() => setRecordSeconds(Math.floor((Date.now() - t0) / 1000)), 250);
    return () => window.clearInterval(id);
  }, [recording]);

  // Keep loaded HTMLImageElement (for zoom loupe) and cached RawImage (for corner snapping / wall bounds)
  useEffect(() => {
    if (!activeFrame) {
      activeImgRef.current = null;
      activeRawRef.current = null;
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => { if (!cancelled) activeImgRef.current = img; };
    img.src = activeFrame.dataUrl;
    void dataUrlToRawImage(activeFrame.dataUrl)
      .then((raw) => { if (!cancelled) activeRawRef.current = { frameId: activeFrame.id, raw }; })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeFrame?.id, activeFrame?.dataUrl]);

  // Draw refined 4× zoom loupe whenever dragging an A4 corner
  useEffect(() => {
    const canvas = loupeCanvasRef.current;
    const img = activeImgRef.current;
    if (!dragging || !canvas || !img) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const size = canvas.width;
    const zoom = 4;
    const srcSize = size / zoom;
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = "#1b1916";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(
      img,
      dragging.pt.x - srcSize / 2,
      dragging.pt.y - srcSize / 2,
      srcSize,
      srcSize,
      0,
      0,
      size,
      size,
    );
    // Subtle dark halo under crosshair for high contrast over bright white A4 paper
    ctx.strokeStyle = "rgba(30, 27, 24, 0.72)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();

    ctx.strokeStyle = "#e07b39";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();

    // Crisp center target ring
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, 7, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }, [dragging]);

  // Keep active frame selection valid
  useEffect(() => {
    if (!activeFrame && frames.length > 0) setActiveFrameId(frames[0].id);
  }, [activeFrame, frames]);

  // Compute all known corner labels across frames (for multi-frame stitching picker)
  const allCornerLabels = useMemo(() => {
    const set = new Set<string>();
    for (const f of frames) {
      for (const c of f.floorCorners) set.add(c.label);
    }
    return [...set];
  }, [frames]);

  // Update suggested next corner label when active frame changes
  useEffect(() => {
    if (!activeFrame) return;
    const usedHere = new Set(activeFrame.floorCorners.map((c) => c.label));
    for (let i = 1; i <= 20; i++) {
      const candidate = `C${i}`;
      if (!usedHere.has(candidate)) {
        setNextCornerLabel(candidate);
        break;
      }
    }
    if (activeFrame.floorCorners.length > 0 && !usedHere.has(heightCornerLabel)) {
      setHeightCornerLabel(activeFrame.floorCorners[0].label);
    }
    if (activeFrame.floorCorners.length >= 2 && !openingWallKey) {
      setOpeningWallKey(`${activeFrame.floorCorners[0].label}->${activeFrame.floorCorners[1].label}`);
    }
  }, [activeFrame?.id, activeFrame?.floorCorners.length]);

  // Live calibration for the active frame
  const activeFloorCal = useMemo(
    () => (activeFrame ? calibratePrimaryFloorSheet(toAnnotations(activeFrame)) : { primary: null, secondaryScaleDiscrepancyPct: null }),
    [activeFrame],
  );
  const activeWallCal = useMemo(
    () => (activeFrame ? calibratePrimaryWallSheet(toAnnotations(activeFrame)) : null),
    [activeFrame],
  );
  const activeSurfaceMode: A4Surface = useMemo(() => {
    if (!activeFrame || activeFrame.a4Sheets.length === 0) return "floor";
    const sel = activeFrame.a4Sheets.find((s) => s.id === selectedSheetId);
    if (sel) return sel.surface;
    return activeFrame.a4Sheets[0].surface;
  }, [activeFrame, selectedSheetId]);

  // Live room reconstruction across all keyframes
  const reconstructed: ReconstructedRoom = useMemo(
    () => reconstructRoom(frames.map(toAnnotations), { orthogonalize }),
    [frames, orthogonalize],
  );

  // ---------------------------------------------------------------------------
  // Frame state mutation helpers & Undo last mark
  // ---------------------------------------------------------------------------

  const updateFrame = useCallback((frameId: string, updater: (frame: ScanFrame) => ScanFrame) => {
    setFrames((prev) => prev.map((f) => (f.id === frameId ? updater(f) : f)));
  }, []);

  const addFrames = (incoming: CapturedFrame[]) => {
    const wrapped = incoming.map(toScanFrame);
    setFrames((prev) => [...prev, ...wrapped]);
    if (wrapped.length > 0) {
      setActiveFrameId(wrapped[0].id);
      if (wrapped[0].a4Sheets[0]) setSelectedSheetId(wrapped[0].a4Sheets[0].id);
    }
  };

  const canUndoMark = useMemo(() => {
    if (pendingOpening || pendingWallBox) return true;
    if (!activeFrame) return false;
    if (markHistory.some((m) => m.frameId === activeFrame.id)) return true;
    return (
      activeFrame.floorCorners.length > 0 ||
      activeFrame.heights.length > 0 ||
      activeFrame.openings.length > 0 ||
      activeFrame.fixtures.length > 0 ||
      Boolean(
        activeFrame.wallTrace &&
          (activeFrame.wallTrace.leftPixel ||
            activeFrame.wallTrace.rightPixel ||
            activeFrame.wallTrace.floorPixel ||
            activeFrame.wallTrace.ceilingPixel ||
            activeFrame.wallTrace.openings.length > 0),
      )
    );
  }, [activeFrame, markHistory, pendingOpening, pendingWallBox]);

  const undoLastMark = useCallback(() => {
    if (pendingOpening) {
      setPendingOpening(null);
      return;
    }
    if (pendingWallBox) {
      setPendingWallBox(null);
      return;
    }
    if (!activeFrame) return;

    const idx = [...markHistory].reverse().findIndex((entry) => entry.frameId === activeFrame.id);
    if (idx !== -1) {
      const realIdx = markHistory.length - 1 - idx;
      const entry = markHistory[realIdx];
      setMarkHistory((prev) => prev.filter((_, i) => i !== realIdx));

      updateFrame(entry.frameId, (f) => {
        if (entry.kind === "floorCorner") {
          return { ...f, floorCorners: f.floorCorners.filter((x) => x.id !== entry.id) };
        }
        if (entry.kind === "height") {
          return { ...f, heights: f.heights.filter((x) => x.id !== entry.id) };
        }
        if (entry.kind === "floorOpening") {
          return { ...f, openings: f.openings.filter((x) => x.id !== entry.id) };
        }
        if (entry.kind === "fixture") {
          return { ...f, fixtures: f.fixtures.filter((x) => x.id !== entry.id) };
        }
        if (entry.kind === "wallOpening" && f.wallTrace) {
          return {
            ...f,
            wallTrace: {
              ...f.wallTrace,
              openings: f.wallTrace.openings.filter((x) => x.id !== entry.id),
            },
          };
        }
        if (entry.kind === "wallPoint" && f.wallTrace) {
          return {
            ...f,
            wallTrace: { ...f.wallTrace, [entry.field]: entry.prev },
          };
        }
        return f;
      });
      return;
    }

    // Fallback when removing marks not in history (e.g. after auto-detect wall bounds)
    updateFrame(activeFrame.id, (f) => {
      if (f.fixtures.length > 0) return { ...f, fixtures: f.fixtures.slice(0, -1) };
      if (f.openings.length > 0) return { ...f, openings: f.openings.slice(0, -1) };
      if (f.heights.length > 0) return { ...f, heights: f.heights.slice(0, -1) };
      if (f.floorCorners.length > 0) return { ...f, floorCorners: f.floorCorners.slice(0, -1) };
      if (f.wallTrace) {
        if (f.wallTrace.openings.length > 0) {
          return { ...f, wallTrace: { ...f.wallTrace, openings: f.wallTrace.openings.slice(0, -1) } };
        }
        if (f.wallTrace.ceilingPixel) return { ...f, wallTrace: { ...f.wallTrace, ceilingPixel: undefined } };
        if (f.wallTrace.floorPixel) return { ...f, wallTrace: { ...f.wallTrace, floorPixel: undefined } };
        if (f.wallTrace.rightPixel) return { ...f, wallTrace: { ...f.wallTrace, rightPixel: undefined } };
        if (f.wallTrace.leftPixel) return { ...f, wallTrace: { ...f.wallTrace, leftPixel: undefined } };
      }
      return f;
    });
  }, [activeFrame, markHistory, pendingOpening, pendingWallBox, updateFrame]);

  // Keyboard shortcuts: Escape cancels pending 2-click opening/box; Ctrl/Cmd+Z undoes last mark in Step 3
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingOpening || pendingWallBox) {
          e.preventDefault();
          setPendingOpening(null);
          setPendingWallBox(null);
        }
        return;
      }
      if (step !== "extract") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (canUndoMark) {
          e.preventDefault();
          undoLastMark();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [step, pendingOpening, pendingWallBox, canUndoMark, undoLastMark]);

  // ---------------------------------------------------------------------------
  // Camera & video capture handlers
  // ---------------------------------------------------------------------------

  const stopCameraStream = () => {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try { recorderRef.current.stop(); } catch { /* ignore */ }
    }
    recorderRef.current = null;
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) t.stop();
      streamRef.current = null;
    }
    if (liveVideoRef.current) liveVideoRef.current.srcObject = null;
    setCameraOn(false);
    setRecording(false);
  };

  const startCamera = async (mode: "environment" | "user" = facingMode) => {
    setErrorMessage(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMessage("Camera access is not available in this browser context. You can upload a room video or photos instead.");
      return;
    }
    stopCameraStream();
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: mode }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      streamRef.current = stream;
      setCameraOn(true);
      setFacingMode(mode);
      window.requestAnimationFrame(() => {
        if (liveVideoRef.current) {
          liveVideoRef.current.srcObject = stream;
          void liveVideoRef.current.play().catch(() => {});
        }
      });
    } catch (err) {
      setErrorMessage(
        `Could not start camera: ${err instanceof Error ? err.message : String(err)}. You can upload a video or photo instead.`,
      );
    }
  };

  const startRecording = () => {
    if (!streamRef.current) return;
    setErrorMessage(null);
    recordedChunksRef.current = [];
    const mimeType = preferredRecorderMimeType();
    try {
      const rec = new MediaRecorder(streamRef.current, mimeType ? { mimeType } : undefined);
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunksRef.current.push(e.data);
      };
      rec.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, { type: mimeType || "video/webm" });
        if (blob.size > 0) void processVideoBlob(blob);
      };
      recorderRef.current = rec;
      setRecordSeconds(0);
      setRecording(true);
      rec.start(250);
    } catch (err) {
      setErrorMessage(`Recording failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const stopRecording = () => {
    setRecording(false);
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
  };

  const snapLiveFrame = () => {
    const vid = liveVideoRef.current;
    if (!vid || vid.readyState < 2) return;
    try {
      const frame = analyzeCanvasSource(vid, vid.videoWidth || 1280, vid.videoHeight || 720, {
        label: `Snap ${frames.length + 1}`,
        timestampSec: 0,
      });
      addFrames([frame]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const processVideoBlob = async (blob: Blob) => {
    setErrorMessage(null);
    setBusyMessage("Extracting crisp keyframes & detecting A4 sheets…");
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    const url = URL.createObjectURL(blob);
    setVideoUrl(url);
    try {
      const { keyframes, durationSec, telemetry: runTelemetry } = await extractKeyframesFromVideo(blob, {
        sampleCount: 12,
        maxKeyframes: 6,
        engines: { decode: decodeEngine, analysis: analysisEngine },
        onProgress: (_frac, status) => setBusyMessage(status),
      });
      setVideoDuration(durationSec);
      setTelemetry(runTelemetry);
      addFrames(keyframes);
      if (keyframes.length > 0) setStep("calibrate");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMessage(null);
    }
  };

  const onUploadVideo = async (file: File) => {
    await processVideoBlob(file);
  };

  const onUploadPhotos = async (files: FileList | File[]) => {
    setErrorMessage(null);
    setBusyMessage(`Analyzing ${files.length} photo(s) for A4 reference sheets…`);
    try {
      const loaded: CapturedFrame[] = [];
      for (let i = 0; i < files.length; i++) {
        loaded.push(await loadImageFileAsKeyframe(files[i], i + 1, "floor", { decode: decodeEngine, analysis: analysisEngine }));
      }
      addFrames(loaded);
      if (loaded.length > 0) setStep("calibrate");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMessage(null);
    }
  };

  const onDropzoneDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const onDropzoneDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  };

  const onDropzoneDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    const dropped = Array.from(e.dataTransfer.files ?? []);
    if (dropped.length === 0) return;
    const videoFile = dropped.find((f) => f.type.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/i.test(f.name));
    if (videoFile) {
      void onUploadVideo(videoFile);
      return;
    }
    const imageFiles = dropped.filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|avif)$/i.test(f.name));
    if (imageFiles.length > 0) {
      void onUploadPhotos(imageFiles);
      return;
    }
    setErrorMessage("Unsupported file type. Drop a room video (MP4, WebM, MOV) or photos (JPG, PNG, WebP).");
  };

  const grabFromVideoPlayer = () => {
    const vid = reviewVideoRef.current;
    if (!vid || vid.readyState < 2) return;
    try {
      const frame = analyzeCanvasSource(vid, vid.videoWidth || 1280, vid.videoHeight || 720, {
        label: `Frame ${vid.currentTime.toFixed(1)}s`,
        timestampSec: Number(vid.currentTime.toFixed(2)),
      });
      addFrames([frame]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  // ---------------------------------------------------------------------------
  // Interactive SVG coordinate conversion & pointer events
  // ---------------------------------------------------------------------------

  const eventToImagePixel = (e: React.PointerEvent<SVGSVGElement>): Pt | null => {
    const svg = svgRef.current;
    if (!svg || !activeFrame) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    // Account for SVG preserveAspectRatio="xMidYMid meet"
    const imgAspect = activeFrame.width / activeFrame.height;
    const boxAspect = rect.width / rect.height;
    let drawW = rect.width;
    let drawH = rect.height;
    let offX = 0;
    let offY = 0;
    if (boxAspect > imgAspect) {
      drawW = rect.height * imgAspect;
      offX = (rect.width - drawW) / 2;
    } else {
      drawH = rect.width / imgAspect;
      offY = (rect.height - drawH) / 2;
    }
    const x = ((e.clientX - rect.left - offX) / drawW) * activeFrame.width;
    const y = ((e.clientY - rect.top - offY) / drawH) * activeFrame.height;
    return {
      x: Math.max(0, Math.min(activeFrame.width, x)),
      y: Math.max(0, Math.min(activeFrame.height, y)),
    };
  };

  const onCanvasPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragging || !activeFrame) return;
    const pt = eventToImagePixel(e);
    if (!pt) return;
    setDragging((d) => (d ? { ...d, pt } : null));
    updateFrame(activeFrame.id, (f) => ({
      ...f,
      a4Sheets: f.a4Sheets.map((s) => {
        if (s.id !== dragging.sheetId) return s;
        const nextCorners = [...s.corners] as Quad;
        nextCorners[dragging.cornerIdx] = pt;
        return { ...s, corners: nextCorners, autoDetected: false };
      }),
    }));
  };

  const onCanvasPointerUp = () => {
    setDragging(null);
  };

  const onCanvasClick = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragging || !activeFrame || step !== "extract") return;
    let pt = eventToImagePixel(e);
    if (!pt) return;
    if (snapToFeatures && activeRawRef.current?.frameId === activeFrame.id) {
      pt = snapCornerToFeature(activeRawRef.current.raw, pt, 10).snapped;
    }

    if (activeSurfaceMode === "floor") {
      if (!activeFloorCal.primary) return;

      if (floorTool === "corner") {
        const label = nextCornerLabel.trim() || `C${activeFrame.floorCorners.length + 1}`;
        const usedAfter = new Set(activeFrame.floorCorners.map((c) => c.label));
        usedAfter.add(label);
        let suggested = "";
        for (let i = 1; i <= 24; i++) {
          if (!usedAfter.has(`C${i}`)) {
            suggested = `C${i}`;
            break;
          }
        }
        const id = nextVisionId("corner");
        updateFrame(activeFrame.id, (f) => {
          const withoutDup = f.floorCorners.filter((c) => c.label !== label);
          return {
            ...f,
            floorCorners: [...withoutDup, { id, label, pixel: pt }],
          };
        });
        setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "floorCorner", id }]);
        if (suggested) setNextCornerLabel(suggested);
        return;
      }

      if (floorTool === "height") {
        if (!activeFrame.floorCorners.some((c) => c.label === heightCornerLabel)) return;
        const id = nextVisionId("ht");
        updateFrame(activeFrame.id, (f) => ({
          ...f,
          heights: [
            ...f.heights.filter((h) => h.cornerLabel !== heightCornerLabel),
            { id, cornerLabel: heightCornerLabel, topPixel: pt },
          ],
        }));
        setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "height", id }]);
        return;
      }

      if (floorTool === "door" || floorTool === "window") {
        const [startL, endL] = openingWallKey.split("->");
        if (!startL || !endL) return;
        if (!pendingOpening || pendingOpening.kind !== floorTool) {
          setPendingOpening({ kind: floorTool, jambA: pt });
        } else if (!pendingOpening.jambB) {
          const id = nextVisionId(floorTool);
          const mark: FloorOpeningMark = {
            id,
            kind: floorTool,
            wallStartLabel: startL,
            wallEndLabel: endL,
            jambAPixel: pendingOpening.jambA!,
            jambBPixel: pt,
          };
          updateFrame(activeFrame.id, (f) => ({ ...f, openings: [...f.openings, mark] }));
          setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "floorOpening", id }]);
          setPendingOpening(null);
        }
        return;
      }

      if (floorTool === "fixture") {
        const id = nextVisionId("fix");
        const mark: FloorFixtureMark = {
          id,
          kind: fixtureKind,
          pixel: pt,
          rotationDeg: fixtureRotDeg,
        };
        updateFrame(activeFrame.id, (f) => ({ ...f, fixtures: [...f.fixtures, mark] }));
        setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "fixture", id }]);
      }
      return;
    }

    // Wall-plane extraction mode
    if (!activeWallCal) return;
    const ensureTrace = (f: ScanFrame): WallPlaneTrace =>
      f.wallTrace ?? {
        order: frames.findIndex((fr) => fr.id === f.id),
        turnDeg: 90,
        openings: [],
      };

    if (wallTool === "left" || wallTool === "right" || wallTool === "floor" || wallTool === "ceiling") {
      const key = `${wallTool}Pixel` as const;
      const prevPt = activeFrame.wallTrace?.[key];
      updateFrame(activeFrame.id, (f) => ({
        ...f,
        wallTrace: { ...ensureTrace(f), [key]: pt },
      }));
      setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "wallPoint", field: key, prev: prevPt }]);
      if (wallTool === "left") setWallTool("right");
      else if (wallTool === "right") setWallTool("floor");
      else if (wallTool === "floor") setWallTool("ceiling");
      return;
    }

    if (wallTool === "door" || wallTool === "window") {
      if (!pendingWallBox || pendingWallBox.kind !== wallTool) {
        setPendingWallBox({ kind: wallTool, p1: pt });
      } else {
        const id = nextVisionId(wallTool);
        const mark: WallOpeningMark = {
          id,
          kind: wallTool,
          p1: pendingWallBox.p1,
          p2: pt,
        };
        updateFrame(activeFrame.id, (f) => {
          const t = ensureTrace(f);
          return { ...f, wallTrace: { ...t, openings: [...t.openings, mark] } };
        });
        setMarkHistory((prev) => [...prev, { frameId: activeFrame.id, kind: "wallOpening", id }]);
        setPendingWallBox(null);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Sheet calibration actions
  // ---------------------------------------------------------------------------

  const addManualSheet = () => {
    if (!activeFrame) return;
    const idx = activeFrame.a4Sheets.length + 1;
    const sheet: A4SheetMark = {
      id: nextVisionId("a4"),
      label: `A4 #${idx}`,
      surface: activeSurfaceMode,
      orientation: "portrait",
      corners: defaultA4Quad(activeFrame.width, activeFrame.height),
      autoDetected: false,
    };
    updateFrame(activeFrame.id, (f) => ({ ...f, a4Sheets: [...f.a4Sheets, sheet] }));
    setSelectedSheetId(sheet.id);
  };

  const rerunAutoDetect = async () => {
    if (!activeFrame) return;
    setBusyMessage("Detecting A4 sheet(s) in frame…");
    try {
      const found = await redetectA4OnDataUrl(activeFrame.dataUrl, activeSurfaceMode, {
        decode: decodeEngine,
        analysis: analysisEngine,
      });
      if (found.length === 0) {
        setErrorMessage("No high-contrast A4 sheet auto-detected on this frame. Click '+ Add A4 sheet' to place the 4 corners manually.");
      } else {
        setErrorMessage(null);
        updateFrame(activeFrame.id, (f) => ({ ...f, a4Sheets: found }));
        setSelectedSheetId(found[0].id);
      }
    } finally {
      setBusyMessage(null);
    }
  };

  const updateSheet = (sheetId: string, patch: Partial<A4SheetMark>) => {
    if (!activeFrame) return;
    updateFrame(activeFrame.id, (f) => ({
      ...f,
      a4Sheets: f.a4Sheets.map((s) => (s.id === sheetId ? { ...s, ...patch } : s)),
    }));
  };

  const removeSheet = (sheetId: string) => {
    if (!activeFrame) return;
    updateFrame(activeFrame.id, (f) => ({
      ...f,
      a4Sheets: f.a4Sheets.filter((s) => s.id !== sheetId),
    }));
  };

  const runAutoDetectWallBounds = async () => {
    if (!activeFrame || !activeWallCal) return;
    setErrorMessage(null);
    const raw =
      activeRawRef.current?.frameId === activeFrame.id
        ? activeRawRef.current.raw
        : await dataUrlToRawImage(activeFrame.dataUrl);
    const detected = autoDetectWallBounds(
      raw,
      activeWallCal.homography.H,
      activeWallCal.homography.Hinv,
      activeWallCal.sheet.orientation,
    );
    if (!detected) {
      setErrorMessage("Could not find strong wall corners & floor/ceiling edges automatically on this frame. Click Left, Right, Floor, and Ceiling manually.");
      return;
    }
    updateFrame(activeFrame.id, (f) => ({
      ...f,
      wallTrace: {
        order: f.wallTrace?.order ?? frames.findIndex((fr) => fr.id === f.id),
        turnDeg: f.wallTrace?.turnDeg ?? 90,
        openings: f.wallTrace?.openings ?? [],
        leftPixel: detected.leftPixel,
        rightPixel: detected.rightPixel,
        floorPixel: detected.floorPixel,
        ceilingPixel: detected.ceilingPixel,
      },
    }));
  };

  // ---------------------------------------------------------------------------
  // Commit to Layout Bench
  // ---------------------------------------------------------------------------

  const onConstruct = (open3D: boolean) => {
    const res = commitReconstructionToStore(reconstructed, {
      roomLabel,
      floorFinish,
      replaceModel,
      open3D,
    });
    if (!res.ok) {
      setErrorMessage(res.summary);
      return;
    }
    stopCameraStream();
    onClose();
  };

  // Live metric helpers for overlay labels on active frame
  const floorCornerMetrics = useMemo(() => {
    if (!activeFrame || !activeFloorCal.primary) return new Map<string, Pt>();
    const map = new Map<string, Pt>();
    for (const c of activeFrame.floorCorners) {
      const m = applyHomography(activeFloorCal.primary.homography.Hinv, c.pixel);
      if (m) map.set(c.label, m);
    }
    return map;
  }, [activeFrame, activeFloorCal.primary]);

  const wallMetricSummary = useMemo(() => {
    if (!activeFrame || !activeWallCal || !activeFrame.wallTrace) return null;
    const t = activeFrame.wallTrace;
    const pL = t.leftPixel ? applyHomography(activeWallCal.homography.Hinv, t.leftPixel) : null;
    const pR = t.rightPixel ? applyHomography(activeWallCal.homography.Hinv, t.rightPixel) : null;
    const pF = t.floorPixel ? applyHomography(activeWallCal.homography.Hinv, t.floorPixel) : null;
    const pC = t.ceilingPixel ? applyHomography(activeWallCal.homography.Hinv, t.ceilingPixel) : null;
    return {
      lengthM: pL && pR ? segLen(pL.x, pL.y, pR.x, pR.y) : null,
      heightM: pF && pC ? segLen(pF.x, pF.y, pC.x, pC.y) : null,
    };
  }, [activeFrame, activeWallCal]);

  // Available wall pairs for opening tool on active floor frame
  const floorWallPairs = useMemo(() => {
    if (!activeFrame || activeFrame.floorCorners.length < 2) return [];
    const corners = activeFrame.floorCorners;
    const pairs: { key: string; label: string }[] = [];
    for (let i = 0; i < corners.length; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      if (corners.length === 2 && i === 1) break;
      pairs.push({ key: `${a.label}->${b.label}`, label: `${a.label} → ${b.label}` });
    }
    return pairs;
  }, [activeFrame]);

  // Contextual next-click prompt for Steps 2 & 3
  const stagePrompt = useMemo(() => {
    if (!activeFrame) return null;
    if (step === "calibrate") {
      if (activeFrame.a4Sheets.length === 0) {
        return {
          tone: "warn" as const,
          text: "No A4 sheet detected yet — click Auto-detect A4 or + Add A4 sheet on the right.",
        };
      }
      if (dragging) {
        return {
          tone: "active" as const,
          text: `Positioning ${CORNER_LABELS[dragging.cornerIdx]} corner — align crosshair onto the paper edge`,
        };
      }
      return {
        tone: "info" as const,
        text: "Drag the TL, TR, BR, BL handles onto the A4 sheet corners, then advance to Extract geometry.",
      };
    }

    // Step 3: Extract geometry
    if (activeSurfaceMode === "floor") {
      if (!activeFloorCal.primary) {
        return {
          tone: "warn" as const,
          text: "Calibrate a floor-plane A4 sheet in Step 2 before marking floor geometry.",
        };
      }
      if (floorTool === "corner") {
        const lbl = nextCornerLabel.trim() || `C${activeFrame.floorCorners.length + 1}`;
        return {
          tone: "active" as const,
          text: `Click corner ${lbl} where walls meet the floor`,
        };
      }
      if (floorTool === "height") {
        if (activeFrame.floorCorners.length === 0) {
          return { tone: "warn" as const, text: "Mark at least one floor corner first, then measure its ceiling height." };
        }
        return {
          tone: "active" as const,
          text: `Click the ceiling directly above ${heightCornerLabel}`,
        };
      }
      if (floorTool === "door" || floorTool === "window") {
        if (floorWallPairs.length === 0) {
          return { tone: "warn" as const, text: "Mark at least 2 floor corners before placing openings on a wall." };
        }
        const wallDisplay = openingWallKey.replace("->", " → ");
        if (pendingOpening) {
          return {
            tone: "pending" as const,
            text: `Click the second ${floorTool} jamb on wall ${wallDisplay} (Esc to cancel)`,
          };
        }
        return {
          tone: "active" as const,
          text: `Click the first ${floorTool} jamb along wall ${wallDisplay}`,
        };
      }
      return {
        tone: "active" as const,
        text: `Click the floor centre to place ${fixtureKind} (${fixtureRotDeg}°)`,
      };
    }

    // Wall mode
    if (!activeWallCal) {
      return {
        tone: "warn" as const,
        text: "Set an A4 sheet to Wall plane in Step 2 before tracing wall boundaries.",
      };
    }
    if (wallTool === "left") return { tone: "active" as const, text: "Click the left end corner of this wall" };
    if (wallTool === "right") return { tone: "active" as const, text: "Click the right end corner of this wall" };
    if (wallTool === "floor") return { tone: "active" as const, text: "Click where this wall meets the floor" };
    if (wallTool === "ceiling") return { tone: "active" as const, text: "Click where this wall meets the ceiling" };
    if (pendingWallBox) {
      return {
        tone: "pending" as const,
        text: `Click the opposite corner of this ${wallTool} opening (Esc to cancel)`,
      };
    }
    return { tone: "active" as const, text: `Click the first corner of the ${wallTool} opening on this wall` };
  }, [
    activeFrame,
    step,
    dragging,
    activeSurfaceMode,
    activeFloorCal.primary,
    activeWallCal,
    floorTool,
    wallTool,
    nextCornerLabel,
    heightCornerLabel,
    floorWallPairs.length,
    openingWallKey,
    pendingOpening,
    pendingWallBox,
    fixtureKind,
    fixtureRotDeg,
  ]);

  // Step completion helper for elevated progress stepper
  const stepOrder: Step[] = ["capture", "calibrate", "extract", "review"];
  const activeStepIdx = stepOrder.indexOf(step);
  const currentStepMeta = STEP_META[activeStepIdx];

  const isStepCompleted = (id: Step): boolean => {
    const idx = stepOrder.indexOf(id);
    if (idx >= activeStepIdx) return false;
    if (id === "capture") return frames.length > 0;
    if (id === "calibrate") return frames.some((f) => f.a4Sheets.length > 0);
    if (id === "extract") return reconstructed.ok;
    return false;
  };

  // Summary height for Review KPI cards
  const measuredHeightM = useMemo(() => {
    const measured = reconstructed.walls.find((w) => w.heightM !== undefined);
    return measured?.heightM ?? null;
  }, [reconstructed.walls]);

  return (
    <div className="scan-page" role="dialog" aria-modal="true" aria-label="Video Scan Studio">
      <header className="scan-header">
        <div className="scan-header-row">
          <div className="scan-title">
            <div className="scan-title-line">
              <span className="brand-mark" aria-hidden="true">▲</span>
              <strong>Video Scan Studio</strong>
              <span className="scan-offline-pill">100% offline · A4 (210 × 297 mm)</span>
            </div>
          </div>

          <nav className="scan-steps" aria-label="Pipeline steps">
            {STEP_META.map((s) => {
              const completed = isStepCompleted(s.id);
              const active = step === s.id;
              const disabled = s.id !== "capture" && frames.length === 0;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`scan-step-btn ${active ? "active" : ""} ${completed ? "completed" : ""}`}
                  aria-current={active ? "step" : undefined}
                  disabled={disabled}
                  onClick={() => {
                    setErrorMessage(null);
                    setStep(s.id);
                  }}
                >
                  <span className="scan-step-index" aria-hidden="true">
                    {completed ? "✓" : s.num}
                  </span>
                  <span className="scan-step-label">{s.shortLabel}</span>
                </button>
              );
            })}
          </nav>

          <button
            type="button"
            className="scan-close-btn"
            onClick={() => {
              stopCameraStream();
              onClose();
            }}
          >
            Close
          </button>
        </div>

        <div className="scan-coach-strip" role="status" aria-live="polite">
          <span className="scan-coach-badge">Step {currentStepMeta.num} of 4</span>
          <span>{currentStepMeta.hint}</span>
        </div>
      </header>

      {busyMessage && (
        <div className="scan-banner info" role="status">
          <span className="scan-busy-row">
            <span className="scan-spinner" aria-hidden="true" />
            <span>{busyMessage}</span>
          </span>
        </div>
      )}

      {telemetry && !busyMessage && (
        <div className="scan-banner telemetry" data-testid="scan-telemetry">
          <span>
            Engine: <strong>{telemetry.decodeEngineUsed}</strong>
            {telemetry.containerFormat !== "other" ? ` (${telemetry.containerFormat.toUpperCase()})` : ""} +{" "}
            <strong>{telemetry.analysisEngineUsed}</strong>
            {telemetry.workerCount > 1 ? ` (${telemetry.workerCount} threads)` : ""} ·{" "}
            {telemetry.sampledFrames} frames
            {telemetry.propagatedA4Frames > 0 ? ` (${telemetry.propagatedA4Frames} KLT-tracked)` : ""} · decode{" "}
            <strong>{telemetry.decodeMs} ms</strong> · analyze <strong>{telemetry.analysisMs} ms</strong> · total{" "}
            <strong>{telemetry.totalMs} ms</strong>
          </span>
        </div>
      )}

      {errorMessage && (
        <div className="scan-banner error" role="alert">
          <span>{errorMessage}</span>
          <button type="button" onClick={() => setErrorMessage(null)}>Dismiss</button>
        </div>
      )}

      {/* ==================== STEP 1: CAPTURE / IMPORT ==================== */}
      {step === "capture" && (
        <div className="scan-body scan-capture-grid">
          <section className="scan-card scan-capture-card">
            <div className="scan-card-head">
              <div>
                <h3>Import room video or photos</h3>
                <p className="hint">
                  Drop a walkthrough clip or individual room shots containing one or more flat A4 sheets.
                </p>
              </div>
              <span className="scan-chip-subtle">MP4 · WebM · MOV · JPG · PNG</span>
            </div>

            <div
              className={`scan-dropzone ${isDragOver ? "drag-over" : ""}`}
              onDragEnter={onDropzoneDragOver}
              onDragOver={onDropzoneDragOver}
              onDragLeave={onDropzoneDragLeave}
              onDrop={onDropzoneDrop}
            >
              <div className="scan-dropzone-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 15V4" />
                  <path d="M7.5 8.5L12 4l4.5 4.5" />
                  <path d="M4 15.5v2A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-2" />
                </svg>
              </div>
              <div className="scan-dropzone-copy">
                <strong>{isDragOver ? "Release to analyze room media" : "Drag & drop room video or photos here"}</strong>
                <span className="hint">Processed 100% locally in your browser — media never leaves your device.</span>
              </div>
              <div className="scan-dropzone-buttons">
                <label className="scan-file-btn primary">
                  <span>Choose room video</span>
                  <input
                    type="file"
                    accept="video/*"
                    className="sr-only"
                    data-testid="scan-video-input"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void onUploadVideo(file);
                      e.target.value = "";
                    }}
                  />
                </label>
                <label className="scan-file-btn">
                  <span>Choose room photos</span>
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    className="sr-only"
                    data-testid="scan-photo-input"
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) void onUploadPhotos(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </label>
              </div>
            </div>

            {videoUrl && (
              <div className="scan-scrubber">
                <div className="scan-row-between">
                  <strong>Video scrubber{videoDuration ? ` (${videoDuration.toFixed(1)}s)` : ""}</strong>
                  <button type="button" onClick={grabFromVideoPlayer}>Grab current video frame</button>
                </div>
                <video ref={reviewVideoRef} src={videoUrl} controls muted playsInline className="scan-video-small" />
              </div>
            )}

            <div className="scan-keyframes-box">
              <div className="scan-row-between">
                <strong>Extracted keyframes ({frames.length})</strong>
                {frames.length > 0 && (
                  <button type="button" className="primary" onClick={() => setStep("calibrate")}>
                    Next: Calibrate A4 →
                  </button>
                )}
              </div>
              {frames.length === 0 ? (
                <p className="hint">
                  No keyframes yet. Drop a video/photo above or record live on the right to auto-detect A4 reference sheets.
                </p>
              ) : (
                <div className="scan-thumb-grid">
                  {frames.map((f) => (
                    <div
                      key={f.id}
                      className={`scan-thumb ${activeFrame?.id === f.id ? "active" : ""}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setActiveFrameId(f.id);
                        setStep("calibrate");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setActiveFrameId(f.id);
                          setStep("calibrate");
                        }
                      }}
                    >
                      <img src={f.dataUrl} alt={f.label} />
                      <div className="scan-thumb-meta">
                        <span>{f.label}</span>
                        <span className={`badge ${f.a4Sheets.length > 0 ? "ok" : ""}`}>
                          {f.a4Sheets.length} A4
                        </span>
                      </div>
                      <button
                        type="button"
                        className="scan-thumb-del"
                        aria-label={`Remove ${f.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setFrames((prev) => prev.filter((x) => x.id !== f.id));
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <details className="scan-disclosure">
              <summary className="scan-disclosure-summary">
                <span>Engine &amp; performance</span>
                <span className="scan-disclosure-meta">
                  {DECODE_LABELS[decodeEngine]} · {ANALYSIS_LABELS[analysisEngine]}
                </span>
              </summary>
              <div className="scan-disclosure-body">
                <div className="scan-two-col">
                  <label className="field">
                    Decode engine
                    <select
                      aria-label="Decode engine"
                      data-testid="scan-decode-engine"
                      value={decodeEngine}
                      onChange={(e) => setDecodeEngine(e.target.value as DecodeEnginePreference)}
                    >
                      <option value="auto">Auto (WebCodecs → HTML Video)</option>
                      <option value="webcodecs">WebCodecs (WebM / MP4 / MOV)</option>
                      <option value="html-video">HTML Video (seek fallback)</option>
                    </select>
                  </label>
                  <label className="field">
                    Analysis engine
                    <select
                      aria-label="Analysis engine"
                      data-testid="scan-analysis-engine"
                      value={analysisEngine}
                      onChange={(e) => {
                        const next = e.target.value as AnalysisEnginePreference;
                        setAnalysisEngine(next);
                        prewarmAnalysisEngine(next);
                      }}
                    >
                      <option value="auto">Auto (Worker pool)</option>
                      <option value="webgpu">WebGPU Compute + Workers</option>
                      <option value="worker-pool">Web Worker pool (parallel)</option>
                      <option value="main-thread">Main thread (baseline)</option>
                    </select>
                  </label>
                </div>
                <p className="hint">
                  Auto selects hardware WebCodecs decoding and parallel Web Workers when available, with graceful fallback.
                </p>
              </div>
            </details>
          </section>

          <section className="scan-card scan-capture-card">
            <div className="scan-card-head">
              <div>
                <h3>Record live room video</h3>
                <p className="hint">
                  Place <strong>one or more flat A4 sheets (210 × 297 mm)</strong> on the floor or taped flat on a wall.
                  Keep floor-to-wall corners visible and pan smoothly.
                </p>
              </div>
              {cameraOn && (
                <span className={`scan-live-pill ${recording ? "rec" : ""}`}>
                  <span className="scan-live-dot" aria-hidden="true" />
                  {recording ? `REC ${formatTimer(recordSeconds)}` : "Live"}
                </span>
              )}
            </div>

            <div className={`scan-viewfinder ${recording ? "recording" : ""}`}>
              {cameraOn ? (
                <video ref={liveVideoRef} autoPlay muted playsInline className="scan-video" />
              ) : (
                <div className="scan-placeholder">
                  <div className="scan-placeholder-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2.5" y="6" width="13" height="12" rx="2.5" />
                      <path d="M15.5 10l6-3.2v10.4l-6-3.2" />
                    </svg>
                  </div>
                  <strong>Camera viewfinder ready</strong>
                  <small>Start your device camera to record a pan or snap calibrated keyframes.</small>
                </div>
              )}

              {cameraOn && (
                <div className="scan-guide-overlay" aria-hidden="true">
                  <div className="scan-guide-frame">
                    <span className="corner tl" />
                    <span className="corner tr" />
                    <span className="corner br" />
                    <span className="corner bl" />
                  </div>
                  <span className="scan-guide-pill">Keep A4 sheet flat &amp; unclipped inside frame</span>
                </div>
              )}

              {recording && (
                <div className="scan-rec-badge" role="status" aria-live="off">
                  <span className="scan-rec-dot" aria-hidden="true" />
                  <span>REC {formatTimer(recordSeconds)}</span>
                </div>
              )}
            </div>

            <div className="scan-actions">
              {!cameraOn ? (
                <button type="button" className="primary" onClick={() => void startCamera("environment")}>
                  Start camera
                </button>
              ) : (
                <>
                  {!recording ? (
                    <button type="button" className="primary" onClick={startRecording}>
                      ● Record video
                    </button>
                  ) : (
                    <button type="button" className="danger" onClick={stopRecording}>
                      ■ Stop ({recordSeconds}s) &amp; extract
                    </button>
                  )}
                  <button type="button" onClick={snapLiveFrame}>Snap keyframe</button>
                  <button
                    type="button"
                    onClick={() => void startCamera(facingMode === "environment" ? "user" : "environment")}
                  >
                    Flip camera
                  </button>
                  <button type="button" onClick={stopCameraStream}>Stop camera</button>
                </>
              )}
            </div>

            <div className="scan-tips-grid">
              <div className="scan-tip-item">
                <strong>Flat &amp; sharp</strong>
                <span>Keep the A4 paper flat against the floor or wall with all 4 corners visible.</span>
              </div>
              <div className="scan-tip-item">
                <strong>Multi-frame stitch</strong>
                <span>Reuse shared corner labels (e.g. C2) across frames to fuse wide rooms automatically.</span>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* ==================== STEPS 2 & 3: CALIBRATE & EXTRACT ==================== */}
      {(step === "calibrate" || step === "extract") && activeFrame && (
        <div className="scan-body scan-workspace">
          <div className="scan-canvas-col">
            {/* Keyframe strip */}
            <div className="scan-strip" role="tablist" aria-label="Extracted keyframes">
              {frames.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={f.id === activeFrame.id}
                  className={`scan-strip-item ${f.id === activeFrame.id ? "active" : ""}`}
                  onClick={() => {
                    setActiveFrameId(f.id);
                    setSelectedSheetId(f.a4Sheets[0]?.id ?? null);
                    setPendingOpening(null);
                    setPendingWallBox(null);
                  }}
                >
                  <img src={f.dataUrl} alt={f.label} />
                  <span>{f.label} · {f.a4Sheets.length} A4</span>
                </button>
              ))}
            </div>

            {/* Floating studio prompt pill + quick actions above the canvas */}
            <div className="scan-stage-toolbar">
              {stagePrompt && (
                <div className={`scan-prompt-pill ${stagePrompt.tone}`} role="status" aria-live="polite">
                  <span className="scan-prompt-dot" aria-hidden="true" />
                  <span>{stagePrompt.text}</span>
                </div>
              )}

              {step === "extract" && (
                <div className="scan-stage-actions">
                  {(pendingOpening || pendingWallBox) && (
                    <button
                      type="button"
                      className="scan-mini-btn"
                      onClick={() => {
                        setPendingOpening(null);
                        setPendingWallBox(null);
                      }}
                      title="Cancel in-progress opening (Esc)"
                    >
                      Cancel <kbd>Esc</kbd>
                    </button>
                  )}
                  <button
                    type="button"
                    className="scan-mini-btn"
                    disabled={!canUndoMark}
                    onClick={undoLastMark}
                    title="Undo last mark (Ctrl/Cmd+Z)"
                  >
                    Undo last mark <kbd>⌘Z</kbd>
                  </button>
                </div>
              )}
            </div>

            {/* Interactive SVG over frame image */}
            <div className="scan-stage">
              <svg
                ref={svgRef}
                className={`scan-svg ${step === "extract" ? "crosshair" : ""}`}
                viewBox={`0 0 ${activeFrame.width} ${activeFrame.height}`}
                preserveAspectRatio="xMidYMid meet"
                data-testid="scan-stage-svg"
                onPointerMove={onCanvasPointerMove}
                onPointerUp={onCanvasPointerUp}
                onPointerLeave={onCanvasPointerUp}
                onPointerDown={onCanvasClick}
              >
                <image
                  href={activeFrame.dataUrl}
                  x={0}
                  y={0}
                  width={activeFrame.width}
                  height={activeFrame.height}
                />

                {/* A4 reference sheet polygons & draggable corners */}
                {activeFrame.a4Sheets.map((sheet, sIdx) => {
                  const color = SHEET_COLORS[sIdx % SHEET_COLORS.length];
                  const ptsStr = sheet.corners.map((p) => `${p.x},${p.y}`).join(" ");
                  const cx = (sheet.corners[0].x + sheet.corners[1].x + sheet.corners[2].x + sheet.corners[3].x) / 4;
                  const cy = (sheet.corners[0].y + sheet.corners[1].y + sheet.corners[2].y + sheet.corners[3].y) / 4;
                  const handleR = Math.max(8, activeFrame.width * 0.011);
                  const fontSize = Math.max(12, activeFrame.width * 0.016);
                  return (
                    <g key={sheet.id}>
                      <polygon
                        points={ptsStr}
                        fill={color}
                        fillOpacity={step === "calibrate" ? 0.22 : 0.12}
                        stroke={color}
                        strokeWidth={Math.max(2.5, activeFrame.width * 0.003)}
                      />
                      <text
                        x={cx}
                        y={cy}
                        textAnchor="middle"
                        dominantBaseline="middle"
                        fill="#fff"
                        stroke="#2e2a24"
                        strokeWidth={fontSize * 0.25}
                        paintOrder="stroke"
                        fontSize={fontSize}
                        fontWeight={700}
                      >
                        {sheet.label} ({sheet.surface})
                      </text>
                      {step === "calibrate" &&
                        sheet.corners.map((corner, cIdx) => (
                          <g
                            key={cIdx}
                            className="scan-handle"
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              (e.currentTarget as SVGGElement).setPointerCapture?.(e.pointerId);
                              setSelectedSheetId(sheet.id);
                              setDragging({ sheetId: sheet.id, cornerIdx: cIdx, pt: corner });
                            }}
                          >
                            <circle
                              cx={corner.x}
                              cy={corner.y}
                              r={handleR}
                              fill="#fff"
                              stroke={color}
                              strokeWidth={Math.max(2.5, activeFrame.width * 0.003)}
                            />
                            <text
                              x={corner.x}
                              y={corner.y - handleR * 1.4}
                              textAnchor="middle"
                              fill="#fff"
                              stroke="#2e2a24"
                              strokeWidth={fontSize * 0.22}
                              paintOrder="stroke"
                              fontSize={fontSize * 0.85}
                              fontWeight={700}
                            >
                              {CORNER_LABELS[cIdx]}
                            </text>
                          </g>
                        ))}
                    </g>
                  );
                })}

                {/* Floor-plane geometry overlays */}
                {activeSurfaceMode === "floor" && (
                  <g>
                    {/* Wall polygon edges between marked floor corners */}
                    {activeFrame.floorCorners.length >= 2 &&
                      activeFrame.floorCorners.map((c, i) => {
                        const next = activeFrame.floorCorners[(i + 1) % activeFrame.floorCorners.length];
                        if (activeFrame.floorCorners.length === 2 && i === 1) return null;
                        const mA = floorCornerMetrics.get(c.label);
                        const mB = floorCornerMetrics.get(next.label);
                        const lenMm = mA && mB ? `${formatMm(segLen(mA.x, mA.y, mB.x, mB.y))} mm` : "";
                        const mx = (c.pixel.x + next.pixel.x) / 2;
                        const my = (c.pixel.y + next.pixel.y) / 2;
                        const fs = Math.max(13, activeFrame.width * 0.016);
                        return (
                          <g key={`${c.id}-${next.id}`}>
                            <line
                              x1={c.pixel.x}
                              y1={c.pixel.y}
                              x2={next.pixel.x}
                              y2={next.pixel.y}
                              stroke="#2563eb"
                              strokeWidth={Math.max(3, activeFrame.width * 0.0035)}
                            />
                            {lenMm && (
                              <text
                                x={mx}
                                y={my - fs * 0.45}
                                textAnchor="middle"
                                fill="#fff"
                                stroke="#1e3a8a"
                                strokeWidth={fs * 0.28}
                                paintOrder="stroke"
                                fontSize={fs}
                                fontWeight={700}
                              >
                                {lenMm}
                              </text>
                            )}
                          </g>
                        );
                      })}

                    {/* Floor corner pins */}
                    {activeFrame.floorCorners.map((c) => {
                      const r = Math.max(7, activeFrame.width * 0.009);
                      const fs = Math.max(13, activeFrame.width * 0.016);
                      return (
                        <g key={c.id}>
                          <circle cx={c.pixel.x} cy={c.pixel.y} r={r} fill="#2563eb" stroke="#fff" strokeWidth={2.5} />
                          <text
                            x={c.pixel.x}
                            y={c.pixel.y - r * 1.6}
                            textAnchor="middle"
                            fill="#fff"
                            stroke="#1e3a8a"
                            strokeWidth={fs * 0.28}
                            paintOrder="stroke"
                            fontSize={fs}
                            fontWeight={700}
                          >
                            {c.label}
                          </text>
                        </g>
                      );
                    })}

                    {/* Vertical ceiling height lines */}
                    {activeFrame.heights.map((h) => {
                      const base = activeFrame.floorCorners.find((c) => c.label === h.cornerLabel);
                      const baseM = floorCornerMetrics.get(h.cornerLabel);
                      if (!base) return null;
                      const measured =
                        baseM && activeFloorCal.primary?.pose
                          ? measureVerticalHeight(activeFloorCal.primary.pose, baseM, h.topPixel)
                          : null;
                      const fs = Math.max(13, activeFrame.width * 0.016);
                      return (
                        <g key={h.id}>
                          <line
                            x1={base.pixel.x}
                            y1={base.pixel.y}
                            x2={h.topPixel.x}
                            y2={h.topPixel.y}
                            stroke="#16a34a"
                            strokeDasharray="8 6"
                            strokeWidth={Math.max(3, activeFrame.width * 0.003)}
                          />
                          <circle cx={h.topPixel.x} cy={h.topPixel.y} r={Math.max(6, activeFrame.width * 0.008)} fill="#16a34a" stroke="#fff" strokeWidth={2} />
                          {measured && (
                            <text
                              x={(base.pixel.x + h.topPixel.x) / 2 + 12}
                              y={(base.pixel.y + h.topPixel.y) / 2}
                              fill="#fff"
                              stroke="#14532d"
                              strokeWidth={fs * 0.28}
                              paintOrder="stroke"
                              fontSize={fs}
                              fontWeight={700}
                            >
                              H {formatMm(measured.heightM)} mm
                            </text>
                          )}
                        </g>
                      );
                    })}

                    {/* Floor openings */}
                    {activeFrame.openings.map((op) => {
                      const col = op.kind === "door" ? "#b45309" : "#0284c7";
                      return (
                        <g key={op.id}>
                          <line
                            x1={op.jambAPixel.x}
                            y1={op.jambAPixel.y}
                            x2={op.jambBPixel.x}
                            y2={op.jambBPixel.y}
                            stroke={col}
                            strokeWidth={Math.max(5, activeFrame.width * 0.006)}
                          />
                          <circle cx={op.jambAPixel.x} cy={op.jambAPixel.y} r={5} fill="#fff" stroke={col} strokeWidth={2} />
                          <circle cx={op.jambBPixel.x} cy={op.jambBPixel.y} r={5} fill="#fff" stroke={col} strokeWidth={2} />
                        </g>
                      );
                    })}

                    {pendingOpening?.jambA && (
                      <circle cx={pendingOpening.jambA.x} cy={pendingOpening.jambA.y} r={7} fill="#f59e0b" stroke="#fff" strokeWidth={2} />
                    )}

                    {/* Fixtures */}
                    {activeFrame.fixtures.map((fx) => {
                      const fs = Math.max(12, activeFrame.width * 0.014);
                      return (
                        <g key={fx.id}>
                          <circle cx={fx.pixel.x} cy={fx.pixel.y} r={Math.max(7, activeFrame.width * 0.009)} fill="#7c3aed" stroke="#fff" strokeWidth={2} />
                          <text
                            x={fx.pixel.x}
                            y={fx.pixel.y - 12}
                            textAnchor="middle"
                            fill="#fff"
                            stroke="#4c1d95"
                            strokeWidth={fs * 0.25}
                            paintOrder="stroke"
                            fontSize={fs}
                            fontWeight={700}
                          >
                            {fx.kind}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                )}

                {/* Wall-plane geometry overlays */}
                {activeSurfaceMode === "wall" && activeFrame.wallTrace && (
                  <g>
                    {activeFrame.wallTrace.leftPixel && activeFrame.wallTrace.rightPixel && (
                      <line
                        x1={activeFrame.wallTrace.leftPixel.x}
                        y1={activeFrame.wallTrace.leftPixel.y}
                        x2={activeFrame.wallTrace.rightPixel.x}
                        y2={activeFrame.wallTrace.rightPixel.y}
                        stroke="#2563eb"
                        strokeWidth={Math.max(3, activeFrame.width * 0.0035)}
                      />
                    )}
                    {activeFrame.wallTrace.floorPixel && activeFrame.wallTrace.ceilingPixel && (
                      <line
                        x1={activeFrame.wallTrace.floorPixel.x}
                        y1={activeFrame.wallTrace.floorPixel.y}
                        x2={activeFrame.wallTrace.ceilingPixel.x}
                        y2={activeFrame.wallTrace.ceilingPixel.y}
                        stroke="#16a34a"
                        strokeDasharray="8 6"
                        strokeWidth={Math.max(3, activeFrame.width * 0.003)}
                      />
                    )}
                    {(
                      [
                        ["L", activeFrame.wallTrace.leftPixel, "#2563eb"],
                        ["R", activeFrame.wallTrace.rightPixel, "#2563eb"],
                        ["Floor", activeFrame.wallTrace.floorPixel, "#16a34a"],
                        ["Ceil", activeFrame.wallTrace.ceilingPixel, "#16a34a"],
                      ] as const
                    ).map(
                      ([lbl, p, col]) =>
                        p && (
                          <g key={lbl}>
                            <circle cx={p.x} cy={p.y} r={7} fill={col} stroke="#fff" strokeWidth={2} />
                            <text
                              x={p.x}
                              y={p.y - 12}
                              textAnchor="middle"
                              fill="#fff"
                              stroke="#1e293b"
                              strokeWidth={3}
                              paintOrder="stroke"
                              fontSize={Math.max(13, activeFrame.width * 0.015)}
                              fontWeight={700}
                            >
                              {lbl}
                            </text>
                          </g>
                        ),
                    )}
                    {activeFrame.wallTrace.openings.map((op) => {
                      const x = Math.min(op.p1.x, op.p2.x);
                      const y = Math.min(op.p1.y, op.p2.y);
                      const w = Math.abs(op.p2.x - op.p1.x);
                      const h = Math.abs(op.p2.y - op.p1.y);
                      const col = op.kind === "door" ? "#b45309" : "#0284c7";
                      return (
                        <rect
                          key={op.id}
                          x={x}
                          y={y}
                          width={w}
                          height={h}
                          fill={col}
                          fillOpacity={0.2}
                          stroke={col}
                          strokeWidth={3}
                        />
                      );
                    })}
                    {pendingWallBox && (
                      <circle cx={pendingWallBox.p1.x} cy={pendingWallBox.p1.y} r={7} fill="#f59e0b" stroke="#fff" strokeWidth={2} />
                    )}
                  </g>
                )}
              </svg>

              {dragging && (
                <div className="scan-loupe" aria-hidden="true">
                  <div className="scan-loupe-lens">
                    <canvas ref={loupeCanvasRef} width={152} height={152} />
                    <span className="scan-loupe-zoom">4×</span>
                  </div>
                  <span className="scan-loupe-coords">
                    {CORNER_LABELS[dragging.cornerIdx]} · {dragging.pt.x.toFixed(1)}, {dragging.pt.y.toFixed(1)} px
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Right control sidebar for Step 2 or Step 3 */}
          <aside className="scan-side">
            {step === "calibrate" ? (
              <div className="scan-card">
                <div className="scan-row-between">
                  <h3>A4 sheets on {activeFrame.label}</h3>
                  <span className="scan-chip-subtle">210 × 297 mm</span>
                </div>
                <p className="hint">
                  Drag the 4 corner handles (<strong>TL, TR, BR, BL</strong>) onto the exact corners of each flat A4 sheet.
                  Multiple sheets on the same floor cross-check scale automatically.
                </p>
                <div className="scan-actions">
                  <button type="button" onClick={() => void rerunAutoDetect()}>Auto-detect A4</button>
                  <button type="button" onClick={addManualSheet}>+ Add A4 sheet</button>
                </div>

                {activeFrame.a4Sheets.length === 0 ? (
                  <p className="inspector-warn">No A4 sheet marked on this frame yet. Click Auto-detect A4 or + Add A4 sheet.</p>
                ) : (
                  activeFrame.a4Sheets.map((s, idx) => {
                    const cal = calibrateSheet(s, activeFrame.width, activeFrame.height);
                    return (
                      <div
                        key={s.id}
                        className={`scan-sheet-item ${selectedSheetId === s.id ? "active" : ""}`}
                        onClick={() => setSelectedSheetId(s.id)}
                      >
                        <div className="scan-row-between">
                          <strong style={{ color: SHEET_COLORS[idx % SHEET_COLORS.length] }}>
                            {s.label} {s.autoDetected ? "(auto)" : "(manual)"}
                          </strong>
                          <button type="button" className="danger" onClick={() => removeSheet(s.id)}>Remove</button>
                        </div>
                        <div className="scan-two-col">
                          <label className="field">
                            Placed on
                            <select
                              value={s.surface}
                              onChange={(e) => updateSheet(s.id, { surface: e.target.value as A4Surface })}
                            >
                              <option value="floor">Floor plane</option>
                              <option value="wall">Wall plane</option>
                            </select>
                          </label>
                          <label className="field">
                            Orientation
                            <select
                              value={s.orientation}
                              onChange={(e) => updateSheet(s.id, { orientation: e.target.value as A4Orientation })}
                            >
                              <option value="portrait">Portrait (210×297)</option>
                              <option value="landscape">Landscape (297×210)</option>
                            </select>
                          </label>
                        </div>
                        {cal ? (
                          <div className="scan-cal-meta">
                            Reproj <strong>{cal.homography.reprojErrorPx.toFixed(2)} px</strong>
                            {cal.pose ? ` · FOV ${cal.pose.fovDeg.toFixed(0)}° (${cal.pose.focalSource})` : ""}
                          </div>
                        ) : (
                          <div className="inspector-error">Corners must form a convex quadrilateral.</div>
                        )}
                      </div>
                    );
                  })
                )}

                {activeFloorCal.secondaryScaleDiscrepancyPct !== null && (
                  <div className="scan-metric-chip">
                    Dual-A4 scale cross-check: <strong>{activeFloorCal.secondaryScaleDiscrepancyPct}%</strong> diff
                  </div>
                )}

                <div className="scan-actions scan-footer-actions">
                  <button type="button" onClick={() => setStep("capture")}>← Back</button>
                  <button
                    type="button"
                    className="primary"
                    disabled={activeFrame.a4Sheets.length === 0}
                    onClick={() => setStep("extract")}
                  >
                    Next: Extract geometry →
                  </button>
                </div>
              </div>
            ) : (
              <div className="scan-card">
                <div className="scan-row-between">
                  <h3>Extract geometry ({activeSurfaceMode} mode)</h3>
                  <label className="scan-snap-toggle" title="Refine clicks onto the strongest local Shi-Tomasi corner within 10 px">
                    <input
                      type="checkbox"
                      checked={snapToFeatures}
                      onChange={(e) => setSnapToFeatures(e.target.checked)}
                    />
                    <span>Snap corners</span>
                  </label>
                </div>

                {activeSurfaceMode === "floor" ? (
                  <>
                    <div className="scan-tool-grid" role="group" aria-label="Floor geometry tools">
                      {(
                        [
                          ["corner", "Floor corner"],
                          ["height", "Ceiling height"],
                          ["door", "+ Door"],
                          ["window", "+ Window"],
                          ["fixture", "+ Fixture"],
                        ] as const
                      ).map(([t, label]) => (
                        <button
                          key={t}
                          type="button"
                          className={floorTool === t ? "active" : ""}
                          aria-pressed={floorTool === t}
                          onClick={() => {
                            setFloorTool(t);
                            setPendingOpening(null);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {floorTool === "corner" && (
                      <div className="scan-subpanel">
                        <label className="field">
                          Corner label (reuse label across keyframes to stitch)
                          <input
                            value={nextCornerLabel}
                            onChange={(e) => setNextCornerLabel(e.target.value)}
                            placeholder="C1"
                          />
                        </label>
                        {allCornerLabels.length > 0 && (
                          <div className="scan-chip-row">
                            {allCornerLabels.map((lbl) => (
                              <button
                                key={lbl}
                                type="button"
                                className={nextCornerLabel === lbl ? "active" : ""}
                                onClick={() => setNextCornerLabel(lbl)}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        )}
                        <p className="hint">Click where two walls meet the floor (at the skirting line) around the room.</p>
                      </div>
                    )}

                    {floorTool === "height" && (
                      <div className="scan-subpanel">
                        <label className="field">
                          Measure vertically above corner
                          <select
                            value={heightCornerLabel}
                            onChange={(e) => setHeightCornerLabel(e.target.value)}
                          >
                            {activeFrame.floorCorners.map((c) => (
                              <option key={c.id} value={c.label}>{c.label}</option>
                            ))}
                          </select>
                        </label>
                        <p className="hint">
                          Click the ceiling corner directly above <strong>{heightCornerLabel}</strong>. Uses calibrated 3D ray triangulation from the A4 sheet.
                        </p>
                      </div>
                    )}

                    {(floorTool === "door" || floorTool === "window") && (
                      <div className="scan-subpanel">
                        <label className="field">
                          On wall segment
                          <select
                            value={openingWallKey}
                            onChange={(e) => {
                              setOpeningWallKey(e.target.value);
                              setPendingOpening(null);
                            }}
                          >
                            {floorWallPairs.map((p) => (
                              <option key={p.key} value={p.key}>{p.label}</option>
                            ))}
                          </select>
                        </label>
                        <p className="hint">
                          {pendingOpening
                            ? `Now click the second jamb on the floor for this ${floorTool} (press Esc to cancel).`
                            : `Click the first jamb on the floor for this ${floorTool}, then the second jamb.`}
                        </p>
                      </div>
                    )}

                    {floorTool === "fixture" && (
                      <div className="scan-subpanel">
                        <div className="scan-two-col">
                          <label className="field">
                            Catalog item
                            <select value={fixtureKind} onChange={(e) => setFixtureKind(e.target.value)}>
                              {placeableCatalog.map((c) => (
                                <option key={c.kind} value={c.kind}>{c.label}</option>
                              ))}
                            </select>
                          </label>
                          <label className="field">
                            Rotation (°)
                            <input
                              type="number"
                              step={15}
                              value={fixtureRotDeg}
                              onChange={(e) => setFixtureRotDeg(Number(e.target.value) || 0)}
                            />
                          </label>
                        </div>
                        <p className="hint">Click the floor centre of the fixture on the frame.</p>
                      </div>
                    )}

                    {/* Marked items summary */}
                    <div className="scan-marks-list">
                      <strong>Corners ({activeFrame.floorCorners.length})</strong>
                      {activeFrame.floorCorners.map((c) => {
                        const m = floorCornerMetrics.get(c.label);
                        return (
                          <div key={c.id} className="scan-mark-row">
                            <span>
                              <strong>{c.label}</strong>{" "}
                              {m ? `(${formatMm(m.x)}, ${formatMm(m.y)}) mm` : ""}
                            </span>
                            <button
                              type="button"
                              aria-label={`Remove corner ${c.label}`}
                              onClick={() =>
                                updateFrame(activeFrame.id, (f) => ({
                                  ...f,
                                  floorCorners: f.floorCorners.filter((x) => x.id !== c.id),
                                }))
                              }
                            >
                              ✕
                            </button>
                          </div>
                        );
                      })}

                      {activeFrame.heights.length > 0 && (
                        <>
                          <strong>Ceiling heights ({activeFrame.heights.length})</strong>
                          {activeFrame.heights.map((h) => (
                            <div key={h.id} className="scan-mark-row">
                              <span>Above {h.cornerLabel}</span>
                              <button
                                type="button"
                                aria-label={`Remove ceiling height above ${h.cornerLabel}`}
                                onClick={() =>
                                  updateFrame(activeFrame.id, (f) => ({
                                    ...f,
                                    heights: f.heights.filter((x) => x.id !== h.id),
                                  }))
                                }
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </>
                      )}

                      {activeFrame.openings.length > 0 && (
                        <>
                          <strong>Openings ({activeFrame.openings.length})</strong>
                          {activeFrame.openings.map((op) => (
                            <div key={op.id} className="scan-mark-row">
                              <span>{op.kind} ({op.wallStartLabel}→{op.wallEndLabel})</span>
                              <button
                                type="button"
                                aria-label={`Remove ${op.kind}`}
                                onClick={() =>
                                  updateFrame(activeFrame.id, (f) => ({
                                    ...f,
                                    openings: f.openings.filter((x) => x.id !== op.id),
                                  }))
                                }
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </>
                      )}

                      {activeFrame.fixtures.length > 0 && (
                        <>
                          <strong>Fixtures ({activeFrame.fixtures.length})</strong>
                          {activeFrame.fixtures.map((fx) => (
                            <div key={fx.id} className="scan-mark-row">
                              <span>{fx.kind} ({fx.rotationDeg}°)</span>
                              <button
                                type="button"
                                aria-label={`Remove fixture ${fx.kind}`}
                                onClick={() =>
                                  updateFrame(activeFrame.id, (f) => ({
                                    ...f,
                                    fixtures: f.fixtures.filter((x) => x.id !== fx.id),
                                  }))
                                }
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  /* Wall-plane extraction controls */
                  <>
                    <div className="scan-two-col">
                      <label className="field">
                        Wall order
                        <input
                          type="number"
                          min={0}
                          value={activeFrame.wallTrace?.order ?? 0}
                          onChange={(e) =>
                            updateFrame(activeFrame.id, (f) => ({
                              ...f,
                              wallTrace: {
                                ...f.wallTrace,
                                order: Number(e.target.value) || 0,
                                turnDeg: f.wallTrace?.turnDeg ?? 90,
                                openings: f.wallTrace?.openings ?? [],
                              },
                            }))
                          }
                        />
                      </label>
                      <label className="field">
                        Turn from prev (°)
                        <input
                          type="number"
                          value={activeFrame.wallTrace?.turnDeg ?? 90}
                          onChange={(e) =>
                            updateFrame(activeFrame.id, (f) => ({
                              ...f,
                              wallTrace: {
                                ...f.wallTrace,
                                order: f.wallTrace?.order ?? 0,
                                openings: f.wallTrace?.openings ?? [],
                                turnDeg: Number(e.target.value) || 90,
                              },
                            }))
                          }
                        />
                      </label>
                    </div>
                    <div className="scan-actions">
                      <button
                        type="button"
                        data-testid="scan-auto-wall-bounds"
                        onClick={() => void runAutoDetectWallBounds()}
                      >
                        Auto-detect wall bounds
                      </button>
                    </div>
                    <div className="scan-tool-grid" role="group" aria-label="Wall geometry tools">
                      {(
                        [
                          ["left", "Left corner"],
                          ["right", "Right corner"],
                          ["floor", "Floor line"],
                          ["ceiling", "Ceiling line"],
                          ["door", "+ Door box"],
                          ["window", "+ Window box"],
                        ] as const
                      ).map(([t, label]) => (
                        <button
                          key={t}
                          type="button"
                          className={wallTool === t ? "active" : ""}
                          aria-pressed={wallTool === t}
                          onClick={() => {
                            setWallTool(t);
                            setPendingWallBox(null);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {wallMetricSummary && (
                      <div className="scan-metric-chip">
                        Wall length: <strong>{wallMetricSummary.lengthM ? `${formatMm(wallMetricSummary.lengthM)} mm` : "?"}</strong>
                        {" · "}
                        Height: <strong>{wallMetricSummary.heightM ? `${formatMm(wallMetricSummary.heightM)} mm` : "?"}</strong>
                      </div>
                    )}
                    <p className="hint">
                      Click the left &amp; right wall ends and floor &amp; ceiling lines. For doors/windows, click two opposite corners.
                    </p>
                  </>
                )}

                <div className="scan-actions scan-footer-actions">
                  <button type="button" onClick={() => setStep("calibrate")}>← Back to A4</button>
                  <button
                    type="button"
                    className="primary"
                    disabled={!reconstructed.ok}
                    onClick={() => setStep("review")}
                  >
                    Next: Review &amp; 3D →
                  </button>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* ==================== STEP 4: REVIEW & CONSTRUCT ==================== */}
      {step === "review" && (
        <div className="scan-body scan-review-grid">
          <section className="scan-card">
            <div className="scan-card-head">
              <div>
                <h3>Reconstructed 2D metric plan</h3>
                <p className="hint">Proposed set-out derived from A4 homography calibration.</p>
              </div>
              <span className="scan-status-pill estimated">estimated</span>
            </div>

            <PlanPreviewSvg room={reconstructed} />

            <div className="scan-kpi-grid">
              <div className="scan-kpi-card">
                <span className="scan-kpi-label">Walls</span>
                <strong>{reconstructed.walls.length}</strong>
              </div>
              <div className="scan-kpi-card">
                <span className="scan-kpi-label">Openings</span>
                <strong>{reconstructed.openings.length}</strong>
              </div>
              <div className="scan-kpi-card">
                <span className="scan-kpi-label">Floor area</span>
                <strong>{reconstructed.areaM2.toFixed(2)} m²</strong>
              </div>
              <div className="scan-kpi-card">
                <span className="scan-kpi-label">Ceiling height</span>
                <strong>{measuredHeightM !== null ? `${formatMm(measuredHeightM)} mm` : "2700 mm"}</strong>
                <span className={`scan-kpi-sub ${measuredHeightM === null ? "defaulted" : ""}`}>
                  {measuredHeightM !== null ? "estimated" : "default"}
                </span>
              </div>
            </div>

            {reconstructed.walls.length > 0 && (
              <div className="scan-table-wrap">
                <table className="products-table scan-dim-table">
                  <thead>
                    <tr>
                      <th>Wall</th>
                      <th>Interior length</th>
                      <th>Height</th>
                      <th>Thickness</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconstructed.walls.map((w) => (
                      <tr key={w.index}>
                        <td><strong>{w.label}</strong></td>
                        <td>
                          {formatMm(w.interiorLengthM)} mm{" "}
                          <span className="scan-status-pill estimated">est.</span>
                        </td>
                        <td className={w.heightM === undefined ? "unknown" : ""}>
                          {w.heightM !== undefined ? (
                            <>
                              {formatMm(w.heightM)} mm <span className="scan-status-pill estimated">est.</span>
                            </>
                          ) : (
                            <>
                              default 2700 mm <span className="scan-status-pill defaulted">default</span>
                            </>
                          )}
                        </td>
                        <td className="unknown">
                          default {formatMm(reconstructed.assumedThicknessM)} mm
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="scan-card">
            <div className="scan-card-head">
              <div>
                <h3>Calibration &amp; build options</h3>
                <p className="hint">Commit atomically to the active project with full single-step Undo.</p>
              </div>
            </div>

            <div className="scan-diag-grid">
              <div className="scan-diag-cell">
                <span>Calibration mode</span>
                <strong>{reconstructed.diagnostics.mode}-plane A4</strong>
              </div>
              <div className="scan-diag-cell">
                <span>Keyframes · A4 sheets</span>
                <strong>{reconstructed.diagnostics.keyframesUsed} · {reconstructed.diagnostics.a4SheetsUsed}</strong>
              </div>
              <div className="scan-diag-cell">
                <span>Mean A4 reprojection</span>
                <strong>{reconstructed.diagnostics.meanReprojErrorPx.toFixed(2)} px</strong>
              </div>
              {reconstructed.diagnostics.secondaryA4DiscrepancyPct !== null && (
                <div className="scan-diag-cell">
                  <span>Dual-A4 scale check</span>
                  <strong>{reconstructed.diagnostics.secondaryA4DiscrepancyPct}%</strong>
                </div>
              )}
              {reconstructed.diagnostics.multiFrameRmsM !== null && (
                <div className="scan-diag-cell">
                  <span>Multi-frame fusion RMS</span>
                  <strong>{formatMm(reconstructed.diagnostics.multiFrameRmsM)} mm</strong>
                </div>
              )}
              {reconstructed.diagnostics.loopClosureGapM !== null && (
                <div className="scan-diag-cell">
                  <span>Loop-closure gap</span>
                  <strong>{formatMm(reconstructed.diagnostics.loopClosureGapM)} mm</strong>
                </div>
              )}
              {reconstructed.diagnostics.orthogonalizedMaxAngleDeg !== null && (
                <div className="scan-diag-cell">
                  <span>Manhattan 90° max snap</span>
                  <strong>{reconstructed.diagnostics.orthogonalizedMaxAngleDeg}°</strong>
                </div>
              )}
            </div>

            {reconstructed.diagnostics.warnings.length > 0 && (
              <ul className="scan-warnings">
                {reconstructed.diagnostics.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}

            <div className="scan-two-col">
              <label className="field">
                Room name
                <input value={roomLabel} onChange={(e) => setRoomLabel(e.target.value)} />
              </label>
              <label className="field">
                Floor finish
                <select value={floorFinish} onChange={(e) => setFloorFinish(e.target.value)}>
                  {FLOOR_FINISHES.map((fl) => (
                    <option key={fl} value={fl}>{fl}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="scan-toggles-box">
              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={orthogonalize}
                  onChange={(e) => setOrthogonalize(e.target.checked)}
                />
                <span>
                  Square near-90° walls (Manhattan snap)
                  <small>Snaps walls within 14° of right angles while preserving measured lengths</small>
                </span>
              </label>

              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={replaceModel}
                  onChange={(e) => setReplaceModel(e.target.checked)}
                />
                <span>
                  Replace current plan
                  <small>Clears current walls before constructing (single-step Undo restores it)</small>
                </span>
              </label>
            </div>

            <div className="scan-provenance-note">
              <strong>Proposed set-out &amp; defaults disclosure:</strong> Reconstructed wall faces are tagged{" "}
              <code>estimated</code> from <code>video-a4-homography</code>. Unmeasured wall thickness and any unmeasured
              ceiling heights remain flagged as defaults so <strong>Check</strong> reminds you to confirm them on site.
            </div>

            <div className="scan-actions scan-review-cta-bar">
              <button type="button" onClick={() => setStep("extract")}>← Back to geometry</button>
              <button
                type="button"
                disabled={!reconstructed.ok}
                onClick={() => onConstruct(false)}
              >
                Construct in 2D
              </button>
              <button
                type="button"
                className="primary scan-cta-3d"
                disabled={!reconstructed.ok}
                data-testid="scan-construct-3d"
                onClick={() => onConstruct(true)}
              >
                Construct &amp; Build 3D ▲
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

/** Metric 2D SVG preview of the reconstructed interior room, walls, openings, and fixtures. */
function PlanPreviewSvg({ room }: { room: ReconstructedRoom }) {
  if (!room.ok || !room.bounds) {
    return <p className="hint">Mark at least 3 floor corners (or 2+ calibrated walls) to preview the room.</p>;
  }
  const pad = 0.45;
  const vx = room.bounds.x - pad;
  const vy = room.bounds.y - pad;
  const vw = room.bounds.w + pad * 2;
  const vh = room.bounds.h + pad * 2;
  const strokeW = Math.max(room.assumedThicknessM, 0.12);
  const fontSize = Math.max(0.11, Math.min(vw, vh) * 0.042);

  return (
    <svg className="scan-preview-svg" viewBox={`${vx} ${vy} ${vw} ${vh}`} preserveAspectRatio="xMidYMid meet">
      {/* Room floor fill */}
      <polygon
        points={room.interiorPolygon.map((p) => `${p.x},${p.y}`).join(" ")}
        fill="#efe9dc"
        stroke="#c5baa8"
        strokeWidth={0.015}
      />

      {/* Walls along centrelines */}
      {room.walls.map((w) => (
        <g key={w.index}>
          <line
            x1={w.ax}
            y1={w.ay}
            x2={w.bx}
            y2={w.by}
            stroke="#2e2a24"
            strokeWidth={strokeW}
            strokeLinecap="square"
          />
          <text
            x={(w.interiorA.x + w.interiorB.x) / 2}
            y={(w.interiorA.y + w.interiorB.y) / 2}
            textAnchor="middle"
            dominantBaseline="middle"
            fill="#b85f24"
            stroke="#fffdf8"
            strokeWidth={fontSize * 0.3}
            paintOrder="stroke"
            fontSize={fontSize}
            fontWeight={700}
          >
            {formatMm(w.interiorLengthM)} mm
          </text>
        </g>
      ))}

      {/* Openings */}
      {room.openings.map((op, idx) => {
        const w = room.walls[op.wallIndex];
        if (!w) return null;
        const wallLen = segLen(w.ax, w.ay, w.bx, w.by) || 1;
        const t = op.centreFromWallA / wallLen;
        const half = op.widthM / 2 / wallLen;
        const x1 = w.ax + (w.bx - w.ax) * (t - half);
        const y1 = w.ay + (w.by - w.ay) * (t - half);
        const x2 = w.ax + (w.bx - w.ax) * (t + half);
        const y2 = w.ay + (w.by - w.ay) * (t + half);
        return (
          <line
            key={idx}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke={op.kind === "door" ? "#e07b39" : "#3b82b6"}
            strokeWidth={strokeW * 1.15}
          />
        );
      })}

      {/* Fixtures */}
      {room.fixtures.map((fx, idx) => (
        <g key={idx}>
          <circle cx={fx.x} cy={fx.y} r={fontSize * 0.65} fill="#7c3aed" stroke="#fff" strokeWidth={0.02} />
          <text
            x={fx.x}
            y={fx.y - fontSize}
            textAnchor="middle"
            fill="#4c1d95"
            fontSize={fontSize * 0.8}
            fontWeight={600}
          >
            {fx.kind}
          </text>
        </g>
      ))}
    </svg>
  );
}
