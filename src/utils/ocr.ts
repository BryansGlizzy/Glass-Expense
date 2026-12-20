import Tesseract from 'tesseract.js';

export type LocalOcrTarget = 'vin' | 'plate' | 'odometer' | 'any';

export interface DecodedBarcode {
  format: string;
  text: string;
}

export interface LocalOcrResult {
  generated_text: string;
  barcodes: DecodedBarcode[];
  engine: 'barcode' | 'paddleocr' | 'tesseract';
  durationMs: number;
  barcodeError?: string;
  paddleError?: string;
  tesseractError?: string;
}

let worker: Tesseract.Worker | null = null;
let isInitializing = false;

let paddleOcr: any = null;
let paddleInitPromise: Promise<any> | null = null;
let zxingInitPromise: Promise<any> | null = null;

/** Normalizes a decoded 1D/2D barcode payload to a 17-char VIN if it looks like one (strips leading Code-39 'I' prefix used on some OEM door stickers). */
export function extractVinFromBarcodeText(raw: string): string {
  const clean = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 18 && clean.startsWith('I')) {
    const sliced = clean.slice(1);
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(sliced)) return sliced;
  }
  if (/^[A-HJ-NPR-Z0-9]{17}$/.test(clean)) return clean;
  const match = clean.match(/[A-HJ-NPR-Z0-9]{17}/);
  return match ? match[0] : '';
}

async function ensureZxingReady() {
  const zxing = await import('zxing-wasm/reader');
  if (!zxingInitPromise) {
    zxingInitPromise = Promise.resolve(
      zxing.prepareZXingModule({
        overrides: {
          locateFile: (filePath: string, prefix: string) =>
            filePath.endsWith('.wasm') ? '/vendor/ocr/zxing_reader.wasm' : `${prefix}${filePath}`,
        },
        fireImmediately: true,
      }),
    ).catch((err) => {
      zxingInitPromise = null;
      throw err;
    });
  }
  await zxingInitPromise;
  return zxing;
}

/**
 * Scans 1D & 2D barcodes (Code 39, Code 128, QR, DataMatrix, PDF417, etc.) 100% on-device
 * using self-hosted ZXing WASM (`/vendor/ocr/zxing_reader.wasm`), with native `BarcodeDetector` fallback.
 */
