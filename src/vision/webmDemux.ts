/**
 * Lightweight, zero-dependency WebM / Matroska (EBML) video track demuxer for WebCodecs.
 *
 * Extracts video track metadata (codec, coded dimensions, duration) and all encoded video
 * chunks (timestamps in microseconds, keyframe flags, raw frame bytes) from `.webm` files
 * produced by MediaRecorder or ffmpeg (VP8, VP9, AV1), including live-recorded WebM streams
 * with unknown-size Segment/Cluster elements.
 */

export interface WebMChunk {
  /** Presentation timestamp in microseconds. */
  timestampUs: number;
  keyframe: boolean;
  data: Uint8Array;
}

export interface WebMDemuxResult {
  /** Matroska CodecID, e.g. "V_VP9", "V_VP8", "V_AV1". */
  codecId: string;
  /** Candidate WebCodecs codec strings ordered best-first. */
  webcodecsCandidates: string[];
  width: number;
  height: number;
  durationSec: number;
  codecPrivate?: Uint8Array;
  chunks: WebMChunk[];
}

// EBML Element IDs (raw bytes with VINT length marker preserved)
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_VIDEO = 0xe0;
const ID_PIXEL_WIDTH = 0xb0;
const ID_PIXEL_HEIGHT = 0xba;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIME = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_REFERENCE_BLOCK = 0xfb;

function readElementId(buf: Uint8Array, pos: number, end: number): { id: number; len: number } | null {
  if (pos >= end) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && len < 4) {
    mask >>= 1;
    len++;
  }
  if ((first & mask) === 0 || pos + len > end) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i];
  return { id, len };
}

function readVintSize(
  buf: Uint8Array,
  pos: number,
  end: number,
): { size: number; len: number; unknown: boolean } | null {
  if (pos >= end) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && len < 8) {
    mask >>= 1;
    len++;
  }
  if ((first & mask) === 0 || pos + len > end) return null;
  let val = first & (mask - 1);
  let allOnes = val === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i];
    if (b !== 0xff) allOnes = false;
    val = val * 256 + b;
  }
  return { size: val, len, unknown: allOnes };
}

function readUint(buf: Uint8Array, pos: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i++) val = val * 256 + buf[pos + i];
  return val;
}

function readFloat(buf: Uint8Array, pos: number, len: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset + pos, len);
  if (len === 4) return view.getFloat32(0, false);
  if (len === 8) return view.getFloat64(0, false);
  return 0;
}

