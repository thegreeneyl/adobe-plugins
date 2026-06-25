// Face detection for the UXP panel, with two interchangeable back-ends:
//
//   1. ROBUST (preferred): a native "Hybrid" .uxpaddon (facedetect.uxpaddon)
//      that wraps OpenCV's YuNet FaceDetectorYN. It detects frontal AND
//      profile / 3-4 / tilted faces. It's used automatically when the compiled
//      addon is present next to this plugin (see native/NATIVE_BUILD.md).
//
//   2. FALLBACK: pico.js, a ~200-line pure-JS decision-tree cascade. WebAssembly
//      is not officially supported in UXP (no async WASM compile, no threads),
//      so pico is the no-dependency option that always runs. It only finds
//      roughly frontal faces, but answers "does this clip show a face?" when the
//      native addon hasn't been built for this machine yet.
//
// Both paths expose the same result shape via detectInImageFile(entry):
//   { count, maxScore, faces:[{ row, col, size, score }], engine }
//
// `pico` is provided as a global by lib/pico.js (loaded before this file).

const _fs = require("uxp").storage.localFileSystem;
const _formats = require("uxp").storage.formats;

// --- Native addon (robust YuNet path) ---------------------------------------
// The compiled addon is built from native/src/facedetect.cpp and named
// "facedetect.uxpaddon". It's declared via the manifest "addon" field and lives
// in per-architecture folders (mac/arm64, mac/x64, win/x64); UXP picks the right
// one. require() resolves by the manifest addon name. If the addon isn't present
// (manifest "addon" field absent, or load fails), we fall back to pico.js.
const _NATIVE_MODULE = "facedetect.uxpaddon";
const _MODEL_NAME = "face_detection_yunet_2023mar.onnx";

let _nativeChecked = false;
let _native = null;
let _nativeError = null;
let _modelPath = null;

// Loads the native addon once. require() for a .uxpaddon returns a PROMISE in
// UXP (see the SDK sample: `await require("...uxpaddon")`), so this must be
// awaited. Cached after the first call. Safe to await repeatedly.
async function ensureNative() {
    if (_nativeChecked) {
        return _native;
    }
    _nativeChecked = true;
    try {
        const mod = await require(_NATIVE_MODULE);
        if (mod && typeof mod.detect === "function") {
            _native = mod;
        } else {
            _native = null;
            _nativeError = "addon loaded but has no detect() function";
        }
    } catch (e) {
        _native = null;
        _nativeError = (e && e.message) ? e.message : String(e);
    }
    return _native;
}

// Synchronous status accessors. Only meaningful after ensureNative() has run
// (main.js awaits it before logging / detecting).
function isNativeAvailable() {
    return _native != null;
}

function getNativeError() {
    return _nativeError;
}

function getEngineName() {
    return _native ? "yunet" : "pico";
}

// Absolute filesystem path of the bundled YuNet model (cached).
async function getModelPath() {
    if (_modelPath) {
        return _modelPath;
    }
    const pluginFolder = await _fs.getPluginFolder();
    const modelsFolder = await pluginFolder.getEntry("models");
    const modelFile = await modelsFolder.getEntry(_MODEL_NAME);
    _modelPath = modelFile.nativePath;
    return _modelPath;
}

// --- Tunables (live-adjustable from the panel via setParams) ----------------
// threshold: pico's confidence score for a clustered detection. Higher = stricter
//   (fewer false faces, more misses). The upstream demo uses ~50.
// run.minsize/maxsize: smallest/largest face (px) to look for.
// run.shiftfactor: scan step as a fraction of the window. run.scalefactor: how
//   much the window grows each pass. iou: overlap merge threshold.
const _settings = {
    threshold: 45.0,
    iou: 0.2,
    run: {
        shiftfactor: 0.1,
        scalefactor: 1.1,
        minsize: 24,
        maxsize: 1000
    }
};

function setParams(p) {
    if (!p) return;
    if (p.threshold != null) _settings.threshold = p.threshold;
    if (p.iou != null) _settings.iou = p.iou;
    if (p.minsize != null) _settings.run.minsize = p.minsize;
    if (p.maxsize != null) _settings.run.maxsize = p.maxsize;
    if (p.shiftfactor != null) _settings.run.shiftfactor = p.shiftfactor;
    if (p.scalefactor != null) _settings.run.scalefactor = p.scalefactor;
}

function getParams() {
    return {
        threshold: _settings.threshold,
        iou: _settings.iou,
        minsize: _settings.run.minsize,
        maxsize: _settings.run.maxsize,
        shiftfactor: _settings.run.shiftfactor,
        scalefactor: _settings.run.scalefactor
    };
}

let _classifyRegion = null; // cached unpacked cascade