export async function scanBarcodesLocalDetailed(input: Blob | File | string): Promise<{ barcodes: DecodedBarcode[]; error?: string }> {
  let blob: Blob;
  try {
    if (typeof input === 'string') {
      const res = await fetch(input);
      blob = await res.blob();
    } else {
      blob = input;
    }
  } catch (err: any) {
    return { barcodes: [], error: err?.message || 'Failed to read image blob' };
  }

  const out: DecodedBarcode[] = [];
  const seen = new Set<string>();
  const push = (format: string, text: string) => {
    const t = String(text || '').trim();
    if (!t) return;
    const key = `${format}:${t}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ format: String(format || 'unknown'), text: t });
  };

  let error: string | undefined;
  try {
    const zxing = await ensureZxingReady();
    const results = await zxing.readBarcodes(blob, {
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      formats: ['Code39', 'Code128', 'DataMatrix', 'QRCode', 'PDF417', 'EAN-13', 'UPC-A'],
    });
    for (const r of results || []) {
      if (r?.text) push(r.format || 'barcode', r.text);
    }
  } catch (err: any) {
    error = err?.message ? String(err.message) : String(err || 'ZXing failed');
  }

  if (out.length === 0 && typeof window !== 'undefined' && 'BarcodeDetector' in window) {
    try {
      const Detector = (window as any).BarcodeDetector;
      const detector = new Detector({ formats: ['code_39', 'code_128', 'qr_code', 'data_matrix', 'pdf417'] });
      const bmp = await createImageBitmap(blob);
      try {
        const detected = await detector.detect(bmp);
        for (const d of detected || []) {
          if (d?.rawValue) push(d.format || 'barcode', d.rawValue);
        }
      } finally {
        bmp.close();
      }
    } catch { /* ignore */ }
  }

  return { barcodes: out, ...(error ? { error } : {}) };
}

export async function scanBarcodesLocal(input: Blob | File | string): Promise<DecodedBarcode[]> {
  return (await scanBarcodesLocalDetailed(input)).barcodes;
}

/** Lazily initializes self-hosted PaddleOCR PP-OCRv4 via ONNX Runtime Web (`/vendor/ocr/*`). */
async function getPaddleOcrPipeline(onProgress?: (info: any) => void) {
  if (paddleOcr) return paddleOcr;
  if (paddleInitPromise) return paddleInitPromise;

  paddleInitPromise = (async () => {
    onProgress?.({ status: 'downloading', file: 'On-Device Neural OCR (PP-OCRv4)' });
    const ort = await import('onnxruntime-web');
    ort.env.wasm.wasmPaths = '/vendor/ocr/ort/';
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;

    const { default: Ocr } = await import('@gutenye/ocr-browser');
    onProgress?.({ status: 'init' });
    paddleOcr = await Ocr.create({
      models: {
        detectionPath: '/vendor/ocr/models/ch_PP-OCRv4_det_infer.onnx',
        recognitionPath: '/vendor/ocr/models/ch_PP-OCRv4_rec_infer.onnx',
        dictionaryPath: '/vendor/ocr/models/ppocr_keys_v1.txt',
      },
      onnxOptions: {
        executionProviders: ['wasm'],
      },
    });
    return paddleOcr;
  })().catch((err) => {
    paddleInitPromise = null;
    throw err;
  });

  return paddleInitPromise;
}

/** Self-test helper for Settings → AI & OCR to verify self-hosted ZXing WASM and PaddleOCR ONNX load on this device. */
export async function checkLocalOcrEngines(): Promise<{
  zxing: { ok: boolean; detail: string };
  paddle: { ok: boolean; detail: string };
}> {
  let zxingRes: { ok: boolean; detail: string };
  try {
    const t0 = performance.now();
    await ensureZxingReady();
    zxingRes = { ok: true, detail: `Ready (${Math.round(performance.now() - t0)} ms)` };
  } catch (err: any) {
    zxingRes = { ok: false, detail: err?.message ? String(err.message) : String(err || 'Failed to load ZXing WASM') };
  }

  let paddleRes: { ok: boolean; detail: string };
  try {
    const t0 = performance.now();
    await getPaddleOcrPipeline();
    paddleRes = { ok: true, detail: `Ready (${Math.round(performance.now() - t0)} ms)` };
  } catch (err: any) {
    paddleRes = { ok: false, detail: err?.message ? String(err.message) : String(err || 'Failed to load PaddleOCR ONNX') };
  }

  return { zxing: zxingRes, paddle: paddleRes };
}

/** Creates an inverted + auto-contrasted center-band variant for light-on-dark windshield VINs. Caller must revoke returned URL. */
async function createInvertedContrastVariantUrl(imageUrl: string): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = imageUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;

    const sx = Math.floor(w * 0.12);
    const sy = Math.floor(h * 0.35);
    const sw = Math.max(1, Math.floor(w * 0.86));
    const sh = Math.max(1, Math.floor(h * 0.43));
    const scale = Math.min(1, 1400 / Math.max(sw, sh));

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      d[i] = 255 - d[i];
      d[i + 1] = 255 - d[i + 1];
      d[i + 2] = 255 - d[i + 2];
      const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      hist[lum]++;
    }
    const total = canvas.width * canvas.height;
    let acc = 0, lo = 0, hi = 255;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= total * 0.02) { lo = i; break; } }
    acc = 0;
    for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= total * 0.02) { hi = i; break; } }
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) {
      d[i] = Math.max(0, Math.min(255, Math.round(((d[i] - lo) * 255) / span)));
      d[i + 1] = Math.max(0, Math.min(255, Math.round(((d[i + 1] - lo) * 255) / span)));
      d[i + 2] = Math.max(0, Math.min(255, Math.round(((d[i + 2] - lo) * 255) / span)));
    }
    ctx.putImageData(imgData, 0, 0);

    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    return blob ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  }
}

