import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demuxMP4 } from "../src/vision/mp4Demux";
import {
  A4_LONG_M,
  A4_SHORT_M,
  calibrateFromA4,
  estimateSharedFocalLength,
  type Quad,
} from "../src/vision/homography";
import { trackQuadKLT, snapCornerToFeature } from "../src/vision/tracker";
import { autoDetectWallBounds } from "../src/vision/roomAutoDetect";
import { computeSharpnessWebGPU, SHARPNESS_WGSL } from "../src/vision/webgpuEngine";
import { reconstructRoom, type KeyframeAnnotations } from "../src/vision/reconstruct";
import type { RawImage } from "../src/vision/a4Detect";
import type { Pt } from "../src/model/geometry";

function makeCam(
  eye: [number, number, number],
  target: [number, number, number],
  width = 800,
  height = 600,
  focalPx = 680,
) {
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

  const project = (p: [number, number, number]): Pt => {
    const d = sub(p, eye);
    const xc = dot(xAxis, d);
    const yc = dot(yAxis, d);
    const zc = dot(zAxis, d);
    return { x: focalPx * (xc / zc) + cx, y: focalPx * (yc / zc) + cy };
  };
  return { width, height, focalPx, project };
}

function drawQuadOnImage(img: RawImage, quad: Quad, rgb: [number, number, number]) {
  const inQuad = (px: number, py: number) => {
    let pos = 0, neg = 0;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const c = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
      if (c >= 0) pos++;
      if (c <= 0) neg++;
    }
    return pos === 4 || neg === 4;
  };
  const minX = Math.max(0, Math.floor(Math.min(...quad.map((p) => p.x))));
  const maxX = Math.min(img.width - 1, Math.ceil(Math.max(...quad.map((p) => p.x))));
  const minY = Math.max(0, Math.floor(Math.min(...quad.map((p) => p.y))));
  const maxY = Math.min(img.height - 1, Math.ceil(Math.max(...quad.map((p) => p.y))));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!inQuad(x + 0.5, y + 0.5)) continue;
      const i = (y * img.width + x) * 4;
      img.data[i] = rgb[0]; img.data[i + 1] = rgb[1]; img.data[i + 2] = rgb[2]; img.data[i + 3] = 255;
    }
  }
}