// Loads and unpacks the facefinder cascade that ships in the plugin's lib/
// folder. Cached after the first call.
async function loadCascade() {
    if (_classifyRegion) {
        return _classifyRegion;
    }
    const pluginFolder = await _fs.getPluginFolder();
    const libFolder = await pluginFolder.getEntry("lib");
    const cascadeFile = await libFolder.getEntry("facefinder");
    const buffer = await cascadeFile.read({ format: _formats.binary });
    const bytes = new Uint8Array(buffer);
    _classifyRegion = pico.unpack_cascade(bytes);
    return _classifyRegion;
}

// Decodes an uncompressed 24- or 32-bit BMP (what Premiere's exportSequenceFrame
// writes for ".bmp") into a top-down grayscale image that pico can consume.
// Returns { pixels: Uint8Array, nrows, ncols, ldim }.
function decodeBmpToGray(arrayBuffer) {
    const dv = new DataView(arrayBuffer);

    if (dv.getUint8(0) !== 0x42 || dv.getUint8(1) !== 0x4d) {
        throw new Error("Not a BMP file (bad magic).");
    }
    const dataOffset = dv.getUint32(10, true);
    const dibSize = dv.getUint32(14, true);
    const width = dv.getInt32(18, true);
    const heightRaw = dv.getInt32(22, true);
    const bitCount = dv.getUint16(28, true);
    const compression = dibSize >= 40 ? dv.getUint32(30, true) : 0;

    if (compression !== 0) {
        throw new Error("Compressed BMP not supported (compression=" + compression + ").");
    }
    if (bitCount !== 24 && bitCount !== 32) {
        throw new Error("Unsupported BMP bit depth: " + bitCount);
    }

    const topDown = heightRaw < 0;
    const height = Math.abs(heightRaw);
    const bytesPerPixel = bitCount / 8;
    // BMP rows are padded to a multiple of 4 bytes.
    const rowSize = Math.floor((bitCount * width + 31) / 32) * 4;

    const gray = new Uint8Array(width * height);
    const u8 = new Uint8Array(arrayBuffer);

    for (let y = 0; y < height; y++) {
        // BMP is bottom-up unless height is negative.
        const srcRow = topDown ? y : (height - 1 - y);
        let src = dataOffset + srcRow * rowSize;
        let dst = y * width;
        for (let x = 0; x < width; x++) {
            const b = u8[src];
            const g = u8[src + 1];
            const r = u8[src + 2];
            // Rec. 601 luma.
            gray[dst] = (0.299 * r + 0.587 * g + 0.114 * b) | 0;
            src += bytesPerPixel;
            dst += 1;
        }
    }

    return { pixels: gray, nrows: height, ncols: width, ldim: width };
}

// Decodes an 8-bit PNG (non-interlaced; grayscale, RGB or RGBA) into a top-down
// grayscale image for pico. Premiere's exportSequenceFrame(".png") writes this.
// Uses pako (global, loaded from lib/pako.min.js) for the zlib inflate.
function decodePngToGray(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    // PNG signature.
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) {
        if (u8[i] !== sig[i]) {
            throw new Error("Not a PNG file (bad signature).");
        }
    }
    const dv = new DataView(arrayBuffer);

    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idatParts = [];

    let p = 8;
    while (p < u8.length) {
        const len = dv.getUint32(p, false);
        const type =
            String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
        const dataStart = p + 8;

        if (type === "IHDR") {
            width = dv.getUint32(dataStart, false);
            height = dv.getUint32(dataStart + 4, false);
            bitDepth = u8[dataStart + 8];
            colorType = u8[dataStart + 9];
            interlace = u8[dataStart + 12];
        } else if (type === "IDAT") {
            idatParts.push(u8.slice(dataStart, dataStart + len));
        } else if (type === "IEND") {
            break;
        }
        p = dataStart + len + 4; // skip data + CRC
    }

    if (bitDepth !== 8) {
        throw new Error("Unsupported PNG bit depth: " + bitDepth);
    }
    if (interlace !== 0) {
        throw new Error("Interlaced PNG not supported.");
    }
    const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
    const channels = channelsByType[colorType];
    if (!channels) {
        throw new Error("Unsupported PNG color type: " + colorType);
    }

    // Concatenate IDAT chunks and inflate.
    let total = 0;
    for (let i = 0; i < idatParts.length; i++) {
        total += idatParts[i].length;
    }
    const comp = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < idatParts.length; i++) {
        comp.set(idatParts[i], off);
        off += idatParts[i].length;
    }
    const raw = pako.inflate(comp);

    // Reconstruct scanlines (each prefixed by a filter-type byte), unfiltering
    // per the PNG spec, then collapse to grayscale luma.
    const bpp = channels; // bytes per pixel at 8-bit depth
    const rowBytes = width * channels;
    const recon = new Uint8Array(height * rowBytes);
    let src = 0;

    function paeth(a, b, c) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        if (pa <= pb && pa <= pc) return a;
        if (pb <= pc) return b;
        return c;
    }

    for (let y = 0; y < height; y++) {
        const filter = raw[src++];
        const rowStart = y * rowBytes;
        const prevStart = rowStart - rowBytes;
        for (let i = 0; i < rowBytes; i++) {
            const x = raw[src++];
            const a = i >= bpp ? recon[rowStart + i - bpp] : 0;
            const b = y > 0 ? recon[prevStart + i] : 0;
            const c = y > 0 && i >= bpp ? recon[prevStart + i - bpp] : 0;
            let val;
            switch (filter) {
                case 0: val = x; break;
                case 1: val = x + a; break;
                case 2: val = x + b; break;
                case 3: val = x + ((a + b) >> 1); break;
                case 4: val = x + paeth(a, b, c); break;
                default: throw new Error("Bad PNG filter type: " + filter);
            }
            recon[rowStart + i] = val & 0xff;
        }
    }

    const gray = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        let s = y * rowBytes;
        let d = y * width;
        for (let x = 0; x < width; x++) {
            let lum;
            if (channels === 1 || channels === 2) {
                lum = recon[s];
            } else {
                lum = (0.299 * recon[s] + 0.587 * recon[s + 1] + 0.114 * recon[s + 2]) | 0;
            }
            gray[d] = lum;
            s += channels;
            d += 1;
        }
    }

    return { pixels: gray, nrows: height, ncols: width, ldim: width };
}

