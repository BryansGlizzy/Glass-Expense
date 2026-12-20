/**
 * Pure-TypeScript, zero-eval, zero-OpenCV backend for `@gutenye/ocr-common` (PaddleOCR PP-OCRv4).
 *
 * Replaces `@gutenye/ocr-browser`'s 11 MB `@techstark/opencv-js` + `js-clipper` dependency (which used
 * Emscripten `new Function()` and was blocked by strict CSP `script-src 'self' 'wasm-unsafe-eval'`).
 * Runs 100% under strict CSP on desktop & iOS Safari with ~10 KB of JS.
 */
import Ocr, { ImageRawBase, registerBackend, type ImageRawData, type LineImage, type SizeOption } from '@gutenye/ocr-common';

export class BrowserImageRaw extends ImageRawBase {
  data: Uint8ClampedArray;
  #canvas: HTMLCanvasElement;

  static async open(url: string): Promise<BrowserImageRaw> {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return new BrowserImageRaw({ data: imgData.data, width: imgData.width, height: imgData.height });
  }

  constructor({ data, width, height }: ImageRawData) {
    const copy = Uint8ClampedArray.from(data);
    super({ data: copy, width, height });
    this.data = copy;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.putImageData(new ImageData(copy, width, height), 0, 0);
    this.#canvas = canvas;
  }

  async resize({ width, height }: SizeOption): Promise<this> {
    const newWidth = Math.max(1, width || Math.round((this.width / this.height) * height!));
    const newHeight = Math.max(1, height || Math.round((this.height / this.width) * width!));
    const next = document.createElement('canvas');
    next.width = newWidth;
    next.height = newHeight;
    const ctx = next.getContext('2d')!;
    ctx.drawImage(this.#canvas, 0, 0, newWidth, newHeight);
    const imgData = ctx.getImageData(0, 0, newWidth, newHeight);
    this.#canvas = next;
    this.data = imgData.data;
    this.width = imgData.width;
    this.height = imgData.height;
    return this;
  }

  async write(): Promise<void> { /* no-op */ }
  async drawBox(): Promise<this> { return this; }
}

/**
 * Pure-JS connected-component text-box extractor + unclip + crop (+ 90° CCW auto-rotation for vertical text lines).
 * Mirrors DBNet post-processing without OpenCV or `new Function()`.
 */
export function splitIntoLineImagesPure(
  ImageRawCtor: new (d: ImageRawData) => ImageRawBase,
  maskImage: ImageRawBase,
  sourceImage: ImageRawBase,
): LineImage[] {
  const w = maskImage.width;
  const h = maskImage.height;
  const srcW = sourceImage.width;
  const srcH = sourceImage.height;
  const maskData = maskImage.data;
  const srcData = sourceImage.data;
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);

  const rx = srcW / w;
  const ry = srcH / h;
  const results: LineImage[] = [];

  for (let y0 = 0; y0 < h; y0++) {
    for (let x0 = 0; x0 < w; x0++) {
      const startIdx = y0 * w + x0;
      if (visited[startIdx] || maskData[startIdx * 4] === 0) continue;

      // BFS connected component
      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      visited[startIdx] = 1;

      let minX = x0, maxX = x0, minY = y0, maxY = y0;
      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % w;
        const cy = (idx - cx) / w;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          const rowOff = ny * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const nIdx = rowOff + nx;
            if (!visited[nIdx] && maskData[nIdx * 4] > 0) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (Math.min(bw, bh) < 3) continue;

      // Unclip (DBNet standard ratio 1.5: expand box outward by area * 1.5 / perimeter)
      const area = bw * bh;
      const perim = 2 * (bw + bh);
      const pad = (area * 1.5) / Math.max(1, perim);

      const x1 = Math.max(0, Math.min(srcW - 1, Math.round((minX - pad) * rx)));
      const y1 = Math.max(0, Math.min(srcH - 1, Math.round((minY - pad) * ry)));
      const x2 = Math.max(x1 + 1, Math.min(srcW, Math.round((maxX + 1 + pad) * rx)));
      const y2 = Math.max(y1 + 1, Math.min(srcH, Math.round((maxY + 1 + pad) * ry)));

      const cw = x2 - x1;
      const ch = y2 - y1;
      if (cw <= 3 || ch <= 3) continue;

      // Crop RGBA pixels from sourceImage; if tall/vertical (like sideways door stickers), rotate 90° CCW
      let cropped: Uint8ClampedArray;
      let outW: number;
      let outH: number;

      if (ch / cw >= 1.5) {
        // Rotate 90° counter-clockwise so top-to-bottom vertical text reads left-to-right
        outW = ch;
        outH = cw;
        cropped = new Uint8ClampedArray(outW * outH * 4);
        for (let sy = 0; sy < ch; sy++) {
          const srcRow = (y1 + sy) * srcW;
          for (let sx = 0; sx < cw; sx++) {
            const si = (srcRow + (x1 + sx)) * 4;
            const dx = sy;
            const dy = cw - 1 - sx;
            const di = (dy * outW + dx) * 4;
            cropped[di] = srcData[si];
            cropped[di + 1] = srcData[si + 1];
            cropped[di + 2] = srcData[si + 2];
            cropped[di + 3] = srcData[si + 3];
          }
        }
      } else {
        outW = cw;
        outH = ch;
        cropped = new Uint8ClampedArray(outW * outH * 4);
        for (let sy = 0; sy < ch; sy++) {
          const srcOff = ((y1 + sy) * srcW + x1) * 4;
          const dstOff = sy * outW * 4;
          cropped.set(srcData.subarray(srcOff, srcOff + cw * 4), dstOff);
        }
      }

      const box: [[number, number], [number, number], [number, number], [number, number]] = [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ];

      results.push({
        box,
        image: new ImageRawCtor({ data: cropped, width: outW, height: outH }),
      });
    }
  }

  return results;
}

const BrowserFileUtils = {
  async read(url: string): Promise<string> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
    return res.text();
  },
};

let backendRegistered = false;

export async function createBrowserPaddleOcr() {
  const ort = await import('onnxruntime-web');
  ort.env.wasm.wasmPaths = '/vendor/ocr/ort/';
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;

  if (!backendRegistered) {
    registerBackend({
      FileUtils: BrowserFileUtils,
      ImageRaw: BrowserImageRaw,
      InferenceSession: ort.InferenceSession,
      splitIntoLineImages: async (image: ImageRawBase, sourceImage: ImageRawBase) =>
        splitIntoLineImagesPure(BrowserImageRaw, image, sourceImage),
    });
    backendRegistered = true;
  }

  return Ocr.create({
    models: {
      detectionPath: '/vendor/ocr/models/ch_PP-OCRv4_det_infer.onnx',
      recognitionPath: '/vendor/ocr/models/ch_PP-OCRv4_rec_infer.onnx',
      dictionaryPath: '/vendor/ocr/models/ppocr_keys_v1.txt',
    },
    onnxOptions: {
      executionProviders: ['wasm'],
    },
  });
}