function readAscii(buf: Uint8Array, pos: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    const c = buf[pos + i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

function codecCandidatesFor(codecId: string): string[] {
  switch (codecId) {
    case "V_VP8":
      return ["vp8"];
    case "V_VP9":
      // Level 4.0 / 3.1 / 2.0 / 1.0 covers up to 4K 8-bit 4:2:0 VP9 in WebCodecs
      return ["vp09.00.40.08", "vp09.00.31.08", "vp09.00.20.08", "vp09.00.10.08"];
    case "V_AV1":
      return ["av01.0.08M.08", "av01.0.04M.08"];
    default:
      return [];
  }
}

/**
 * Demux a WebM / Matroska buffer into WebCodecs-ready encoded video chunks.
 * Returns null if the buffer is not a WebM/Matroska file or has no supported video track.
 */
export function demuxWebM(buffer: ArrayBuffer | Uint8Array): WebMDemuxResult | null {
  const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const total = buf.length;
  if (total < 16) return null;

  // Verify EBML header magic 0x1A45DFA3
  const head = readElementId(buf, 0, total);
  if (!head || head.id !== ID_EBML) return null;

  let timestampScaleNs = 1_000_000; // default 1 ms per tick
  let rawDuration = 0;
  let videoTrackNum = -1;
  let codecId = "";
  let codecPrivate: Uint8Array | undefined;
  let width = 0;
  let height = 0;
  const chunks: WebMChunk[] = [];

  const parseInfo = (start: number, end: number) => {
    let p = start;
    while (p < end) {
      const id = readElementId(buf, p, end);
      if (!id) break;
      p += id.len;
      const sz = readVintSize(buf, p, end);
      if (!sz) break;
      p += sz.len;
      const elemEnd = sz.unknown ? end : Math.min(end, p + sz.size);
      if (id.id === ID_TIMESTAMP_SCALE) timestampScaleNs = readUint(buf, p, elemEnd - p);
      else if (id.id === ID_DURATION) rawDuration = readFloat(buf, p, elemEnd - p);
      p = elemEnd;
    }
  };

  const parseVideo = (start: number, end: number): { w: number; h: number } => {
    let w = 0;
    let h = 0;
    let p = start;
    while (p < end) {
      const id = readElementId(buf, p, end);
      if (!id) break;
      p += id.len;
      const sz = readVintSize(buf, p, end);
      if (!sz) break;
      p += sz.len;
      const elemEnd = sz.unknown ? end : Math.min(end, p + sz.size);
      if (id.id === ID_PIXEL_WIDTH) w = readUint(buf, p, elemEnd - p);
      else if (id.id === ID_PIXEL_HEIGHT) h = readUint(buf, p, elemEnd - p);
      p = elemEnd;
    }
    return { w, h };
  };

  const parseTracks = (start: number, end: number) => {
    let p = start;
    while (p < end) {
      const id = readElementId(buf, p, end);
      if (!id) break;
      p += id.len;
      const sz = readVintSize(buf, p, end);
      if (!sz) break;
      p += sz.len;
      const elemEnd = sz.unknown ? end : Math.min(end, p + sz.size);
      if (id.id === ID_TRACK_ENTRY) {
        let tn = -1;
        let tt = -1;
        let cid = "";
        let cp: Uint8Array | undefined;
        let vw = 0;
        let vh = 0;
        let q = p;
        while (q < elemEnd) {
          const cid2 = readElementId(buf, q, elemEnd);
          if (!cid2) break;
          q += cid2.len;
          const csz = readVintSize(buf, q, elemEnd);
          if (!csz) break;
          q += csz.len;
          const ce = csz.unknown ? elemEnd : Math.min(elemEnd, q + csz.size);
          if (cid2.id === ID_TRACK_NUMBER) tn = readUint(buf, q, ce - q);
          else if (cid2.id === ID_TRACK_TYPE) tt = readUint(buf, q, ce - q);
          else if (cid2.id === ID_CODEC_ID) cid = readAscii(buf, q, ce - q);
          else if (cid2.id === ID_CODEC_PRIVATE) cp = buf.subarray(q, ce);
          else if (cid2.id === ID_VIDEO) {
            const dims = parseVideo(q, ce);
            vw = dims.w;
            vh = dims.h;
          }
          q = ce;
        }
        if (tt === 1 && videoTrackNum < 0) {
          videoTrackNum = tn;
          codecId = cid;
          codecPrivate = cp;
          width = vw;
          height = vh;
        }
      }
      p = elemEnd;
    }
  };

  const parseBlockPayload = (
    start: number,
    end: number,
    clusterTimeTicks: number,
    forceKeyframe?: boolean,
  ) => {
    if (videoTrackNum < 0) return;
    const trk = readVintSize(buf, start, end);
    if (!trk || trk.size !== videoTrackNum) return;
    const hdrEnd = start + trk.len + 3;
    if (hdrEnd >= end) return;
    const relTime = new DataView(buf.buffer, buf.byteOffset + start + trk.len, 2).getInt16(0, false);
    const flags = buf[start + trk.len + 2];
    const lacing = (flags >> 1) & 0x03;
    // Skip laced blocks (rare for video; WebM video frames are unlaced)
    if (lacing !== 0) return;
    const keyframe = forceKeyframe !== undefined ? forceKeyframe : (flags & 0x80) !== 0;
    const totalTicks = Math.max(0, clusterTimeTicks + relTime);
    const timestampUs = Math.round((totalTicks * timestampScaleNs) / 1000);
    chunks.push({
      timestampUs,
      keyframe,
      data: buf.subarray(hdrEnd, end),
    });
  };

  const parseCluster = (start: number, end: number): number => {
    let clusterTime = 0;
    let p = start;
    while (p < end) {
      const id = readElementId(buf, p, end);
      if (!id) break;
      // If cluster had unknown size, stop when we hit the next top-level Segment child (e.g. next Cluster or Cues)
      if (id.id === ID_CLUSTER || id.id === 0x1c53bb6b || id.id === 0x1254c367) {
        return p;
      }
      p += id.len;
      const sz = readVintSize(buf, p, end);
      if (!sz) break;
      p += sz.len;
      const elemEnd = sz.unknown ? end : Math.min(end, p + sz.size);

      if (id.id === ID_CLUSTER_TIME) {
        clusterTime = readUint(buf, p, elemEnd - p);
      } else if (id.id === ID_SIMPLE_BLOCK) {
        parseBlockPayload(p, elemEnd, clusterTime);
      } else if (id.id === ID_BLOCK_GROUP) {
        let blockStart = -1;
        let blockEnd = -1;
        let hasRef = false;
        let q = p;
        while (q < elemEnd) {
          const bid = readElementId(buf, q, elemEnd);
          if (!bid) break;
          q += bid.len;
          const bsz = readVintSize(buf, q, elemEnd);
          if (!bsz) break;
          q += bsz.len;
          const be = bsz.unknown ? elemEnd : Math.min(elemEnd, q + bsz.size);
          if (bid.id === ID_BLOCK) {
            blockStart = q;
            blockEnd = be;
          } else if (bid.id === ID_REFERENCE_BLOCK) {
            hasRef = true;
          }
          q = be;
        }
        if (blockStart >= 0) parseBlockPayload(blockStart, blockEnd, clusterTime, !hasRef);
      }
      p = elemEnd;
    }
    return p;
  };

  // Walk top-level elements (EBML + Segment)
  let pos = 0;
  while (pos < total) {
    const id = readElementId(buf, pos, total);
    if (!id) break;
    pos += id.len;
    const sz = readVintSize(buf, pos, total);
    if (!sz) break;
    pos += sz.len;
    const elemEnd = sz.unknown ? total : Math.min(total, pos + sz.size);

    if (id.id === ID_SEGMENT) {
      let sp = pos;
      while (sp < elemEnd) {
        const sid = readElementId(buf, sp, elemEnd);
        if (!sid) break;
        sp += sid.len;
        const ssz = readVintSize(buf, sp, elemEnd);
        if (!ssz) break;
        sp += ssz.len;
        const se = ssz.unknown ? elemEnd : Math.min(elemEnd, sp + ssz.size);
        if (sid.id === ID_INFO) {
          parseInfo(sp, se);
          sp = se;
        } else if (sid.id === ID_TRACKS) {
          parseTracks(sp, se);
          sp = se;
        } else if (sid.id === ID_CLUSTER) {
          sp = ssz.unknown ? parseCluster(sp, elemEnd) : (parseCluster(sp, se), se);
        } else {
          sp = se;
        }
      }
    }
    pos = elemEnd;
  }

  const webcodecsCandidates = codecCandidatesFor(codecId);
  if (videoTrackNum < 0 || webcodecsCandidates.length === 0 || chunks.length === 0) return null;

  // Ensure chunks start at a keyframe (required by VideoDecoder)
  const firstKey = chunks.findIndex((c) => c.keyframe);
  if (firstKey < 0) return null;
  const validChunks = firstKey === 0 ? chunks : chunks.slice(firstKey);

  let durationSec = rawDuration > 0 ? (rawDuration * timestampScaleNs) / 1e9 : 0;
  if (!(durationSec > 0) && validChunks.length > 0) {
    const lastUs = validChunks[validChunks.length - 1].timestampUs;
    const stepUs =
      validChunks.length > 1
        ? (lastUs - validChunks[0].timestampUs) / (validChunks.length - 1)
        : 500_000;
    durationSec = Math.max(0.1, (lastUs + stepUs) / 1e6);
  }

  return {
    codecId,
    webcodecsCandidates,
    width,
    height,
    durationSec,
    ...(codecPrivate ? { codecPrivate } : {}),
    chunks: validChunks,
  };
}