// Runs detection on a decoded grayscale image.
// Returns { count, maxScore, faces: [{ row, col, size, score }] }.
async function detectInGrayImage(image) {
    const classify = await loadCascade();
    const dets = pico.run_cascade(image, classify, _settings.run);
    const clusters = pico.cluster_detections(dets, _settings.iou);

    const faces = [];
    let maxScore = 0;
    for (let i = 0; i < clusters.length; i++) {
        const score = clusters[i][3];
        if (score > _settings.threshold) {
            faces.push({ row: clusters[i][0], col: clusters[i][1], size: clusters[i][2], score: score });
            if (score > maxScore) {
                maxScore = score;
            }
        }
    }
    return { count: faces.length, maxScore: maxScore, faces: faces };
}

// Runs the native YuNet detector on an image file and normalizes its JSON
// response into the common result shape. Honors the min-face-size slider by
// dropping boxes shorter than _settings.run.minsize (px, at export resolution),
// and maps the panel's threshold (pico scale, ~5-150) onto YuNet's 0..1
// confidence by dividing by 100 (e.g. 60 -> 0.60), clamped to a sane range.
async function detectWithNative(native, entry) {
    const modelPath = await getModelPath();
    const score = Math.max(0.05, Math.min(0.99, _settings.threshold / 100));

    let json;
    try {
        json = native.detect(modelPath, entry.nativePath, score);
    } catch (e) {
        throw new Error("native detect threw: " + (e && e.message ? e.message : e));
    }
    let parsed;
    try {
        parsed = JSON.parse(json);
    } catch (e) {
        throw new Error("native returned non-JSON: " + String(json).slice(0, 120));
    }
    if (parsed.error) {
        throw new Error("native: " + parsed.error);
    }

    const minH = _settings.run.minsize;
    const list = parsed.faces || [];
    const faces = [];
    let maxScore = 0;
    for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (f.h >= minH) {
            // Map to pico's {row,col,size} so downstream code is engine-agnostic.
            faces.push({ row: f.y, col: f.x, size: f.h, score: f.score });
            if (f.score > maxScore) {
                maxScore = f.score;
            }
        }
    }
    return { count: faces.length, maxScore: maxScore, faces: faces, engine: "yunet" };
}

// Detects faces in an exported still (a UXP File entry). Uses the native YuNet
// addon when available, otherwise decodes the PNG and runs pico.js.
async function detectInImageFile(entry) {
    const native = await ensureNative();
    if (native) {
        return detectWithNative(native, entry);
    }
    const buffer = await entry.read({ format: _formats.binary });
    const image = decodePngToGray(buffer);
    const result = await detectInGrayImage(image);
    result.engine = "pico";
    return result;
}

// Expose on the global so main.js can call it (UXP shares script scope).
window.FaceDetector = {
    loadCascade: loadCascade,
    decodeBmpToGray: decodeBmpToGray,
    decodePngToGray: decodePngToGray,
    detectInGrayImage: detectInGrayImage,
    detectInImageFile: detectInImageFile,
    ensureNative: ensureNative,
    isNativeAvailable: isNativeAvailable,
    getNativeError: getNativeError,
    getEngineName: getEngineName,
    setParams: setParams,
    getParams: getParams
};
