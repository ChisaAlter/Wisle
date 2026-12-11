'use strict';

// ── ONNX runtime ──
async function createSession() {
  ort.env.wasm.wasmPaths = 'pet://pet/pet-live2d/ort/';
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'warning';
  for (const ep of ['webnn', 'webgpu']) {
    // The 1024² HD export renders all-white under the WebGPU EP — stick to the
    // proven 512² model until that graph is fixed.
    for (const [url, frame] of [[MODEL_URL, 512]]) {
      // The HD graph has ops that don't partition to JSEP under capture —
      // retry it without capture (slightly slower launches, still WebGPU).
      for (const capture of ep === 'webgpu' ? [true, false] : [false]) {
        try {
          const s = await ort.InferenceSession.create(url, {
            executionProviders: [ep === 'webnn' ? { name: 'webnn', deviceType: 'gpu' } : ep],
            enableGraphCapture: capture,
            preferredOutputLocation: ep === 'webgpu' ? 'gpu-buffer' : undefined,
          });
          const k = frame / 512;
          FRAME = frame;
          CROP = { x: 60 * k, y: 20 * k, w: 390 * k, h: 492 * k };
          sessionOnGpu = ep === 'webgpu' && !!ort.env.webgpu?.device;
          console.log(`pet: session on ${ep} @${frame}² capture=${capture}`);
          return s;
        } catch (error) {
          console.warn(`pet: ${ep} session failed @${frame} capture=${capture}`, error);
        }
      }
    }
  }
  // WASM: SD only — a 1024² SIREN frame is ~2s on CPU, not a usable fallback.
  const s = await ort.InferenceSession.create(MODEL_URL, { executionProviders: ['wasm'] });
  console.log('pet: session on wasm @512²');
  return s;
}

async function loadImageTensor() {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = CHARACTER_URL;
  });
  const off = document.createElement('canvas');
  off.width = off.height = FRAME;
  const offCtx = off.getContext('2d');
  offCtx.drawImage(img, 0, 0);
  const { data } = offCtx.getImageData(0, 0, FRAME, FRAME);
  const tensor = new Float32Array(4 * FRAME * FRAME);
  for (let i = 0; i < FRAME * FRAME; i += 1) {
    const a = data[i * 4 + 3] / 255;
    tensor[i] = (data[i * 4] / 255) * a * 2 - 1;
    tensor[FRAME * FRAME + i] = (data[i * 4 + 1] / 255) * a * 2 - 1;
    tensor[FRAME * FRAME * 2 + i] = (data[i * 4 + 2] / 255) * a * 2 - 1;
    tensor[FRAME * FRAME * 3 + i] = a * 2 - 1;
  }
  if (sessionOnGpu) {
    // Graph capture replays the recorded command list, so every input must be
    // an external GPU buffer. The image is constant; only `pose` is rewritten
    // per frame via `queue.writeBuffer`.
    const device = ort.env.webgpu.device;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const imageBuffer = device.createBuffer({ size: tensor.byteLength, usage });
    device.queue.writeBuffer(imageBuffer, 0, tensor);
    poseGpuBuffer = device.createBuffer({ size: 45 * 4, usage });
    poseTensor = ort.Tensor.fromGpuBuffer(poseGpuBuffer, { dataType: 'float32', dims: [1, 45] });
    return ort.Tensor.fromGpuBuffer(imageBuffer, { dataType: 'float32', dims: [1, 4, FRAME, FRAME] });
  }
  return new ort.Tensor('float32', tensor, [1, 4, FRAME, FRAME]);
}

// Output buffers are sized by FRAME, which is only known once the session
// picks HD (1024²) or SD (512²) — allocate lazily after createSession().
let outCanvas = null;
let outCtx = null;
let outImage = null;
/** @type {any} */
let gpuPixels = null;
function allocOutput() {
  outCanvas = document.createElement('canvas');
  outCanvas.width = outCanvas.height = FRAME;
  outCtx = outCanvas.getContext('2d');
  outImage = outCtx.createImageData(FRAME, FRAME);
}

