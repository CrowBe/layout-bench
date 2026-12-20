/**
 * Public-dataset fixture fetcher & real-video walkthrough builder for E2E verification.
 *
 * Downloads directly from two public datasets (cached under `.cache/arkit-41069043/`):
 *   1. Apple ARKitScenes Validation scene `41069043` (real iPad Pro handheld bedroom scan):
 *      - `41069043_3dod_mesh.ply`        (LiDAR ground-truth 3D room mesh in metres)
 *      - `41069043_3dod_annotation.json` (LiDAR 3D object annotations & room axes)
 *      - `lowres_wide.traj`              (per-frame 6-DOF metric camera poses)
 *      - `ultrawide_intrinsics.zip`      (per-frame camera intrinsics)
 *      - `ultrawide.zip`                 (only 10 real PNG frames fetched via HTTP Range requests!)
 *   2. NYU VSI-Bench (`nyu-visionx/VSI-Bench/test.jsonl`) room-size ground truth for `41069043`.
 *
 * Computes the ground-truth main bedroom dimensions directly from the LiDAR mesh, composites
 * metric-exact 210 × 297 mm A4 reference sheets onto the ground-truth wall planes of the real
 * handheld frames using Apple's exact camera poses & intrinsics, and encodes a browser-playable
 * `.webm` room walkthrough video via `ffmpeg`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = resolve(here, "..", ".cache", "arkit-41069043");
const ARKIT_BASE =
  "https://docs-assets.developer.apple.com/ml-research/datasets/arkitscenes/v1/raw/Validation/41069043";
const VSI_BENCH_URL =
  "https://huggingface.co/datasets/nyu-visionx/VSI-Bench/resolve/main/test.jsonl";

// Real consecutive ultrawide frames looking at Wall W0 (window wall) and Wall W1 (door wall)
const W0_TIMESTAMPS = ["2894.823", "2894.923", "2895.023", "2895.123", "2895.223"];
const W1_TIMESTAMPS = ["2875.323", "2875.423", "2875.523", "2875.623", "2875.723"];
const SCALE = 2; // upscale 480×640 upright ultrawide to 960×1280 for crisp subpixel A4 edges
const A4_SHORT = 0.21;
const A4_LONG = 0.297;

async function fetchBuffer(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function cachedFile(filename, url) {
  const path = join(CACHE_DIR, filename);
  if (!existsSync(path)) {
    const buf = await fetchBuffer(url);
    writeFileSync(path, buf);
  }
  return path;
}

/** Parse ZIP Central Directory entries from a buffer. */
function parseCentralDirectory(cd) {
  const entries = new Map();
  let pos = 0;
  while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
    const compMethod = cd.readUInt16LE(pos + 10);
    const compSize = cd.readUInt32LE(pos + 20);
    const uncompSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const localOff = cd.readUInt32LE(pos + 42);
    const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    entries.set(name, { compMethod, compSize, uncompSize, localOff });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Extract all entries from a small local ZIP buffer. */
function readLocalZip(zipBuf) {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ZIP EOCD not found");
  const cdSize = zipBuf.readUInt32LE(eocd + 12);
  const cdOffset = zipBuf.readUInt32LE(eocd + 16);
  const entries = parseCentralDirectory(zipBuf.subarray(cdOffset, cdOffset + cdSize));
  const out = new Map();
  for (const [name, info] of entries) {
    if (name.endsWith("/")) continue;
    const ln = zipBuf.readUInt16LE(info.localOff + 26);
    const le = zipBuf.readUInt16LE(info.localOff + 28);
    const payload = zipBuf.subarray(
      info.localOff + 30 + ln + le,
      info.localOff + 30 + ln + le + info.compSize,
    );
    out.set(name, info.compMethod === 8 ? inflateRawSync(payload) : payload);
  }
  return out;
}

/** Fetch specific entries from a remote S3 ZIP via HTTP Range requests (avoids downloading 405 MB). */
async function fetchZipEntriesViaRange(zipUrl, targetTimestamps, outDir) {
  const missing = targetTimestamps.filter((ts) => !existsSync(join(outDir, `${ts}.png`)));
  if (missing.length === 0) return;

  const head = await fetch(zipUrl, { method: "HEAD" });
  if (!head.ok) throw new Error(`HEAD ${zipUrl} failed (${head.status})`);
  const totalSize = Number(head.headers.get("content-length"));
  const tail = Math.min(totalSize, 262144);
  const tailBuf = await fetchBuffer(zipUrl, {
    Range: `bytes=${totalSize - tail}-${totalSize - 1}`,
  });

  let eocd = -1;
  for (let i = tailBuf.length - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Remote ZIP EOCD not found");
  const cdSize = tailBuf.readUInt32LE(eocd + 12);
  const cdOffset = tailBuf.readUInt32LE(eocd + 16);
  const cdBuf = await fetchBuffer(zipUrl, {
    Range: `bytes=${cdOffset}-${cdOffset + cdSize - 1}`,
  });
  const entries = parseCentralDirectory(cdBuf);

  for (const ts of missing) {
    const match = [...entries.keys()].find((k) => k.includes(ts) && k.endsWith(".png"));
    if (!match) throw new Error(`Frame ${ts} not found in remote ultrawide.zip`);
    const info = entries.get(match);
    const chunk = await fetchBuffer(zipUrl, {
      Range: `bytes=${info.localOff}-${info.localOff + 30 + 256 + info.compSize - 1}`,
    });
    const ln = chunk.readUInt16LE(26);
    const le = chunk.readUInt16LE(28);
    const payload = chunk.subarray(30 + ln + le, 30 + ln + le + info.compSize);
    const raw = info.compMethod === 8 ? inflateRawSync(payload) : payload;
    writeFileSync(join(outDir, `${ts}.png`), raw);
  }
}

function rodrigues(rx, ry, rz) {
  const th = Math.hypot(rx, ry, rz);
  if (th < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const kx = rx / th;
  const ky = ry / th;
  const kz = rz / th;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const v = 1 - c;
  return [
    [c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s],
    [ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s],
    [kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v],
  ];
}

/** Extract exact LiDAR floor/ceiling heights and main bedroom wall planes from mesh.ply. */
function extractLidarGroundTruth(meshPath, annPath) {
  const ann = JSON.parse(readFileSync(annPath, "utf8"));
  const rotAx = ann.data[0].segments.obbAligned.normalizedAxes;
  const un = Math.hypot(rotAx[0], rotAx[1]);
  const u = [rotAx[0] / un, rotAx[1] / un];
  const v = [-u[1], u[0]];

  const buf = readFileSync(meshPath);
  const endMarker = Buffer.from("end_header\n");
  const headerEnd = buf.indexOf(endMarker);
  const header = buf.subarray(0, headerEnd).toString("ascii");
  const vertMatch = /element vertex (\d+)/.exec(header);
  const nVerts = Number(vertMatch[1]);
  const dataOff = headerEnd + endMarker.length;

  const zHist = new Map();
  const uHist = new Map();
  const vHist = new Map();
  const bump = (map, val) => {
    const k = Math.round(val * 100); // 1 cm bins
    map.set(k, (map.get(k) ?? 0) + 1);
  };

  for (let i = 0; i < nVerts; i += 2) {
    const off = dataOff + i * 16;
    const x = buf.readFloatLE(off);
    const y = buf.readFloatLE(off + 4);
    const z = buf.readFloatLE(off + 8);
    bump(zHist, z);
    if (z >= -0.1 && z <= 1.15) {
      bump(uHist, x * u[0] + y * u[1]);
      bump(vHist, x * v[0] + y * v[1]);
    }
  }

  const peakIn = (map, loCm, hiCm) => {
    let bestK = 0;
    let bestC = -1;
    for (const [k, c] of map) {
      if (k >= loCm && k <= hiCm && c > bestC) {
        bestC = c;
        bestK = k;
      }
    }
    return bestK / 100;
  };

  const zFloor = peakIn(zHist, -120, -40);
  const zCeil = peakIn(zHist, 100, 180);
  const uMin = peakIn(uHist, -230, -160);
  const uMax = peakIn(uHist, 100, 160);
  const vMin = peakIn(vHist, -350, -280);
  const vMax = peakIn(vHist, 20, 70);

  return {
    u,
    v,
    zFloor,
    zCeil,
    uMin,
    uMax,
    vMin,
    vMax,
    wall0LengthM: Number((uMax - uMin).toFixed(3)),
    wall1LengthM: Number((vMax - vMin).toFixed(3)),
    ceilingHeightM: Number((zCeil - zFloor).toFixed(3)),
    mainBedroomAreaM2: Number(((uMax - uMin) * (vMax - vMin)).toFixed(2)),
    objects: ann.data.map((o) => ({
      label: o.label,
      sizeM: o.segments.obbAligned.axesLengths.map((x) => Number(x.toFixed(3))),
    })),
  };
}

/**
 * Ensure the public ARKitScenes `41069043` walkthrough video and LiDAR ground-truth metadata
 * are ready under `.cache/arkit-41069043/`. Uses the given Playwright page's Canvas2D to rotate
 * real ARKitScenes PNGs upright and composite exact pose-projected A4 sheets before encoding
 * `walkthrough.webm` via `ffmpeg`.
 */
export async function ensureArkitFixture(page) {
  mkdirSync(CACHE_DIR, { recursive: true });
  const rawDir = join(CACHE_DIR, "raw_frames");
  const compDir = join(CACHE_DIR, "comp_frames");
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(compDir, { recursive: true });

  const metaPath = join(CACHE_DIR, "fixture-meta.json");
  const videoPath = join(CACHE_DIR, "walkthrough.webm");
  const mp4Path = join(CACHE_DIR, "walkthrough.mp4");
  if (existsSync(metaPath) && existsSync(videoPath) && existsSync(mp4Path)) {
    return JSON.parse(readFileSync(metaPath, "utf8"));
  }

  // 1. Fetch public ARKitScenes metadata, LiDAR mesh, trajectory, intrinsics, and VSI-Bench record
  const [annPath, trajPath, intrPath, meshPath] = await Promise.all([
    cachedFile("annotation.json", `${ARKIT_BASE}/41069043_3dod_annotation.json`),
    cachedFile("lowres_wide.traj", `${ARKIT_BASE}/lowres_wide.traj`),
    cachedFile("ultrawide_intrinsics.zip", `${ARKIT_BASE}/ultrawide_intrinsics.zip`),
    cachedFile("mesh.ply", `${ARKIT_BASE}/41069043_3dod_mesh.ply`),
  ]);

  let vsiBenchAreaM2 = null;
  const vsiCache = join(CACHE_DIR, "vsi-41069043.json");
  if (existsSync(vsiCache)) {
    vsiBenchAreaM2 = JSON.parse(readFileSync(vsiCache, "utf8")).groundTruthM2;
  } else {
    try {
      const vsiText = (await fetchBuffer(VSI_BENCH_URL)).toString("utf8");
      const line = vsiText
        .split("\n")
        .find((l) => l.includes('"41069043"') && l.includes('"room_size_estimation"'));
      if (line) {
        const rec = JSON.parse(line);
        vsiBenchAreaM2 = Number(rec.ground_truth);
        writeFileSync(vsiCache, JSON.stringify({ id: rec.id, scene: rec.scene_name, groundTruthM2: vsiBenchAreaM2 }, null, 2));
      }
    } catch {
      // Optional cross-reference if HF is momentarily unreachable
    }
  }

  // 2. Fetch ONLY the 10 real iPad Pro ultrawide PNG frames via HTTP Range requests
  const allTimestamps = [...W0_TIMESTAMPS, ...W1_TIMESTAMPS];
  await fetchZipEntriesViaRange(`${ARKIT_BASE}/ultrawide.zip`, allTimestamps, rawDir);

  // 3. Parse LiDAR ground truth, trajectory, and camera intrinsics
  const gt = extractLidarGroundTruth(meshPath, annPath);
  const uvzToWorld = (um, vm, zm) => [
    um * gt.u[0] + vm * gt.v[0],
    um * gt.u[1] + vm * gt.v[1],
    zm,
  ];

  const intrEntries = readLocalZip(readFileSync(intrPath));
  const intrMap = new Map();
  for (const [name, buf] of intrEntries) {
    if (!name.endsWith(".pincam")) continue;
    const ts = name.split("/").pop().replace("41069043_", "").replace(".pincam", "");
    intrMap.set(ts, buf.toString("ascii").trim().split(/\s+/).map(Number));
  }

  const trajLines = readFileSync(trajPath, "utf8")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 7)
    .map((p) => ({
      ts: Number(p[0]),
      R: rodrigues(Number(p[1]), Number(p[2]), Number(p[3])),
      t: [Number(p[4]), Number(p[5]), Number(p[6])],
    }));

  const getPose = (tsStr) => {
    const tVal = Number(tsStr);
    let best = trajLines[0];
    let bestD = Infinity;
    for (const tr of trajLines) {
      const d = Math.abs(tr.ts - tVal);
      if (d < bestD) { bestD = d; best = tr; }
    }
    return { R: best.R, t: best.t, K: intrMap.get(tsStr) };
  };

  const projUpright = (R, t, K, p) => {
    const xc = R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + t[0];
    const yc = R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + t[1];
    const zc = R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + t[2];
    const [, h, fx, fy, cx, cy] = K;
    const rx = (fx * xc) / zc + cx;
    const ry = (fy * yc) / zc + cy;
    // Rotate 90° clockwise from raw 640×480 to upright 480×640, scaled by SCALE -> 960×1280
    return { x: (h - 1 - ry) * SCALE, y: rx * SCALE };
  };

  // Metric-exact A4 sheet (210 × 297 mm) placed on each ground-truth wall plane:
  //   - Wall W0 (v = vMin): portrait A4 taped flat on the dark-brown wardrobe/wall section
  //   - Wall W1 (u = uMax): portrait A4 taped flat on the brown wooden entry door/wall section
  const w0A4World = [
    uvzToWorld(0.75, gt.vMin, 0.45),
    uvzToWorld(0.75 - A4_SHORT, gt.vMin, 0.45),
    uvzToWorld(0.75 - A4_SHORT, gt.vMin, 0.45 - A4_LONG),
    uvzToWorld(0.75, gt.vMin, 0.45 - A4_LONG),
  ];
  const w1A4World = [
    uvzToWorld(gt.uMax, -0.55, 0.45),
    uvzToWorld(gt.uMax, -0.55 - A4_SHORT, 0.45),
    uvzToWorld(gt.uMax, -0.55 - A4_SHORT, 0.45 - A4_LONG),
    uvzToWorld(gt.uMax, -0.55, 0.45 - A4_LONG),
  ];

  // 4. Composite exact pose-projected A4 sheets onto the real ARKitScenes frames using Chromium Canvas2D
  const frameSpecs = [];
  for (let i = 0; i < allTimestamps.length; i++) {
    const ts = allTimestamps[i];
    const wall = i < W0_TIMESTAMPS.length ? "W0" : "W1";
    const { R, t, K } = getPose(ts);
    const a4World = wall === "W0" ? w0A4World : w1A4World;
    const a4Quad = a4World.map((p) => projUpright(R, t, K, p));

    // Ground-truth wall endpoint & floor/ceiling projections in upright 960×1280 pixels
    const wallMarks =
      wall === "W0"
        ? {
            left: projUpright(R, t, K, uvzToWorld(gt.uMax, gt.vMin, 0.3)),
            right: projUpright(R, t, K, uvzToWorld(gt.uMin, gt.vMin, 0.3)),
            floor: projUpright(R, t, K, uvzToWorld((gt.uMin + gt.uMax) / 2, gt.vMin, gt.zFloor)),
            ceiling: projUpright(R, t, K, uvzToWorld((gt.uMin + gt.uMax) / 2, gt.vMin, gt.zCeil)),
          }
        : {
            left: projUpright(R, t, K, uvzToWorld(gt.uMax, gt.vMax, 0.3)),
            right: projUpright(R, t, K, uvzToWorld(gt.uMax, gt.vMin, 0.3)),
            floor: projUpright(R, t, K, uvzToWorld(gt.uMax, (gt.vMin + gt.vMax) / 2, gt.zFloor)),
            ceiling: projUpright(R, t, K, uvzToWorld(gt.uMax, (gt.vMin + gt.vMax) / 2, gt.zCeil)),
          };

    const rawBase64 = readFileSync(join(rawDir, `${ts}.png`)).toString("base64");
    const outBase64 = await page.evaluate(
      async ({ rawBase64, a4Quad, SCALE }) => {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = `data:image/png;base64,${rawBase64}`;
        });
        const outW = img.height * SCALE; // 480 * 2 = 960
        const outH = img.width * SCALE; // 640 * 2 = 1280
        const canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext("2d");
        // Rotate 90° clockwise upright
        ctx.save();
        ctx.translate(outW, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(img, 0, 0, outH, outW);
        ctx.restore();

        // Draw subtle drop shadow + crisp flat matte-white A4 sheet on the exact wall plane
        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.45)";
        ctx.shadowBlur = 4;
        ctx.fillStyle = "#f4f3ef";
        ctx.beginPath();
        ctx.moveTo(a4Quad[0].x, a4Quad[0].y);
        for (let k = 1; k < 4; k++) ctx.lineTo(a4Quad[k].x, a4Quad[k].y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        return canvas.toDataURL("image/png").split(",")[1];
      },
      { rawBase64, a4Quad, SCALE },
    );

    const frameFile = join(compDir, `frame_${String(i + 1).padStart(2, "0")}.png`);
    writeFileSync(frameFile, Buffer.from(outBase64, "base64"));
    frameSpecs.push({ index: i, ts, wall, a4Quad, wallMarks });
  }

  // 5. Encode the 10 real handheld frames into BOTH VP9 .webm and H.264 .mp4 (phone format)
  if (!existsSync(videoPath)) {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate", "2",
        "-i", join(compDir, "frame_%02d.png"),
        "-c:v", "libvpx-vp9",
        "-lossless", "0",
        "-crf", "18",
        "-b:v", "0",
        "-pix_fmt", "yuv420p",
        videoPath,
      ],
      { stdio: "ignore" },
    );
  }
  if (!existsSync(mp4Path)) {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate", "2",
        "-i", join(compDir, "frame_%02d.png"),
        "-c:v", "libx264",
        "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        mp4Path,
      ],
      { stdio: "ignore" },
    );
  }

  const meta = {
    source: {
      dataset: "Apple ARKitScenes (Validation) + NYU VSI-Bench",
      sceneId: "41069043",
      arkitUrl: `${ARKIT_BASE}/`,
      vsiBenchAreaM2,
    },
    videoPath,
    mp4Path,
    videoWidth: 960,
    videoHeight: 1280,
    groundTruth: {
      wall0LengthM: gt.wall0LengthM,
      wall1LengthM: gt.wall1LengthM,
      ceilingHeightM: gt.ceilingHeightM,
      mainBedroomAreaM2: gt.mainBedroomAreaM2,
      objects: gt.objects,
    },
    frames: frameSpecs,
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return meta;
}

