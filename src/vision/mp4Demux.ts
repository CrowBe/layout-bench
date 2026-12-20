/**
 * Lightweight, zero-dependency ISO-BMFF (MP4 / MOV) video track demuxer for WebCodecs.
 *
 * Parses standard phone & ffmpeg MP4/MOV files (H.264 avc1/avcC, H.265 hvc1/hev1/hvcC,
 * VP9 vp09/vpcC, AV1 av01/av1C) including QuickTime/iOS rotation matrices from `tkhd`
 * so portrait phone recordings decode upright through `VideoDecoder`.
 */

export interface MP4Chunk {
  /** Presentation timestamp in microseconds. */
  timestampUs: number;
  /** Decode duration in microseconds. */
  durationUs: number;
  keyframe: boolean;
  data: Uint8Array;
}

export interface MP4DemuxResult {
  /** WebCodecs codec string, e.g. "avc1.640028", "hvc1.1.6.L93.B0", "vp09.00.40.08". */
  codec: string;
  /** Codec-specific extradata (`avcC`, `hvcC`, `vpcC`, `av1C`) passed as VideoDecoderConfig.description. */
  description?: Uint8Array;
  width: number;
  height: number;
  /** Clockwise display rotation in degrees (0, 90, 180, 270) extracted from tkhd matrix. */
  rotationDeg: 0 | 90 | 180 | 270;
  durationSec: number;
  chunks: MP4Chunk[];
}

interface Box {
  type: string;
  start: number;
  dataStart: number;
  end: number;
}

function readFourCC(buf: Uint8Array, pos: number): string {
  return String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
}