// Keep the existing Uint8ClampedArray conversion (including ties-to-even) on
// the GPU: write packed RGBA directly to a WebGPU-backed offscreen canvas and
// a cropped alpha-bleeded canvas for Anime4K, recording alphaMax + silhouette
// bbox in a tiny 20-byte metadata buffer instead of a per-frame 1 MiB readback.
async function initGpuPixels() {
  if (!sessionOnGpu) { return; }
  const device = ort.env.webgpu.device;
  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = rawCanvas.height = FRAME;
  const rawCtx = /** @type {any} */ (rawCanvas.getContext?.('webgpu'));
  const srCanvas = document.createElement('canvas');
  srCanvas.width = CROP.w;
  srCanvas.height = CROP.h;
  const srCtx = /** @type {any} */ (srCanvas.getContext?.('webgpu'));
  if (!rawCtx || !srCtx || typeof device.createTexture !== 'function') {
    return;
  }
  const gpuGlobal = /** @type {any} */ (globalThis);
  const texUsage = gpuGlobal.GPUTextureUsage
    || { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  const bufUsage = gpuGlobal.GPUBufferUsage
    || { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128 };
  const canvasUsage = texUsage.COPY_DST | texUsage.RENDER_ATTACHMENT;
  rawCtx.configure({ device, format: 'rgba8unorm', usage: canvasUsage, alphaMode: 'premultiplied' });
  srCtx.configure({ device, format: 'rgba8unorm', usage: canvasUsage, alphaMode: 'premultiplied' });

  const n = FRAME * FRAME;
  const cropX = Math.trunc(CROP.x);
  const cropY = Math.trunc(CROP.y);
  const cropW = Math.trunc(CROP.w);
  const cropH = Math.trunc(CROP.h);
  const shader = device.createShaderModule({ code: `
    @group(0) @binding(0) var<storage, read> rgba: array<f32>;
    @group(0) @binding(1) var rawTex: texture_storage_2d<rgba8unorm, write>;
    @group(0) @binding(2) var bleedTex: texture_storage_2d<rgba8unorm, write>;
    @group(0) @binding(3) var<storage, read_write> meta: array<atomic<u32>, 5>;
    const FRAME_W: u32 = ${FRAME}u;
    const N_PIX: u32 = ${n}u;
    const CROP_X: u32 = ${cropX}u;
    const CROP_Y: u32 = ${cropY}u;
    const CROP_W: u32 = ${cropW}u;
    const CROP_H: u32 = ${cropH}u;
    fn clampedByte(v: f32) -> u32 {
      if (!(v > 0.0)) { return 0u; }
      if (v >= 255.0) { return 255u; }
      let lower = floor(v);
      let value = u32(lower);
      let fraction = v - lower;
      return value + select(0u, 1u,
        fraction > 0.5 || (fraction == 0.5 && (value & 1u) == 1u));
    }
    fn samplePixel(px: i32, py: i32) -> vec4<f32> {
      let cx = u32(clamp(px, 0, i32(FRAME_W) - 1));
      let cy = u32(clamp(py, 0, i32(FRAME_W) - 1));
      let idx = cy * FRAME_W + cx;
      return vec4<f32>(
        f32(clampedByte(rgba[idx])) / 255.0,
        f32(clampedByte(rgba[N_PIX + idx])) / 255.0,
        f32(clampedByte(rgba[N_PIX * 2u + idx])) / 255.0,
        f32(clampedByte(rgba[N_PIX * 3u + idx])) / 255.0
      );
    }
    @compute @workgroup_size(16, 16)
    fn main(@builtin(global_invocation_id) id: vec3<u32>) {
      let x = id.x;
      let y = id.y;
      if (x >= FRAME_W || y >= FRAME_W) { return; }
      let i = y * FRAME_W + x;
      let rb = clampedByte(rgba[i]);
      let gb = clampedByte(rgba[N_PIX + i]);
      let bb = clampedByte(rgba[N_PIX * 2u + i]);
      let ab = clampedByte(rgba[N_PIX * 3u + i]);
      let r = f32(rb) / 255.0;
      let g = f32(gb) / 255.0;
      let b = f32(bb) / 255.0;
      let a = f32(ab) / 255.0;
      textureStore(rawTex, vec2<u32>(x, y), vec4<f32>(r, g, b, a));
      atomicMax(&meta[0], ab);
      if (ab > 16u) {
        atomicMin(&meta[1], x);
        atomicMin(&meta[2], y);
        atomicMax(&meta[3], x);
        atomicMax(&meta[4], y);
      }
      if (x >= CROP_X && x < CROP_X + CROP_W && y >= CROP_Y && y < CROP_Y + CROP_H) {
        var outRgb = vec3<f32>(r, g, b);
        if (ab < 250u) {
          var accum = vec3<f32>(0.0);
          var wSum = 0.0;
          let ix = i32(x);
          let iy = i32(y);
          let radii = array<i32, 4>(2, 4, 8, 16);
          let dirs = array<vec2<i32>, 8>(
            vec2<i32>(1, 0), vec2<i32>(-1, 0), vec2<i32>(0, 1), vec2<i32>(0, -1),
            vec2<i32>(1, 1), vec2<i32>(-1, 1), vec2<i32>(1, -1), vec2<i32>(-1, -1)
          );
          for (var ri = 0; ri < 4; ri = ri + 1) {
            let rad = radii[ri];
            let rw = 1.0 / f32(rad);
            for (var di = 0; di < 8; di = di + 1) {
              let s = samplePixel(ix + dirs[di].x * rad, iy + dirs[di].y * rad);
              if (s.a > 0.02) {
                let w = s.a * rw;
                accum = accum + s.rgb * w;
                wSum = wSum + w;
              }
            }
            if (wSum > 0.0) { break; }
          }
          if (wSum > 0.0) {
            let bleedRgb = accum / wSum;
            outRgb = mix(bleedRgb, outRgb, a);
          }
        }
        textureStore(bleedTex, vec2<u32>(x - CROP_X, y - CROP_Y), vec4<f32>(outRgb, 1.0));
      }
    }` });
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: shader, entryPoint: 'main' },
  });
  const storageUsage = texUsage.STORAGE_BINDING | texUsage.COPY_SRC;
  const rawTex = device.createTexture({
    size: [FRAME, FRAME],
    format: 'rgba8unorm',
    usage: storageUsage,
  });
  const bleedTex = device.createTexture({
    size: [cropW, cropH],
    format: 'rgba8unorm',
    usage: storageUsage,
  });
  const metaSize = 20; // 5 x u32: [alphaMax, minX, minY, maxX, maxY]
  const metaBuffer = device.createBuffer({
    size: metaSize,
    usage: bufUsage.STORAGE | bufUsage.COPY_SRC | bufUsage.COPY_DST,
  });
  const metaStaging = device.createBuffer({
    size: metaSize,
    usage: bufUsage.MAP_READ | bufUsage.COPY_DST,
  });
  gpuPixels = {
    device,
    pipeline,
    rawCanvas,
    rawCtx,
    rawTex,
    rawTexView: rawTex.createView(),
    srCanvas,
    srCtx,
    bleedTex,
    bleedTexView: bleedTex.createView(),
    metaBuffer,
    metaStaging,
    metaInit: new Uint32Array([0, FRAME, FRAME, 0, 0]),
    metaSize,
    bindGroups: new WeakMap(),
    cropW,
    cropH,
  };
}

