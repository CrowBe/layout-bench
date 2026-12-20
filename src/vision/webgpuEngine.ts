/**
 * WebGPU Compute Shader acceleration for frame preprocessing and sharpness scoring.
 *
 * Runs RGBA -> luminance conversion and discrete Laplacian focus-variance accumulation
 * directly on the GPU via WGSL compute shaders (`workgroup_size(16, 16)`), paired with
 * the multi-worker pool for quadrilateral contour & sub-pixel refinement.
 *
 * Gracefully probes `navigator.gpu` and returns null when WebGPU is unavailable
 * (e.g., headless SwiftShader or browsers without WebGPU), allowing seamless fallback.
 */

import type { RawImage } from "./a4Detect";

/** WGSL compute shader: converts packed RGBA8 u32 pixels to luminance and accumulates Laplacian energy. */
export const SHARPNESS_WGSL = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  step: u32,
  gridW: u32,
  gridH: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> rgbaPixels: array<u32>;
@group(0) @binding(2) var<storage, read_write> lumaGrid: array<f32>;

@compute @workgroup_size(16, 16)
fn toLuma(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.gridW || gid.y >= params.gridH) { return; }
  let sx = gid.x * params.step;
  let sy = gid.y * params.step;
  let px = rgbaPixels[sy * params.width + sx];
  let r = f32(px & 0xFFu);
  let g = f32((px >> 8u) & 0xFFu);
  let b = f32((px >> 16u) & 0xFFu);
  lumaGrid[gid.y * params.gridW + gid.x] = 0.299 * r + 0.587 * g + 0.114 * b;
}

@group(0) @binding(3) var<storage, read_write> lapOut: array<f32>;

