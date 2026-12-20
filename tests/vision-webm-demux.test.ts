import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { demuxWebM } from "../src/vision/webmDemux";

/** Minimal EBML element encoder for constructing deterministic WebM test buffers. */
function vintSize(n: number): number[] {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3fff) return [0x40 | (n >> 8), n & 0xff];
  throw new Error("size too large for test helper");
}

function elem(idBytes: number[], payload: number[], unknownSize = false): number[] {
  const sz = unknownSize ? [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] : vintSize(payload.length);
  return [...idBytes, ...sz, ...payload];
}

function uintBytes(val: number): number[] {
  if (val < 256) return [val];
  if (val < 65536) return [val >> 8, val & 0xff];
  return [(val >> 24) & 0xff, (val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff];
}

function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

function makeSyntheticWebM(opts: { unknownSizes?: boolean; codec?: string } = {}): Uint8Array {
  const codec = opts.codec ?? "V_VP9";
  const unknown = opts.unknownSizes ?? false;

  const ebmlHeader = elem([0x1a, 0x45, 0xdf, 0xa3], elem([0x42, 0x82], ascii("webm")));
  const info = elem([0x15, 0x49, 0xa9, 0x66], [
    ...elem([0x2a, 0xd7, 0xb1], uintBytes(1_000_000)),
  ]);
  const video = elem([0xe0], [
    ...elem([0xb0], uintBytes(960)),
    ...elem([0xba], uintBytes(1280)),
  ]);
  const trackEntry = elem([0xae], [
    ...elem([0xd7], [1]), // TrackNumber = 1
    ...elem([0x83], [1]), // TrackType = video
    ...elem([0x86], ascii(codec)),
    ...video,
  ]);
  const tracks = elem([0x16, 0x54, 0xae, 0x6b], trackEntry);

  // SimpleBlock: track=1 (0x81), relTime (int16BE), flags (0x80 keyframe / 0x00 delta), payload
  const sb1 = elem([0xa3], [0x81, 0x00, 0x00, 0x80, 0xde, 0xad, 0xbe, 0xef]);
  const sb2 = elem([0xa3], [0x81, 0x01, 0xf4, 0x00, 0xca, 0xfe]); // +500 ms delta
  const cluster1 = elem([0x1f, 0x43, 0xb6, 0x75], [
    ...elem([0xe7], uintBytes(0)),
    ...sb1,
    ...sb2,
  ], unknown);
  const cluster2 = elem([0x1f, 0x43, 0xb6, 0x75], [
    ...elem([0xe7], uintBytes(1000)),
    ...elem([0xa3], [0x81, 0x00, 0x00, 0x80, 0x11, 0x22, 0x33]),
  ], unknown);

  const segment = elem([0x18, 0x53, 0x80, 0x67], [
    ...info,
    ...tracks,
    ...cluster1,
    ...cluster2,
  ], unknown);

  return new Uint8Array([...ebmlHeader, ...segment]);
}

describe("WebM EBML demuxer for WebCodecs", () => {
  it("extracts VP9 track dimensions, timestamps, keyframes, and chunk bytes", () => {
    const res = demuxWebM(makeSyntheticWebM({ codec: "V_VP9" }));
    expect(res).not.toBeNull();
    expect(res!.codecId).toBe("V_VP9");
    expect(res!.webcodecsCandidates[0]).toMatch(/^vp09\./);
    expect(res!.width).toBe(960);
    expect(res!.height).toBe(1280);
    expect(res!.chunks).toHaveLength(3);
    expect(res!.chunks[0]).toMatchObject({ timestampUs: 0, keyframe: true });
    expect([...res!.chunks[0].data]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(res!.chunks[1]).toMatchObject({ timestampUs: 500_000, keyframe: false });
    expect(res!.chunks[2]).toMatchObject({ timestampUs: 1_000_000, keyframe: true });
  });

  it("handles unknown-size Segment and Cluster elements from MediaRecorder streams", () => {
    const res = demuxWebM(makeSyntheticWebM({ unknownSizes: true, codec: "V_VP8" }));
    expect(res).not.toBeNull();
    expect(res!.codecId).toBe("V_VP8");
    expect(res!.webcodecsCandidates).toEqual(["vp8"]);
    expect(res!.chunks).toHaveLength(3);
    expect(res!.chunks[2].timestampUs).toBe(1_000_000);
  });

  it("returns null for non-WebM buffers", () => {
    expect(demuxWebM(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]))).toBeNull();
  });

  it("demuxes the cached real ffmpeg ARKitScenes VP9 walkthrough.webm if present", () => {
    const cached = resolve(__dirname, "..", ".cache", "arkit-41069043", "walkthrough.webm");
    if (!existsSync(cached)) return;
    const buf = readFileSync(cached);
    const res = demuxWebM(buf);
    expect(res).not.toBeNull();
    expect(res!.codecId).toBe("V_VP9");
    expect(res!.width).toBe(960);
    expect(res!.height).toBe(1280);
    expect(res!.chunks.length).toBe(10);
    expect(res!.chunks[0].keyframe).toBe(true);
  });
});