/**
 * @param {number} minX
 * @param {number} minY
 * @param {number} maxX
 * @param {number} maxY
 */
function gpuMetaToCharRect(minX, minY, maxX, maxY) {
  if (maxX < minX || maxY < minY || minX >= FRAME || minY >= FRAME) {
    return null;
  }
  const sx = petW() / CROP.w;
  const sy = petH() / CROP.h;
  return {
    x: (minX - CROP.x) * sx,
    y: (minY - CROP.y) * sy,
    right: (maxX - CROP.x) * sx,
    bottom: (maxY - CROP.y) * sy,
  };
}

async function copyOutputPixels(out, needMetaRead = false) {
  if (gpuPixels && out?.gpuBuffer) {
    const {
      device, pipeline, rawCtx, rawTex, rawTexView,
      srCtx, bleedTex, bleedTexView, metaBuffer, metaStaging,
      metaInit, metaSize, bindGroups, cropW, cropH,
    } = gpuPixels;
    let bindGroup = bindGroups.get(out.gpuBuffer);
    if (!bindGroup) {
      bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: out.gpuBuffer } },
          { binding: 1, resource: rawTexView },
          { binding: 2, resource: bleedTexView },
          { binding: 3, resource: { buffer: metaBuffer } },
        ],
      });
      bindGroups.set(out.gpuBuffer, bindGroup);
    }
    if (needMetaRead) {
      device.queue.writeBuffer(metaBuffer, 0, metaInit);
    }
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(FRAME / 16), Math.ceil(FRAME / 16));
    pass.end();
    encoder.copyTextureToTexture(
      { texture: rawTex },
      { texture: rawCtx.getCurrentTexture() },
      [FRAME, FRAME],
    );
    encoder.copyTextureToTexture(
      { texture: bleedTex },
      { texture: srCtx.getCurrentTexture() },
      [cropW, cropH],
    );
    if (needMetaRead) {
      encoder.copyBufferToBuffer(metaBuffer, 0, metaStaging, 0, metaSize);
    }
    device.queue.submit([encoder.finish()]);
    if (!needMetaRead) {
      return { gpuDirect: true, alphaMax: 255, charRect: null };
    }
    await metaStaging.mapAsync(GPUMapMode.READ);
    try {
      const words = new Uint32Array(metaStaging.getMappedRange());
      return {
        gpuDirect: true,
        alphaMax: words[0],
        charRect: gpuMetaToCharRect(words[1], words[2], words[3], words[4]),
      };
    } finally {
      metaStaging.unmap();
    }
  }
  const raw = sessionOnGpu ? await out.getData() : out.data;
  const px = outImage.data;
  const n = FRAME * FRAME;
  for (let i = 0; i < n; i += 1) {
    px[i * 4] = raw[i];
    px[i * 4 + 1] = raw[n + i];
    px[i * 4 + 2] = raw[n * 2 + i];
    px[i * 4 + 3] = raw[n * 3 + i];
  }
  return { gpuDirect: false };
}