function iterBoxes(buf: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(buf, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = view.getUint32(pos + 8, false);
      const lo = view.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findBox(buf: Uint8Array, start: number, end: number, type: string): Box | null {
  for (const b of iterBoxes(buf, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

/** Parse clockwise rotation (0 | 90 | 180 | 270) from the 3×3 tkhd fixed-point matrix. */
function parseTkhdRotation(view: DataView, matrixPos: number): 0 | 90 | 180 | 270 {
  // 16.16 fixed-point entries: [a, b, u, c, d, v, x, y, w]
  const a = view.getInt32(matrixPos, false) / 65536;
  const b = view.getInt32(matrixPos + 4, false) / 65536;
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  const norm = ((deg % 360) + 360) % 360;
  if (norm >= 45 && norm < 135) return 90;
  if (norm >= 135 && norm < 225) return 180;
  if (norm >= 225 && norm < 315) return 270;
  return 0;
}

/** Build WebCodecs codec string from HEVC `hvcC` configuration box. */
function parseHvcCCodec(prefix: "hvc1" | "hev1", payload: Uint8Array): string {
  if (payload.length < 13) return `${prefix}.1.6.L93.B0`;
  const b1 = payload[1];
  const space = (b1 >> 6) & 0x03;
  const tier = (b1 >> 5) & 0x01;
  const profileIdc = b1 & 0x1f;
  const spaceStr = ["", "A", "B", "C"][space] ?? "";
  // Profile compatibility flags are reversed bit-order hex in ISO/IEC 14496-15
  let compat = (payload[2] << 24) | (payload[3] << 16) | (payload[4] << 8) | payload[5];
  let rev = 0;
  for (let i = 0; i < 32; i++) {
    rev = (rev << 1) | (compat & 1);
    compat >>>= 1;
  }
  const compatHex = (rev >>> 0).toString(16);
  const tierChar = tier ? "H" : "L";
  const levelIdc = payload[12];
  const constraints: string[] = [];
  for (let i = 6; i < 12; i++) constraints.push(hex2(payload[i]));
  while (constraints.length > 1 && constraints[constraints.length - 1] === "00") constraints.pop();
  return `${prefix}.${spaceStr}${profileIdc}.${compatHex}.${tierChar}${levelIdc}.${constraints.join(".")}`;
}

/**
 * Demux an ISO-BMFF MP4 or QuickTime MOV buffer into WebCodecs-ready encoded video chunks.
 * Returns null if the buffer is not an MP4/MOV or has no supported video track.
 */
export function demuxMP4(buffer: ArrayBuffer | Uint8Array): MP4DemuxResult | null {
  const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (buf.length < 16) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Check for `ftyp` (or `moov`/`mdat` in raw MOV)
  const topBoxes = iterBoxes(buf, 0, buf.length);
  const hasFtyp = topBoxes.some((b) => b.type === "ftyp");
  const moov = topBoxes.find((b) => b.type === "moov");
  if (!moov || (!hasFtyp && !topBoxes.some((b) => b.type === "mdat"))) return null;

  for (const trak of iterBoxes(buf, moov.dataStart, moov.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = findBox(buf, trak.dataStart, trak.end, "tkhd");
    const mdia = findBox(buf, trak.dataStart, trak.end, "mdia");
    if (!mdia) continue;

    const hdlr = findBox(buf, mdia.dataStart, mdia.end, "hdlr");
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handlerType = readFourCC(buf, hdlr.dataStart + 8);
    if (handlerType !== "vide") continue;

    // Track rotation from tkhd
    let rotationDeg: 0 | 90 | 180 | 270 = 0;
    if (tkhd && tkhd.dataStart + 4 <= tkhd.end) {
      const ver = buf[tkhd.dataStart];
      const matrixOff = tkhd.dataStart + (ver === 1 ? 52 : 40);
      if (matrixOff + 36 <= tkhd.end) rotationDeg = parseTkhdRotation(view, matrixOff);
    }

    // Media timescale & duration from mdhd
    const mdhd = findBox(buf, mdia.dataStart, mdia.end, "mdhd");
    if (!mdhd || mdhd.dataStart + 24 > mdhd.end) continue;
    const mdVer = buf[mdhd.dataStart];
    const timescale = mdVer === 1
      ? view.getUint32(mdhd.dataStart + 20, false)
      : view.getUint32(mdhd.dataStart + 12, false);
    const rawDuration = mdVer === 1
      ? view.getUint32(mdhd.dataStart + 24, false) * 4294967296 + view.getUint32(mdhd.dataStart + 28, false)
      : view.getUint32(mdhd.dataStart + 16, false);
    if (!(timescale > 0)) continue;

    const minf = findBox(buf, mdia.dataStart, mdia.end, "minf");
    if (!minf) continue;
    const stbl = findBox(buf, minf.dataStart, minf.end, "stbl");
    if (!stbl) continue;

    const stsd = findBox(buf, stbl.dataStart, stbl.end, "stsd");
    const stts = findBox(buf, stbl.dataStart, stbl.end, "stts");
    const ctts = findBox(buf, stbl.dataStart, stbl.end, "ctts");
    const stss = findBox(buf, stbl.dataStart, stbl.end, "stss");
    const stsc = findBox(buf, stbl.dataStart, stbl.end, "stsc");
    const stsz = findBox(buf, stbl.dataStart, stbl.end, "stsz");
    const stco = findBox(buf, stbl.dataStart, stbl.end, "stco");
    const co64 = findBox(buf, stbl.dataStart, stbl.end, "co64");

    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

    // Parse stsd sample entry (width, height, codec string & extradata)
    if (stsd.dataStart + 8 > stsd.end) continue;
    const entries = iterBoxes(buf, stsd.dataStart + 8, stsd.end);
    const entry = entries[0];
    if (!entry || entry.dataStart + 78 > entry.end) continue;

    const width = view.getUint16(entry.dataStart + 24, false);
    const height = view.getUint16(entry.dataStart + 26, false);
    const childBoxes = iterBoxes(buf, entry.dataStart + 78, entry.end);

    let codec = "";
    let description: Uint8Array | undefined;
    if (entry.type === "avc1" || entry.type === "avc3") {
      const avcC = childBoxes.find((b) => b.type === "avcC");
      if (!avcC || avcC.dataStart + 4 > avcC.end) continue;
      description = buf.subarray(avcC.dataStart, avcC.end);
      codec = `${entry.type}.${hex2(description[1])}${hex2(description[2])}${hex2(description[3])}`;
    } else if (entry.type === "hvc1" || entry.type === "hev1") {
      const hvcC = childBoxes.find((b) => b.type === "hvcC");
      if (!hvcC || hvcC.dataStart + 13 > hvcC.end) continue;
      description = buf.subarray(hvcC.dataStart, hvcC.end);
      codec = parseHvcCCodec(entry.type, description);
    } else if (entry.type === "vp09") {
      const vpcC = childBoxes.find((b) => b.type === "vpcC");
      if (vpcC && vpcC.dataStart + 7 <= vpcC.end) {
        const profile = buf[vpcC.dataStart + 4];
        const level = buf[vpcC.dataStart + 5];
        const bitDepth = (buf[vpcC.dataStart + 6] >> 4) & 0x0f;
        codec = `vp09.${String(profile).padStart(2, "0")}.${String(level).padStart(2, "0")}.${String(bitDepth || 8).padStart(2, "0")}`;
      } else {
        codec = "vp09.00.40.08";
      }
    } else if (entry.type === "av01") {
      const av1C = childBoxes.find((b) => b.type === "av1C");
      if (av1C && av1C.dataStart + 4 <= av1C.end) {
        const profile = (buf[av1C.dataStart + 1] >> 5) & 0x07;
        const level = buf[av1C.dataStart + 1] & 0x1f;
        const tier = (buf[av1C.dataStart + 2] >> 7) ? "H" : "M";
        const highBit = (buf[av1C.dataStart + 2] >> 6) & 1;
        const bitDepth = highBit ? 10 : 8;
        codec = `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(bitDepth).padStart(2, "0")}`;
      } else {
        codec = "av01.0.08M.08";
      }
    } else {
      continue;
    }

    // Parse sample sizes (stsz)
    const sampleSizeConst = view.getUint32(stsz.dataStart + 4, false);
    const sampleCount = view.getUint32(stsz.dataStart + 8, false);
    if (sampleCount === 0) continue;
    const sampleSizes = new Uint32Array(sampleCount);
    if (sampleSizeConst > 0) {
      sampleSizes.fill(sampleSizeConst);
    } else {
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = view.getUint32(stsz.dataStart + 12 + i * 4, false);
      }
    }

    // Parse decode timestamps & durations (stts)
    const sttsCount = view.getUint32(stts.dataStart + 4, false);
    const dtsTicks = new Float64Array(sampleCount);
    const durTicks = new Float64Array(sampleCount);
    let sIdx = 0;
    let curDts = 0;
    for (let i = 0; i < sttsCount && sIdx < sampleCount; i++) {
      const cnt = view.getUint32(stts.dataStart + 8 + i * 8, false);
      const delta = view.getUint32(stts.dataStart + 12 + i * 8, false);
      for (let k = 0; k < cnt && sIdx < sampleCount; k++) {
        dtsTicks[sIdx] = curDts;
        durTicks[sIdx] = delta;
        curDts += delta;
        sIdx++;
      }
    }

    // Parse composition time offsets (ctts) for B-frame reordering
    const ptsTicks = new Float64Array(dtsTicks);
    if (ctts && ctts.dataStart + 8 <= ctts.end) {
      const cttsVer = buf[ctts.dataStart];
      const cttsCount = view.getUint32(ctts.dataStart + 4, false);
      let cIdx = 0;
      for (let i = 0; i < cttsCount && cIdx < sampleCount; i++) {
        const cnt = view.getUint32(ctts.dataStart + 8 + i * 8, false);
        const offset = cttsVer === 1
          ? view.getInt32(ctts.dataStart + 12 + i * 8, false)
          : view.getUint32(ctts.dataStart + 12 + i * 8, false);
        for (let k = 0; k < cnt && cIdx < sampleCount; k++) {
          ptsTicks[cIdx] = dtsTicks[cIdx] + offset;
          cIdx++;
        }
      }
    }

    // Shift PTS so first presentation timestamp starts cleanly at 0 (normalizes H.264 B-frame ctts delay)
    let minPts = Infinity;
    for (let i = 0; i < sampleCount; i++) if (ptsTicks[i] < minPts) minPts = ptsTicks[i];
    if (Number.isFinite(minPts) && minPts !== 0) {
      for (let i = 0; i < sampleCount; i++) ptsTicks[i] -= minPts;
    }

    // Parse sync samples / keyframes (stss). Absence of stss means every sample is a keyframe.
    const syncSet = new Set<number>();
    const allKeyframes = !stss;
    if (stss && stss.dataStart + 8 <= stss.end) {
      const stssCount = view.getUint32(stss.dataStart + 4, false);
      for (let i = 0; i < stssCount; i++) {
        syncSet.add(view.getUint32(stss.dataStart + 8 + i * 4, false) - 1); // 1-based -> 0-based
      }
    }

    // Parse chunk offsets (stco / co64)
    const chunkOffsets: number[] = [];
    if (stco) {
      const n = view.getUint32(stco.dataStart + 4, false);
      for (let i = 0; i < n; i++) chunkOffsets.push(view.getUint32(stco.dataStart + 8 + i * 4, false));
    } else if (co64) {
      const n = view.getUint32(co64.dataStart + 4, false);
      for (let i = 0; i < n; i++) {
        const hi = view.getUint32(co64.dataStart + 8 + i * 8, false);
        const lo = view.getUint32(co64.dataStart + 12 + i * 8, false);
        chunkOffsets.push(hi * 4294967296 + lo);
      }
    }

    // Parse sample-to-chunk runs (stsc) and materialize MP4Chunk[] in decode order
    const stscCount = view.getUint32(stsc.dataStart + 4, false);
    const runs: { firstChunk: number; samplesPerChunk: number }[] = [];
    for (let i = 0; i < stscCount; i++) {
      runs.push({
        firstChunk: view.getUint32(stsc.dataStart + 8 + i * 12, false) - 1, // 0-based
        samplesPerChunk: view.getUint32(stsc.dataStart + 12 + i * 12, false),
      });
    }

    const chunks: MP4Chunk[] = [];
    let sampleIdx = 0;
    for (let r = 0; r < runs.length && sampleIdx < sampleCount; r++) {
      const startChunk = runs[r].firstChunk;
      const endChunk = r + 1 < runs.length ? runs[r + 1].firstChunk : chunkOffsets.length;
      const perChunk = runs[r].samplesPerChunk;
      for (let c = startChunk; c < endChunk && c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
        let byteOff = chunkOffsets[c];
        for (let s = 0; s < perChunk && sampleIdx < sampleCount; s++) {
          const sz = sampleSizes[sampleIdx];
          if (byteOff + sz <= buf.length) {
            chunks.push({
              timestampUs: Math.round((ptsTicks[sampleIdx] / timescale) * 1e6),
              durationUs: Math.max(1, Math.round((durTicks[sampleIdx] / timescale) * 1e6)),
              keyframe: allKeyframes || syncSet.has(sampleIdx),
              data: buf.subarray(byteOff, byteOff + sz),
            });
          }
          byteOff += sz;
          sampleIdx++;
        }
      }
    }

    if (chunks.length === 0) continue;
    const firstKey = chunks.findIndex((c) => c.keyframe);
    if (firstKey < 0) continue;
    const validChunks = firstKey === 0 ? chunks : chunks.slice(firstKey);
    const durationSec = rawDuration > 0 ? rawDuration / timescale : curDts / timescale;

    return {
      codec,
      ...(description ? { description } : {}),
      width,
      height,
      rotationDeg,
      durationSec: Math.max(0.1, durationSec),
      chunks: validChunks,
    };
  }

  return null;
}