export async function getOcrPipeline(onProgress?: (info: any) => void) {
  if (worker) return worker;

  if (isInitializing) {
    while (isInitializing) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (worker) return worker;
  }

  isInitializing = true;
  try {
    worker = await Tesseract.createWorker('eng', 1, {
      // Self-hosted assets (copied by scripts/copy-tesseract-assets.mjs): no third-party CDN, works offline.
      workerPath: '/vendor/tesseract/worker.min.js',
      corePath: '/vendor/tesseract/core',
      langPath: '/vendor/tesseract/lang',
      gzip: true,
      logger: m => {
        if (onProgress) {
          if (m.status === 'downloading') {
             onProgress({ status: 'downloading', file: 'English Language Data' });
          } else if (m.status === 'recognizing text') {
             onProgress({ status: 'process', progress: m.progress * 100 });
          } else {
             onProgress({ status: 'init' });
          }
        }
      }
    });
    return worker;
  } finally {
    isInitializing = false;
  }
}

export async function runLocalOcr(
  imageUrl: string,
  _modelId?: string,
  onProgress?: (info: any) => void,
  opts: { target?: LocalOcrTarget; scanBarcodes?: boolean } = {},
): Promise<LocalOcrResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const elapsed = () => Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
  const target = opts.target ?? 'any';

  // 1. Fast 1D/2D barcode scan first (instant 100% accuracy on door-jamb VIN barcodes & QR codes)
  let barcodes: DecodedBarcode[] = [];
  let barcodeError: string | undefined;
  if (opts.scanBarcodes !== false) {
    const bc = await scanBarcodesLocalDetailed(imageUrl);
    barcodes = bc.barcodes;
    barcodeError = bc.error;
    if (target === 'vin' && barcodes.length > 0) {
      for (const b of barcodes) {
        const vin = extractVinFromBarcodeText(b.text);
        if (vin) {
          onProgress?.({ status: 'process', progress: 100 });
          return { generated_text: `VIN: ${vin}`, barcodes, engine: 'barcode', durationMs: elapsed() };
        }
      }
    }
  }

  const barcodePrefix = barcodes.length > 0
    ? `${barcodes.map(b => b.text).join('\n')}\n`
    : '';

  // 2. Primary on-device neural scene-text OCR: PaddleOCR PP-OCRv4 (handles plates, rotated stickers, receipts, W-2s)
  let paddleError: string | undefined;
  try {
    const ocr = await getPaddleOcrPipeline(onProgress);
    onProgress?.({ status: 'process', progress: 35 });
    const res = await ocr.detect(imageUrl);
    const items: Array<{ text?: string; mean?: number }> = Array.isArray(res) ? res : (res?.texts || []);
    let lines = items.map(it => String(it?.text || '').trim()).filter(Boolean);

    // If scanning a VIN and pass 1 found no 17-char VIN candidate, run an inverted/auto-contrast pass for light-on-dark windshield VINs
    if (target === 'vin') {
      const joined = lines.join(' ').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!/[A-Z0-9]{17}/.test(joined)) {
        onProgress?.({ status: 'process', progress: 70 });
        const invUrl = await createInvertedContrastVariantUrl(imageUrl);
        if (invUrl) {
          try {
            const invRes = await ocr.detect(invUrl);
            const invItems: Array<{ text?: string }> = Array.isArray(invRes) ? invRes : (invRes?.texts || []);
            const invLines = invItems.map(it => String(it?.text || '').trim()).filter(Boolean);
            lines = [...lines, ...invLines];
          } finally {
            URL.revokeObjectURL(invUrl);
          }
        }
      }
    }

    onProgress?.({ status: 'process', progress: 100 });
    return {
      generated_text: `${barcodePrefix}${lines.join('\n')}`.trim(),
      barcodes,
      engine: 'paddleocr',
      durationMs: elapsed(),
      ...(barcodeError ? { barcodeError } : {}),
    };
  } catch (err: any) {
    paddleError = err?.message ? String(err.message) : String(err || 'PaddleOCR failed');
    console.warn('[ocr] PaddleOCR unavailable, falling back to Tesseract.js:', err);
  }

  // 3. Fallback: self-hosted Tesseract.js
  try {
    const tesseractWorker = await getOcrPipeline(onProgress);
    if (!tesseractWorker) throw new Error('Failed to initialize local OCR engine.');
    const { data } = await tesseractWorker.recognize(imageUrl);
    return {
      generated_text: `${barcodePrefix}${data.text || ''}`.trim(),
      barcodes,
      engine: 'tesseract',
      durationMs: elapsed(),
      ...(barcodeError ? { barcodeError } : {}),
      ...(paddleError ? { paddleError } : {}),
    };
  } catch (err: any) {
    return {
      generated_text: barcodePrefix.trim(),
      barcodes,
      engine: 'tesseract',
      durationMs: elapsed(),
      ...(barcodeError ? { barcodeError } : {}),
      ...(paddleError ? { paddleError } : {}),
      tesseractError: err?.message ? String(err.message) : String(err || 'Tesseract failed'),
    };
  }
}