// ── live SR stage (Anime4K CNN, WebGL) ──
// THA4 renders painterly-soft at 512²; Anime4K restores the line art at 2×
// per frame — real-time GLSL, no per-frame readback. The net only sees RGB:
// transparent-black surroundings would smear a dark halo inward, so on WebGPU
// the compute shader bleed-fills RGB directly into `gpuPixels.srCanvas`, and
// on CPU/WASM fallback `srCrop` uses a 2D blur-bleed pass before upscale.
let srUp = null;        // Anime4KJS.ImageUpscaler
/** @type {HTMLCanvasElement | null} */
let srCrop = null;      // 2d canvas CROP.w × CROP.h — RGB-bleeded net input (WASM fallback)
/** @type {CanvasRenderingContext2D | null} */
let srCropCtx = null;
/** @type {HTMLCanvasElement | null} */
let srBlur = null;      // scratch for the bleed pass (WASM fallback)
/** @type {CanvasRenderingContext2D | null} */
let srBlurCtx = null;
let srGL = null;        // WebGL canvas the upscaler renders into
let srOut = null;       // 2d canvas: SR rgb + alpha composited → drawn frame
/** @type {CanvasRenderingContext2D | null} */
let srOutCtx = null;
let srReady = false;
let srUsesGpuCanvas = false;
// Whether the CURRENT frame contents reached the display through SR.
// Cleared whenever a raw inference frame is produced, set by `srFrame()`.
let frameIsSr = false;

function initSr() {
  if (typeof Anime4KJS === 'undefined' || !Anime4KJS.ImageUpscaler?.isSupported()) {
    return;
  }
  try {
    srUsesGpuCanvas = Boolean(gpuPixels?.srCanvas);
    if (!srUsesGpuCanvas) {
      srCrop = document.createElement('canvas');
      srCrop.width = CROP.w; srCrop.height = CROP.h;
      srCropCtx = srCrop.getContext('2d');
      srBlur = document.createElement('canvas');
      srBlur.width = CROP.w; srBlur.height = CROP.h;
      srBlurCtx = srBlur.getContext('2d');
    } else {
      srCrop = null;
      srCropCtx = null;
      srBlur = null;
      srBlurCtx = null;
    }
    srGL = document.createElement('canvas');
    srUp = new Anime4KJS.ImageUpscaler(Anime4KJS.ANIME4KJS_SIMPLE_M_2X);
    srUp.attachSource(srUsesGpuCanvas ? gpuPixels.srCanvas : srCrop, srGL);
    srOut = document.createElement('canvas');
    srOut.width = srGL.width; srOut.height = srGL.height;
    srOutCtx = srOut.getContext('2d');
    srReady = srUsesGpuCanvas ? Boolean(srOutCtx) : Boolean(srCropCtx && srBlurCtx && srOutCtx);
    console.log('pet: anime4k SR ready', srGL.width, 'x', srGL.height);
  } catch (e) {
    console.warn('pet: anime4k init failed', e);
    srUp = null;
    srCropCtx = null;
    srBlurCtx = null;
    srOutCtx = null;
    srReady = false;
    srUsesGpuCanvas = false;
  }
}

