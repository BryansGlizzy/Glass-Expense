// Copies self-hosted on-device OCR & barcode assets (PaddleOCR PP-OCRv4 ONNX, ONNX Runtime Web WASM,
// ZXing WASM barcode reader, and Tesseract.js fallback) into public/vendor/*
// so on-device OCR & barcode scanning are 100% self-hosted (no third-party CDN fetches, works offline, CSP stays strict).
// Runs automatically before `dev` and `build`. Output is gitignored.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outTess = path.join(root, 'public', 'vendor', 'tesseract');
const outOcr = path.join(root, 'public', 'vendor', 'ocr');
const nm = path.join(root, 'node_modules');

const copies = [
  // Tesseract.js fallback
  [path.join(nm, 'tesseract.js', 'dist', 'worker.min.js'), path.join(outTess, 'worker.min.js')],
  ...['tesseract-core-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-relaxedsimd-lstm'].map(f => [
    path.join(nm, 'tesseract.js-core', `${f}.wasm.js`),
    path.join(outTess, 'core', `${f}.wasm.js`),
  ]),
  [path.join(nm, '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'), path.join(outTess, 'lang', 'eng.traineddata.gz')],

  // PaddleOCR PP-OCRv4 ONNX models
  ...['ch_PP-OCRv4_det_infer.onnx', 'ch_PP-OCRv4_rec_infer.onnx', 'ppocr_keys_v1.txt'].map(f => [
    path.join(nm, '@gutenye', 'ocr-models', 'assets', f),
    path.join(outOcr, 'models', f),
  ]),

  // ONNX Runtime Web WASM runtime
  ...[
    'ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm',
    'ort-wasm-simd-threaded.jsep.mjs',
    'ort-wasm-simd-threaded.jsep.wasm',
  ].map(f => [
    path.join(nm, 'onnxruntime-web', 'dist', f),
    path.join(outOcr, 'ort', f),
  ]),

  // ZXing WASM 1D/2D barcode reader (Code 39, Code 128, QR, DataMatrix, PDF417)
  [path.join(nm, 'zxing-wasm', 'dist', 'reader', 'zxing_reader.wasm'), path.join(outOcr, 'zxing_reader.wasm')],
];

let copied = 0;
for (const [src, dest] of copies) {
  if (!fs.existsSync(src)) {
    console.error(`copy-ocr-assets: missing ${path.relative(root, src)} (run npm ci)`);
    process.exit(1);
  }
  const stale = !fs.existsSync(dest) || fs.statSync(dest).size !== fs.statSync(src).size;
  if (stale) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied++;
  }
}
console.log(`copy-ocr-assets: ${copied ? `copied ${copied} file(s)` : 'up to date'} -> public/vendor/{tesseract,ocr}`);