export function parseW2TextLocally(rawText: string) {
  const clean = rawText.replace(/\r/g, '\n');
  const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);

  const parsed = {
    employer_name: '',
    employer_ein: '',
    wages_box1: 0,
    fed_withholding_box2: 0,
    ss_wages_box3: 0,
    ss_withholding_box4: 0,
    medicare_wages_box5: 0,
    medicare_withholding_box6: 0,
    state_code: '',
    state_wages_box16: 0,
    state_withholding_box17: 0
  };

  // EIN regex: XX-XXXXXXX
  const einMatch = clean.match(/\b\d{2}-\d{7}\b/);
  if (einMatch) parsed.employer_ein = einMatch[0];

  // Helper to extract dollar amounts
  const extractAmountAfter = (patterns: RegExp[]): number => {
    for (const pat of patterns) {
      const match = clean.match(pat);
      if (match && match[1]) {
        const val = parseFloat(match[1].replace(/,/g, ''));
        if (!isNaN(val)) return val;
      }
    }
    return 0;
  };

  parsed.wages_box1 = extractAmountAfter([
    /(?:box\s*1|wages[,\s]+tips[,\s]+other)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*1)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  parsed.fed_withholding_box2 = extractAmountAfter([
    /(?:box\s*2|federal\s+income\s+tax)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*2)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  parsed.ss_wages_box3 = extractAmountAfter([
    /(?:box\s*3|social\s+security\s+wages)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*3)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  parsed.ss_withholding_box4 = extractAmountAfter([
    /(?:box\s*4|social\s+security\s+tax)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*4)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  parsed.medicare_wages_box5 = extractAmountAfter([
    /(?:box\s*5|medicare\s+wages)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*5)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  parsed.medicare_withholding_box6 = extractAmountAfter([
    /(?:box\s*6|medicare\s+tax)[\s\S]{0,30}\$?([0-9,]+\.[0-9]{2})/i,
    /(?:box\s*6)[\s:]*\$?([0-9,]+\.[0-9]{2})/i
  ]);

  // Try to find Employer Name near EIN or top lines
  for (const line of lines) {
    if (line.length > 3 && !/w-2|wage|tax statement|department|treasury|internal revenue|omb no/i.test(line)) {
      if (!/^\d/.test(line) && !line.includes('$')) {
        parsed.employer_name = line;
        break;
      }
    }
  }

  // State code regex (e.g. TX, CA, NY)
  const stateMatch = clean.match(/\b([A-Z]{2})\b\s+\$?[0-9,]+\.[0-9]{2}/);
  if (stateMatch) {
    parsed.state_code = stateMatch[1];
  }

  return parsed;
}