// One inference frame → SR'd display frame. On WebGPU, `gpuPixels.srCanvas`
// already holds the cropped alpha-bleeded RGB texture so `srUp.upscale()` runs
// a GPU-to-GPU upload with zero 2D blur passes.
function srFrame() {
  // A diagnostic override may suspend SR for one measurement window. It must
  // fall back to the raw frame rather than leaving the last enhanced image on
  // screen, so the comparison measures the same content at two qualities.
  if (!srReady || srEnabledOverride === false) {
    frameIsSr = false;
    return;
  }
  const o = srOutCtx || (srOutCtx = srOut.getContext('2d'));
  if (!o) {
    frameIsSr = false;
    return;
  }
  const perfStart = petPerf.enabled ? performance.now() : 0;
  if (!srUsesGpuCanvas && srCrop && srBlur) {
    const c = srCropCtx || (srCropCtx = srCrop.getContext('2d'));
    const b = srBlurCtx || (srBlurCtx = srBlur.getContext('2d'));
    if (!c || !b) {
      frameIsSr = false;
      return;
    }
    c.clearRect(0, 0, CROP.w, CROP.h);
    c.drawImage(outCanvas, CROP.x, CROP.y, CROP.w, CROP.h, 0, 0, CROP.w, CROP.h);
    // Two blur-bleed passes flood RGB ~20px past the silhouette.
    for (let i = 0; i < 2; i += 1) {
      b.clearRect(0, 0, CROP.w, CROP.h);
      b.filter = 'blur(10px)';
      b.drawImage(srCrop, 0, 0);
      b.filter = 'none';
      c.globalCompositeOperation = 'destination-over';
      c.drawImage(srBlur, 0, 0);
      c.globalCompositeOperation = 'source-over';
    }
  }
  srUp.upscale(); // GPU-to-GPU upload on WebGPU, runs the CNN chain into srGL
  const alphaSrc = srUsesGpuCanvas && gpuPixels?.rawCanvas ? gpuPixels.rawCanvas : outCanvas;
  o.clearRect(0, 0, srOut.width, srOut.height);
  o.drawImage(srGL, 0, 0);
  o.globalCompositeOperation = 'destination-in';
  o.drawImage(alphaSrc, CROP.x, CROP.y, CROP.w, CROP.h, 0, 0, srOut.width, srOut.height);
  o.globalCompositeOperation = 'source-over';
  frameIsSr = true;
  if (petPerf.enabled) { petPerf.record('superResolution', performance.now() - perfStart); }
}

// Bounding box of the character in PET-LOCAL coordinates (0..PET_W/PET_H),
// measured from the alpha channel of the rendered frame once — petBounds()
// adds drawPos to get the window-space hit area, so clicks pass through
// everywhere except on the character itself.
function measureCharRect() {
  const data = outImage.data;
  const n = FRAME * FRAME;
  let minX = FRAME; let minY = FRAME; let maxX = -1; let maxY = -1;
  for (let y = 0; y < FRAME; y += 2) {
    for (let x = 0; x < FRAME; x += 2) {
      if (data[(y * FRAME + x) * 4 + 3] > 16) {
        if (x < minX) { minX = x; }
        if (x > maxX) { maxX = x; }
        if (y < minY) { minY = y; }
        if (y > maxY) { maxY = y; }
      }
    }
  }
  if (maxX < 0) {
    return null;
  }
  const sx = petW() / CROP.w;
  const sy = petH() / CROP.h;
  return {
    x: (minX - CROP.x) * sx,
    y: (minY - CROP.y) * sy,
    right: (maxX - CROP.x) * sx,
    bottom: (maxY - CROP.y) * sy,
  };
}

let poseCpuTensor = null; // reused pose input on the non-graph-capture path —
                          // a fresh ort.Tensor per frame leaked WASM memory.

/**
 * Return early as soon as any pixel alpha meets visibility threshold.
 * @param {Uint8ClampedArray} px
 * @returns {boolean}
 */
function hasVisibleOutputAlpha(px) {
  for (let i = 3; i < px.length; i += 4) {
    if (px[i] >= 4) { return true; }
  }
  return false;
}

/** @param {number} nextCharRectFrames */
function commitCpuOutputFrame(nextCharRectFrames) {
  if (!hasVisibleOutputAlpha(outImage.data)) {
    petPerf.bump('frameRejected');
    return false;
  }
  charRectFrames = nextCharRectFrames;
  if (!charRect || charRectFrames % 240 === 0) {
    charRect = measureCharRect() || charRect;
  }
  outCtx.putImageData(outImage, 0, 0);
  return true;
}