function makeRoomBg(width: number, height: number, rgb: [number, number, number] = [95, 84, 72]): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const tex = ((x * 7 + y * 13) % 11) - 5;
      data[i] = Math.max(0, Math.min(255, rgb[0] + tex));
      data[i + 1] = Math.max(0, Math.min(255, rgb[1] + tex));
      data[i + 2] = Math.max(0, Math.min(255, rgb[2] + tex));
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Build a minimal deterministic ISO-BMFF MP4 buffer (ftyp + moov/trak/tkhd/mdia/stbl + mdat) for pure-Node CI tests. */
function makeSyntheticMP4(rotation90 = true): Uint8Array {
  const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const box = (type: string, body: number[]) => [...u32(8 + body.length), ...ascii(type), ...body];
  const fullBox = (type: string, ver: number, flags: number, body: number[]) =>
    box(type, [ver, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff, ...body]);

  const ftyp = box("ftyp", [...ascii("isom"), ...u32(0x200), ...ascii("isom"), ...ascii("avc1")]);

  // tkhd v0 (80 bytes body after version/flags): 3x3 matrix starts at offset 36 (after v+flags)
  const tkhdBody = new Array(80).fill(0);
  const put32 = (arr: number[], off: number, val: number) => {
    arr[off] = (val >>> 24) & 0xff;
    arr[off + 1] = (val >>> 16) & 0xff;
    arr[off + 2] = (val >>> 8) & 0xff;
    arr[off + 3] = val & 0xff;
  };
  put32(tkhdBody, 8, 1); // track_ID = 1
  if (rotation90) {
    // matrix: [0, 1, 0, -1, 0, 0, 0, 0, 1] in 16.16 fixed-point -> 90° CW rotation
    put32(tkhdBody, 36, 0);
    put32(tkhdBody, 40, 0x00010000);
    put32(tkhdBody, 48, 0xffff0000);
    put32(tkhdBody, 52, 0);
  } else {
    put32(tkhdBody, 36, 0x00010000);
    put32(tkhdBody, 52, 0x00010000);
  }
  put32(tkhdBody, 68, 0x40000000); // w = 1.0 in 2.30
  put32(tkhdBody, 72, 320 << 16); // width
  put32(tkhdBody, 76, 240 << 16); // height
  const tkhd = fullBox("tkhd", 0, 3, tkhdBody);

  // mdhd v0: timescale = 1000, duration = 1500
  const mdhd = fullBox("mdhd", 0, 0, [...u32(0), ...u32(0), ...u32(1000), ...u32(1500), 0, 0, 0, 0]);
  const hdlr = fullBox("hdlr", 0, 0, [...u32(0), ...ascii("vide"), ...u32(0), ...u32(0), ...u32(0), 0]);

  // avcC: version=1, profile=0x42, compat=0xc0, level=0x1e, lengthSize=4, 1 SPS + 1 PPS
  const avcC = box("avcC", [1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xc0, 0x1e, 1, 0, 2, 0x68, 0xce]);
  const avc1Body = new Array(78).fill(0);
  avc1Body[24] = (320 >> 8) & 0xff; avc1Body[25] = 320 & 0xff;
  avc1Body[26] = (240 >> 8) & 0xff; avc1Body[27] = 240 & 0xff;
  const avc1 = box("avc1", [...avc1Body, ...avcC]);
  const stsd = fullBox("stsd", 0, 0, [...u32(1), ...avc1]);
  const stts = fullBox("stts", 0, 0, [...u32(1), ...u32(3), ...u32(500)]); // 3 samples × 500ms
  const ctts = fullBox("ctts", 0, 0, [...u32(1), ...u32(3), ...u32(1000)]); // +1.0s B-frame offset -> normalized to 0
  const stss = fullBox("stss", 0, 0, [...u32(1), ...u32(1)]); // sample 1 is keyframe
  const stsc = fullBox("stsc", 0, 0, [...u32(1), ...u32(1), ...u32(3), ...u32(1)]);
  const stsz = fullBox("stsz", 0, 0, [...u32(0), ...u32(3), ...u32(4), ...u32(4), ...u32(4)]);

  const buildWithOffset = (mdatDataOffset: number) => {
    const stco = fullBox("stco", 0, 0, [...u32(1), ...u32(mdatDataOffset)]);
    const stbl = box("stbl", [...stsd, ...stts, ...ctts, ...stss, ...stsc, ...stsz, ...stco]);
    const minf = box("minf", stbl);
    const mdia = box("mdia", [...mdhd, ...hdlr, ...minf]);
    const trak = box("trak", [...tkhd, ...mdia]);
    const moov = box("moov", trak);
    const mdat = box("mdat", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    return { bytes: new Uint8Array([...ftyp, ...moov, ...mdat]), mdatDataStart: ftyp.length + moov.length + 8 };
  };

  const pass1 = buildWithOffset(0);
  return buildWithOffset(pass1.mdatDataStart).bytes;
}

describe("advanced vision engines (MP4 demux, shared focal, KLT tracker, auto wall bounds, WebGPU)", () => {
  it("demuxes ISO-BMFF H.264 MP4 with tkhd portrait rotation and ctts PTS normalization (and real ffmpeg when present)", () => {
    const syn = demuxMP4(makeSyntheticMP4(true));
    expect(syn).not.toBeNull();
    expect(syn!.codec).toBe("avc1.42c01e");
    expect(syn!.description?.byteLength).toBeGreaterThan(10);
    expect(syn!.width).toBe(320);
    expect(syn!.height).toBe(240);
    expect(syn!.rotationDeg).toBe(90);
    expect(syn!.chunks).toHaveLength(3);
    expect(syn!.chunks[0]).toMatchObject({ timestampUs: 0, keyframe: true });
    expect([...syn!.chunks[0].data]).toEqual([1, 2, 3, 4]);
    expect(syn!.chunks[1]).toMatchObject({ timestampUs: 500_000, keyframe: false });
    expect(syn!.durationSec).toBeCloseTo(1.5, 1);

    // Also verify against real ffmpeg H.264 MP4 output when ffmpeg is installed
    let hasFfmpeg = false;
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const tmp = mkdtempSync(join(tmpdir(), "alza-mp4-"));
    try {
      const rawPath = join(tmp, "raw.mp4");
      const mp4Path = join(tmp, "sample.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f", "lavfi",
          "-i", "testsrc=duration=1.5:size=320x240:rate=4",
          "-c:v", "libx264",
          "-pix_fmt", "yuv420p",
          "-movflags", "+faststart",
          rawPath,
        ],
        { stdio: "ignore" },
      );
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-display_rotation", "270",
          "-i", rawPath,
          "-c", "copy",
          "-movflags", "+faststart",
          mp4Path,
        ],
        { stdio: "ignore" },
      );
      const res = demuxMP4(readFileSync(mp4Path));
      expect(res).not.toBeNull();
      expect(res!.codec).toMatch(/^avc1\./);
      expect(res!.description?.byteLength).toBeGreaterThan(10);
      expect(res!.width).toBe(320);
      expect(res!.height).toBe(240);
      expect(res!.rotationDeg).toBe(90);
      expect(res!.chunks.length).toBe(6);
      expect(res!.chunks[0].keyframe).toBe(true);
      expect(res!.durationSec).toBeCloseTo(1.5, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pools focal length accurately across multiple camera views of the same A4 sheet", () => {
    const fTrue = 890;
    const views = [
      makeCam([-0.8, -1.4, 1.5], [1.4, 1.2, 0.4], 1280, 720, fTrue),
      makeCam([2.4, -1.3, 1.4], [0.8, 1.1, 0.3], 1280, 720, fTrue),
      makeCam([0.3, -1.7, 1.6], [1.0, 0.9, 0.2], 1280, 720, fTrue),
    ];
    const obs = views.map((cam) => {
      const q: Quad = [
        cam.project([0.7, 0.5, 0]),
        cam.project([0.7 + A4_SHORT_M, 0.5, 0]),
        cam.project([0.7 + A4_SHORT_M, 0.5 + A4_LONG_M, 0]),
        cam.project([0.7, 0.5 + A4_LONG_M, 0]),
      ];
      const cal = calibrateFromA4(q, "portrait")!;
      return { H: cal.H, width: cam.width, height: cam.height };
    });

    const shared = estimateSharedFocalLength(obs);
    expect(shared).not.toBeNull();
    expect(Math.abs(shared!.focalPx - fTrue)).toBeLessThan(3);
    expect(shared!.supportCount).toBeGreaterThanOrEqual(3);
  });

  it("tracks an A4 sheet across shifted handheld frames via pyramidal KLT and snaps corners via Shi-Tomasi", () => {
    const q1: Quad = [
      { x: 240, y: 180 },
      { x: 345, y: 185 },
      { x: 350, y: 330 },
      { x: 235, y: 325 },
    ];
    // Shift entire handheld camera view by (+9, -6) pixels in frame 2
    const dx = 9;
    const dy = -6;
    const q2 = q1.map((p) => ({ x: p.x + dx, y: p.y + dy })) as Quad;

    const img1 = makeRoomBg(640, 480);
    drawQuadOnImage(img1, q1, [242, 240, 236]);
    const img2: RawImage = { data: new Uint8ClampedArray(640 * 480 * 4), width: 640, height: 480 };
    for (let y = 0; y < 480; y++) {
      for (let x = 0; x < 640; x++) {
        const sx = Math.max(0, Math.min(639, x - dx));
        const sy = Math.max(0, Math.min(479, y - dy));
        const si = (sy * 640 + sx) * 4;
        const di = (y * 640 + x) * 4;
        img2.data[di] = img1.data[si];
        img2.data[di + 1] = img1.data[si + 1];
        img2.data[di + 2] = img1.data[si + 2];
        img2.data[di + 3] = 255;
      }
    }

    const tracked = trackQuadKLT(img1, img2, q1, "portrait");
    expect(tracked).not.toBeNull();
    expect(tracked!.inliers).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < 4; i++) {
      expect(Math.hypot(tracked!.corners[i].x - q2[i].x, tracked!.corners[i].y - q2[i].y)).toBeLessThan(1.5);
    }

    // Shi-Tomasi snap: click 5 px away from top-left corner (240, 180)
    const snap = snapCornerToFeature(img1, { x: 244, y: 183 }, 10);
    expect(Math.hypot(snap.snapped.x - 240, snap.snapped.y - 180)).toBeLessThan(2.5);
  });

  it("auto-detects wall length and ceiling height on a rectified calibrated wall frame", () => {
    // Camera facing a 3.00 m wide × 2.40 m tall wall on Y = 0
    const cam = makeCam([1.5, -2.9, 1.2], [1.5, 0, 1.2], 800, 600, 520);
    const img = makeRoomBg(800, 600, [48, 44, 40]); // darker side walls / ceiling / floor outside the target wall
    const wallQuad: Quad = [
      cam.project([0, 0, 2.4]),
      cam.project([3.0, 0, 2.4]),
      cam.project([3.0, 0, 0]),
      cam.project([0, 0, 0]),
    ];
    drawQuadOnImage(img, wallQuad, [175, 165, 150]); // bright beige wall face
    const a4Quad: Quad = [
      cam.project([1.3, 0, 1.4]),
      cam.project([1.3 + A4_SHORT_M, 0, 1.4]),
      cam.project([1.3 + A4_SHORT_M, 0, 1.4 - A4_LONG_M]),
      cam.project([1.3, 0, 1.4 - A4_LONG_M]),
    ];
    drawQuadOnImage(img, a4Quad, [246, 245, 242]); // white A4 sheet taped to wall

    const cal = calibrateFromA4(a4Quad, "portrait")!;
    const bounds = autoDetectWallBounds(img, cal.H, cal.Hinv, "portrait");
    expect(bounds).not.toBeNull();
    expect(Math.abs(bounds!.estimatedLengthM - 3.0)).toBeLessThan(0.12);
    expect(Math.abs(bounds!.estimatedHeightM - 2.4)).toBeLessThan(0.12);
  });

  it("fuses 3 small-bathroom floor keyframes sharing only 1 corner each around a single A4 sheet", () => {
    // Tiny 1.81 × 1.67 m bathroom with ONE portrait A4 sheet in the center of the floor
    const a4Pts: [number, number, number][] = [
      [0.8, 0.7, 0],
      [0.8 + A4_SHORT_M, 0.7, 0],
      [0.8 + A4_SHORT_M, 0.7 + A4_LONG_M, 0],
      [0.8, 0.7 + A4_LONG_M, 0],
    ];
    const corners: [string, [number, number, number]][] = [
      ["C1", [0, 0, 0]],
      ["C2", [1.81, 0, 0]],
      ["C3", [1.81, 1.67, 0]],
      ["C4", [0, 1.67, 0]],
    ];

    const cam1 = makeCam([0.9, 1.4, 1.3], [0.9, 0.2, 0]);
    const cam2 = makeCam([0.2, 0.8, 1.3], [1.6, 0.8, 0]);
    const cam3 = makeCam([0.9, 0.2, 1.3], [0.9, 1.5, 0]);

    const makeKf = (id: string, cam: ReturnType<typeof makeCam>, idxs: number[]): KeyframeAnnotations => ({
      id,
      label: id,
      width: cam.width,
      height: cam.height,
      a4Sheets: [
        {
          id: `a4_${id}`,
          label: "A4 #1",
          surface: "floor",
          orientation: "portrait",
          corners: a4Pts.map(cam.project) as Quad,
          autoDetected: true,
        },
      ],
      floorCorners: idxs.map((idx) => ({
        id: `c_${id}_${idx}`,
        label: corners[idx][0],
        pixel: cam.project(corners[idx][1]),
      })),
      heights: id === "kf1" ? [{ id: "h1", cornerLabel: "C1", topPixel: cam.project([0, 0, 2.23]) }] : [],
      openings: [],
      fixtures: [],
    });

    // Each view only sees 2 corners (overlapping by just 1 corner: C2, then C3!)
    const room = reconstructRoom([makeKf("kf1", cam1, [0, 1]), makeKf("kf2", cam2, [1, 2]), makeKf("kf3", cam3, [2, 3])]);
    expect(room.ok).toBe(true);
    expect(room.diagnostics.keyframesUsed).toBe(3);
    expect(Math.max(room.bounds!.w, room.bounds!.h)).toBeCloseTo(1.81, 2);
    expect(Math.min(room.bounds!.w, room.bounds!.h)).toBeCloseTo(1.67, 2);
    expect(room.ceilingHeightM).toBeCloseTo(2.23, 2);
  });

  it("exposes valid WGSL compute shader entrypoints and falls back cleanly when WebGPU is absent", async () => {
    expect(SHARPNESS_WGSL).toContain("fn toLuma");
    expect(SHARPNESS_WGSL).toContain("fn laplacian");
    const res = await computeSharpnessWebGPU(makeRoomBg(64, 64));
    expect(res).toBeNull();
  });
});