/**
 * Second public ARKitScenes fixture: Validation scene `41069048` (real 7.1 m² bathroom
 * with bathtub, toilet, and sink). Fetches 3 real ultrawide frames via HTTP Range requests
 * spanning all 4 bathroom corners around ONE single portrait A4 sheet (210 × 297 mm) on the
 * bathroom floor, and encodes a real H.264 `.mp4` walkthrough video.
 */
export async function ensureArkitBathroomFixture(page) {
  const bathCache = resolve(here, "..", ".cache", "arkit-41069048");
  const bathBase =
    "https://docs-assets.developer.apple.com/ml-research/datasets/arkitscenes/v1/raw/Validation/41069048";
  mkdirSync(bathCache, { recursive: true });
  const rawDir = join(bathCache, "raw_frames");
  const compDir = join(bathCache, "comp_frames");
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(compDir, { recursive: true });

  const metaPath = join(bathCache, "fixture-meta.json");
  const mp4Path = join(bathCache, "bathroom-41069048.mp4");
  if (existsSync(metaPath) && existsSync(mp4Path)) {
    return JSON.parse(readFileSync(metaPath, "utf8"));
  }

  const cachedIn = async (name, url) => {
    const p = join(bathCache, name);
    if (!existsSync(p)) writeFileSync(p, await fetchBuffer(url));
    return p;
  };

  const [annPath, trajPath, intrPath, meshPath] = await Promise.all([
    cachedIn("annotation.json", `${bathBase}/41069048_3dod_annotation.json`),
    cachedIn("lowres_wide.traj", `${bathBase}/lowres_wide.traj`),
    cachedIn("ultrawide_intrinsics.zip", `${bathBase}/ultrawide_intrinsics.zip`),
    cachedIn("mesh.ply", `${bathBase}/41069048_3dod_mesh.ply`),
  ]);

  // Extract LiDAR ground-truth bathroom floor, ceiling, and wall planes from mesh.ply
  const ann = JSON.parse(readFileSync(annPath, "utf8"));
  const rotAx = ann.data[0].segments.obbAligned.normalizedAxes;
  const un = Math.hypot(rotAx[0], rotAx[1]);
  const u = [rotAx[0] / un, rotAx[1] / un];
  const v = [-u[1], u[0]];

  const buf = readFileSync(meshPath);
  const endMarker = Buffer.from("end_header\n");
  const headerEnd = buf.indexOf(endMarker);
  const header = buf.subarray(0, headerEnd).toString("ascii");
  const nVerts = Number(/element vertex (\d+)/.exec(header)[1]);
  const dataOff = headerEnd + endMarker.length;

  const zHist = new Map();
  const uHist = new Map();
  const vHist = new Map();
  const bump = (map, val) => {
    const k = Math.round(val * 100);
    map.set(k, (map.get(k) ?? 0) + 1);
  };
  for (let i = 0; i < nVerts; i += 2) {
    const off = dataOff + i * 16;
    const x = buf.readFloatLE(off);
    const y = buf.readFloatLE(off + 4);
    const z = buf.readFloatLE(off + 8);
    bump(zHist, z);
    if (z >= 0.0 && z <= 1.1) {
      bump(uHist, x * u[0] + y * u[1]);
      bump(vHist, x * v[0] + y * v[1]);
    }
  }
  const peakIn = (map, lo, hi) => {
    let bk = 0, bc = -1;
    for (const [k, c] of map) if (k >= lo && k <= hi && c > bc) { bc = c; bk = k; }
    return bk / 100;
  };
  const zFloor = peakIn(zHist, -120, -60);
  const zCeil = peakIn(zHist, 100, 160);
  const uMin = peakIn(uHist, -150, -90);
  const uMax = peakIn(uHist, 30, 90);
  const vMin = peakIn(vHist, -120, -60);
  const vMax = peakIn(vHist, 55, 90);

  const uvzToWorld = (um, vm, zm) => [um * u[0] + vm * v[0], um * u[1] + vm * v[1], zm];

  // 3 real ultrawide pan views covering all 4 bathroom floor corners around ONE floor A4 sheet:
  //   - 5029.603 sees C1 (uMin,vMin) and C2 (uMax,vMin)
  //   - 5034.703 sees C2 (uMax,vMin) and C3 (uMax,vMax)
  //   - 5013.603 sees C3 (uMax,vMax) and C4 (uMin,vMax)
  const viewSpecs = [
    { ts: "5029.603", visibleCorners: ["C1", "C2"] },
    { ts: "5034.703", visibleCorners: ["C2", "C3"] },
    { ts: "5013.603", visibleCorners: ["C3", "C4"] },
  ];
  await fetchZipEntriesViaRange(`${bathBase}/ultrawide.zip`, viewSpecs.map((s) => s.ts), rawDir);

  const intrEntries = readLocalZip(readFileSync(intrPath));
  const intrMap = new Map();
  for (const [name, fbuf] of intrEntries) {
    if (!name.endsWith(".pincam")) continue;
    const ts = name.split("/").pop().replace("41069048_", "").replace(".pincam", "");
    intrMap.set(ts, fbuf.toString("ascii").trim().split(/\s+/).map(Number));
  }
  const trajLines = readFileSync(trajPath, "utf8")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 7)
    .map((p) => ({
      ts: Number(p[0]),
      R: rodrigues(Number(p[1]), Number(p[2]), Number(p[3])),
      t: [Number(p[4]), Number(p[5]), Number(p[6])],
    }));
  const getPose = (tsStr) => {
    const tv = Number(tsStr);
    let best = trajLines[0], bd = Infinity;
    for (const tr of trajLines) {
      const d = Math.abs(tr.ts - tv);
      if (d < bd) { bd = d; best = tr; }
    }
    return { R: best.R, t: best.t, K: intrMap.get(tsStr) };
  };

  // Keep raw 640×480 landscape coordinates scaled 2× -> 1280×960 (no rotation needed for floor homography!)
  const BSCALE = 2;
  const projRawScaled = (R, t, K, p) => {
    const xc = R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + t[0];
    const yc = R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + t[1];
    const zc = R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + t[2];
    const [, , fx, fy, cx, cy] = K;
    return { x: ((fx * xc) / zc + cx) * BSCALE, y: ((fy * yc) / zc + cy) * BSCALE };
  };

  const cornersWorld = {
    C1: uvzToWorld(uMin, vMin, zFloor),
    C2: uvzToWorld(uMax, vMin, zFloor),
    C3: uvzToWorld(uMax, vMax, zFloor),
    C4: uvzToWorld(uMin, vMax, zFloor),
  };
  // Single portrait A4 sheet flat in the middle of the real bathroom floor
  const a4FloorWorld = [
    uvzToWorld(-0.30, -0.35, zFloor),
    uvzToWorld(-0.30 + A4_SHORT, -0.35, zFloor),
    uvzToWorld(-0.30 + A4_SHORT, -0.35 + A4_LONG, zFloor),
    uvzToWorld(-0.30, -0.35 + A4_LONG, zFloor),
  ];
  const toiletCentroid = ann.data.find((o) => o.label === "toilet")?.segments.obbAligned.centroid;

  const frames = [];
  for (let i = 0; i < viewSpecs.length; i++) {
    const spec = viewSpecs[i];
    const { R, t, K } = getPose(spec.ts);
    const a4Quad = a4FloorWorld.map((p) => projRawScaled(R, t, K, p));
    const cornerPixels = {};
    for (const lbl of spec.visibleCorners) {
      cornerPixels[lbl] = projRawScaled(R, t, K, cornersWorld[lbl]);
    }
    const toiletPixel =
      i === 1 && toiletCentroid
        ? projRawScaled(R, t, K, [toiletCentroid[0], toiletCentroid[1], zFloor])
        : null;

    const rawBase64 = readFileSync(join(rawDir, `${spec.ts}.png`)).toString("base64");
    const outBase64 = await page.evaluate(
      async ({ rawBase64, a4Quad, BSCALE }) => {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = `data:image/png;base64,${rawBase64}`;
        });
        const outW = img.width * BSCALE;
        const outH = img.height * BSCALE;
        const canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, outW, outH);
        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.5)";
        ctx.shadowBlur = 5;
        ctx.fillStyle = "#f4f3ef";
        ctx.beginPath();
        ctx.moveTo(a4Quad[0].x, a4Quad[0].y);
        for (let k = 1; k < 4; k++) ctx.lineTo(a4Quad[k].x, a4Quad[k].y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        return canvas.toDataURL("image/png").split(",")[1];
      },
      { rawBase64, a4Quad, BSCALE },
    );
    writeFileSync(join(compDir, `frame_${String(i + 1).padStart(2, "0")}.png`), Buffer.from(outBase64, "base64"));
    frames.push({ index: i, ts: spec.ts, visibleCorners: spec.visibleCorners, a4Quad, cornerPixels, toiletPixel });
  }

  // Encode 3-frame H.264 MP4 (1 fps -> 3s clip, every frame is a distinct pan view)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", "1",
      "-i", join(compDir, "frame_%02d.png"),
      "-c:v", "libx264",
      "-crf", "16",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      mp4Path,
    ],
    { stdio: "ignore" },
  );

  const meta = {
    source: {
      dataset: "Apple ARKitScenes (Validation) Bathroom",
      sceneId: "41069048",
      arkitUrl: `${bathBase}/`,
    },
    mp4Path,
    videoWidth: 1280,
    videoHeight: 960,
    groundTruth: {
      widthM: Number((uMax - uMin).toFixed(3)),
      depthM: Number((vMax - vMin).toFixed(3)),
      ceilingHeightM: Number((zCeil - zFloor).toFixed(3)),
      areaM2: Number(((uMax - uMin) * (vMax - vMin)).toFixed(2)),
    },
    frames,
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return meta;
}