@compute @workgroup_size(16, 16)
fn laplacian(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u || gid.y == 0u || gid.x + 1u >= params.gridW || gid.y + 1u >= params.gridH) {
    if (gid.x < params.gridW && gid.y < params.gridH) {
      lapOut[gid.y * params.gridW + gid.x] = 0.0;
    }
    return;
  }
  let idx = gid.y * params.gridW + gid.x;
  let c = lumaGrid[idx];
  let lap = lumaGrid[idx - params.gridW] + lumaGrid[idx + params.gridW] +
            lumaGrid[idx - 1u] + lumaGrid[idx + 1u] - 4.0 * c;
  lapOut[idx] = lap;
}
`;

// Minimal structural types so TypeScript strict compiles without requiring @webgpu/types
interface GPUAdapterLike {
  requestDevice(): Promise<GPUDeviceLike>;
}
interface GPUDeviceLike {
  createShaderModule(desc: { code: string }): unknown;
  createComputePipeline(desc: unknown): unknown;
  createBuffer(desc: { size: number; usage: number; mappedAtCreation?: boolean }): GPUBufferLike;
  createBindGroup(desc: unknown): unknown;
  createCommandEncoder(): GPUCommandEncoderLike;
  queue: {
    writeBuffer(buf: GPUBufferLike, offset: number, data: BufferSource): void;
    submit(cmds: unknown[]): void;
  };
}
interface GPUBufferLike {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GPUCommandEncoderLike {
  beginComputePass(): {
    setPipeline(p: unknown): void;
    setBindGroup(i: number, bg: unknown): void;
    dispatchWorkgroups(x: number, y: number): void;
    end(): void;
  };
  copyBufferToBuffer(src: GPUBufferLike, srcOff: number, dst: GPUBufferLike, dstOff: number, size: number): void;
  finish(): unknown;
}

const GPUBufferUsageLike = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
};

let cachedDevicePromise: Promise<GPUDeviceLike | null> | null = null;
let cachedPipelines: { toLuma: unknown; laplacian: unknown } | null = null;

export function hasNavigatorGpu(): boolean {
  return typeof navigator !== "undefined" && "gpu" in navigator && Boolean((navigator as unknown as { gpu?: unknown }).gpu);
}

export async function getWebGPUDevice(): Promise<GPUDeviceLike | null> {
  if (!hasNavigatorGpu()) return null;
  if (!cachedDevicePromise) {
    cachedDevicePromise = (async () => {
      try {
        const gpu = (navigator as unknown as { gpu: { requestAdapter(): Promise<GPUAdapterLike | null> } }).gpu;
        const adapter = await gpu.requestAdapter();
        if (!adapter) return null;
        return await adapter.requestDevice();
      } catch {
        return null;
      }
    })();
  }
  return cachedDevicePromise;
}

/**
 * Compute Laplacian focus variance on the GPU via WGSL compute shaders.
 * Returns null if WebGPU is unavailable on this browser/hardware.
 */
export async function computeSharpnessWebGPU(img: RawImage): Promise<number | null> {
  const device = await getWebGPUDevice();
  if (!device || img.width < 6 || img.height < 6) return null;

  try {
    if (!cachedPipelines) {
      const module = device.createShaderModule({ code: SHARPNESS_WGSL });
      cachedPipelines = {
        toLuma: device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "toLuma" } }),
        laplacian: device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "laplacian" } }),
      };
    }

    const step = Math.max(1, Math.floor(Math.max(img.width, img.height) / 320));
    const gridW = Math.floor(img.width / step);
    const gridH = Math.floor(img.height / step);
    if (gridW < 4 || gridH < 4) return null;

    const gridBytes = gridW * gridH * 4;
    const paramsData = new Uint32Array([img.width, img.height, step, gridW, gridH, 0, 0, 0]);
    const paramBuf = device.createBuffer({
      size: paramsData.byteLength,
      usage: GPUBufferUsageLike.UNIFORM | GPUBufferUsageLike.COPY_DST,
    });
    const pixelBuf = device.createBuffer({
      size: img.data.byteLength,
      usage: GPUBufferUsageLike.STORAGE | GPUBufferUsageLike.COPY_DST,
    });
    const lumaBuf = device.createBuffer({
      size: gridBytes,
      usage: GPUBufferUsageLike.STORAGE,
    });
    const lapBuf = device.createBuffer({
      size: gridBytes,
      usage: GPUBufferUsageLike.STORAGE | GPUBufferUsageLike.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: gridBytes,
      usage: GPUBufferUsageLike.MAP_READ | GPUBufferUsageLike.COPY_DST,
    });

    try {
      device.queue.writeBuffer(paramBuf, 0, paramsData);
      device.queue.writeBuffer(pixelBuf, 0, img.data as BufferSource);

      const p1 = cachedPipelines.toLuma as { getBindGroupLayout(i: number): unknown };
      const p2 = cachedPipelines.laplacian as { getBindGroupLayout(i: number): unknown };

      const bg1 = device.createBindGroup({
        layout: p1.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 1, resource: { buffer: pixelBuf } },
          { binding: 2, resource: { buffer: lumaBuf } },
        ],
      });
      const bg2 = device.createBindGroup({
        layout: p2.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 2, resource: { buffer: lumaBuf } },
          { binding: 3, resource: { buffer: lapBuf } },
        ],
      });

      const enc = device.createCommandEncoder();
      const wgX = Math.ceil(gridW / 16);
      const wgY = Math.ceil(gridH / 16);

      const pass1 = enc.beginComputePass();
      pass1.setPipeline(cachedPipelines.toLuma);
      pass1.setBindGroup(0, bg1);
      pass1.dispatchWorkgroups(wgX, wgY);
      pass1.end();

      const pass2 = enc.beginComputePass();
      pass2.setPipeline(cachedPipelines.laplacian);
      pass2.setBindGroup(0, bg2);
      pass2.dispatchWorkgroups(wgX, wgY);
      pass2.end();

      enc.copyBufferToBuffer(lapBuf, 0, readBuf, 0, gridBytes);
      device.queue.submit([enc.finish()]);

      await readBuf.mapAsync(1); // GPUMapMode.READ
      const laps = new Float32Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();

      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let y = 1; y < gridH - 1; y++) {
        const row = y * gridW;
        for (let x = 1; x < gridW - 1; x++) {
          const v = laps[row + x];
          sum += v;
          sumSq += v * v;
          count++;
        }
      }
      if (count === 0) return 0;
      const mean = sum / count;
      return Math.max(0, sumSq / count - mean * mean);
    } finally {
      paramBuf.destroy();
      pixelBuf.destroy();
      lumaBuf.destroy();
      lapBuf.destroy();
      readBuf.destroy();
    }
  } catch {
    return null;
  }
}