/** @param {any} out */
async function commitOutputFrame(out) {
  const readStart = petPerf.enabled ? performance.now() : 0;
  const nextCharRectFrames = (charRectFrames || 0) + 1;
  const needMetaRead = !painted || !charRect
    || (!(typeof sleeping === 'boolean' && sleeping) && nextCharRectFrames % 240 === 0);
  const copied = await copyOutputPixels(out, needMetaRead);
  if (petPerf.enabled) { petPerf.record('readbackConvert', performance.now() - readStart); }
  if (!copied?.gpuDirect) {
    return commitCpuOutputFrame(nextCharRectFrames);
  }
  if (needMetaRead && (copied.alphaMax ?? 0) < 4) {
    petPerf.bump('frameRejected');
    return false;
  }
  charRectFrames = nextCharRectFrames;
  if (needMetaRead && copied.charRect) {
    charRect = copied.charRect;
  }
  return true;
}

async function renderFrame() {
  if (inferBusy || !session) {
    if (inferBusy) { petPerf.record('inferenceBusy', 0); }
    return;
  }
  inferBusy = true;
  petPerf.bump('inferenceStart');
  const perfStart = petPerf.enabled ? performance.now() : 0;
  // Hoisted so `finally` can release the output tensors on EVERY exit path —
  // including a rejected run() or a readback that throws. Disposing only after
  // a successful readback leaked a full frame of wasm/webgpu memory each time
  // the backend hiccuped.
  let results = null;
  try {
    if (sessionOnGpu) {
      ort.env.webgpu.device.queue.writeBuffer(poseGpuBuffer, 0, pose);
      results = await session.run({ image: imageTensor, pose: poseTensor });
    } else {
      if (!poseCpuTensor) {
        poseCpuTensor = new ort.Tensor('float32', new Float32Array(45), [1, 45]);
      }
      poseCpuTensor.data.set(pose);
      results = await session.run({ image: imageTensor, pose: poseCpuTensor });
    }
    const runMs = performance.now() - perfStart;
    petPerf.bump('frameProduced');
    if (petPerf.enabled) { petPerf.record('sessionRun', runMs); }
    const out = results.rgba_f || results.rgba;
    if (!(await commitOutputFrame(out))) {
      return;
    }
    srFrame();
    painted = true;
    // The rAF loop composites; a second paint here would double the frame.
    requestFrame();
  } catch (error) {
    console.warn('pet: inference failed', error);
    // Opt-in only: lets the CDP measurement tell a working live pet from one
    // that is merely ticking without producing frames.
    petPerf.bump('inferenceError');
  } finally {
    if (results) {
      // An output can be referenced under multiple names. Release each
      // tensor exactly once, including failures before conversion completes.
      for (const output of new Set(Object.values(results))) {
        try { output?.dispose?.(); }
        catch (error) { console.warn('pet: output release failed', error); }
      }
    }
    inferBusy = false;
    // End-to-end frame production: run + readback + conversion + SR. Renamed
    // from the misleading `inference`, which also wrapped a presentation.
    if (petPerf.enabled) { petPerf.record('frameProduction', performance.now() - perfStart); }
  }
}

let canvasDensityQuery = null;
let stopCanvasDensity = null;
function resizeCanvas() {
  // Backing pixels follow display density; all geometry stays in CSS pixels.
  // Re-arm the query because a DPI-only display move need not resize the page.
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.round(window.innerWidth * density);
  canvas.height = Math.round(window.innerHeight * density);
  ctx2d.setTransform(density, 0, 0, density, 0, 0);
  stopCanvasDensity?.();
  canvasDensityQuery = window.matchMedia(`(resolution: ${density}dppx)`);
  stopCanvasDensity = petLifetime.listen(canvasDensityQuery, 'change', resizeCanvas);
  lastPaintRect = null;
  lastRigRect = null;
  lastFeedRect = null;
  lastParticleRect = null;
  lastBubbleRect = null;
  lastPanelRect = null;
  needsFullClear = false;
  ctx2d.clearRect(0, 0, window.innerWidth, window.innerHeight);
  petPerf.bump('fullSurfaceClear');
  if (chatOpen || (chatFeedbackEl && !chatFeedbackEl.hidden)) {
    syncChatPos();
  }
  requestFrame();
}

