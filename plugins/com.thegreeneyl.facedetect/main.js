// Face Detect - panel logic.
//
// Pipeline (all inside the plugin, no external tools):
//   1. For each clip on a video track, export stills (Exporter.exportSequenceFrame)
//      at several points across the clip (rate-based sampling).
//   2. Run face detection on each still (see detector.js): the native YuNet
//      addon when present, else the bundled pico.js fallback.
//   3. Apply the chosen output mode (see the "When done" dropdown):
//        keep     - ripple-delete clips that have no face (asks first)
//        range    - add a colored range marker on each clip that has a face
//        interval - add a marker at every analyzed frame (diagnostic)
//
// NOTE: Premiere exposes no API to set a per-clip label color (confirmed by
// Adobe - timeline clips only inherit their source bin item's color, which is
// shared across all instances). Markers are the reliable per-clip flag; the
// "keep" mode instead removes the unwanted clips outright.

const ppro = require("premierepro");
const fs = require("uxp").storage.localFileSystem;

const scanBtn = document.getElementById("scanBtn");
const logEl = document.getElementById("log");

// Collapsible sections (advanced sliders + log).
const advToggle = document.getElementById("advToggle");
const advBody = document.getElementById("advBody");
const logToggle = document.getElementById("logToggle");
const logBody = document.getElementById("logBody");

// Parameter sliders (Spectrum <sp-slider>; .value is a number).
const rateEl = document.getElementById("rate");
const minsizeEl = document.getElementById("minsize");
const thresholdEl = document.getElementById("threshold");
const rateVal = document.getElementById("rateVal");
const minsizeVal = document.getElementById("minsizeVal");
const thresholdVal = document.getElementById("thresholdVal");
const modeEl = document.getElementById("mode");

const STORAGE_KEY = "facedetect.settings.v3";

// Output mode (what to do after detecting). Mirrored in a variable because
// reading a Spectrum <sp-picker> value at click time can be unreliable.
//   keep     -> delete clips with no face (keep only faces); edits the timeline
//   range    -> add a range marker spanning each clip that has a face
//   interval -> add a marker at every analyzed frame (diagnostic)
const MODE_DEFAULT = "keep";
let selectedMode = MODE_DEFAULT;

// Time-based sampling: number of frames to check per clip = duration * rate,
// but never fewer than MIN (so we always see the start) nor more than MAX (so a
// very long clip can't blow up processing time).
const MIN_SAMPLES = 2;
const MAX_SAMPLES = 40;
function samplesForDuration(durSec, rate) {
    let n = Math.round(durSec * rate);
    if (n < MIN_SAMPLES) { n = MIN_SAMPLES; }
    if (n > MAX_SAMPLES) { n = MAX_SAMPLES; }
    return n;
}

// Marker color index used to flag clips with faces. Marker color indices are
// their own set (not the clip label colors); adjust to taste.
const FACE_MARKER_COLOR = 1;
const FACE_MARKER_TAG = "[Face]";
// Debug per-sample markers: green-ish for a hit, red-ish for a miss.
const DEBUG_MARKER_TAG = "[FaceDbg]";
const DEBUG_HIT_COLOR = 0;
const DEBUG_MISS_COLOR = 1;
// Export size fed to the detector. Smaller = faster; big enough to see faces.
const EXPORT_W = 640;
const EXPORT_H = 360;

// Reads the current slider values, pushes detection params into the detector,
// and returns the settings (incl. how many frames to sample per clip).
function applySettings() {
    const rate = parseFloat(rateEl.value) || 2;
    const minsize = parseInt(minsizeEl.value, 10) || 24;
    const threshold = parseFloat(thresholdEl.value) || 45;
    window.FaceDetector.setParams({ minsize: minsize, threshold: threshold });
    return { rate: rate, minsize: minsize, threshold: threshold };
}

function log(msg) {
    logEl.value += "\n" + msg;
    logEl.scrollTop = logEl.scrollHeight;
}
function resetLog(msg) {
    logEl.value = msg;
    logEl.scrollTop = logEl.scrollHeight;
}
function setBusy(busy) {
    scanBtn.disabled = busy;
}

// Logs which detection engine is active, and why if it fell back to pico.
function logDetector() {
    if (window.FaceDetector.isNativeAvailable()) {
        log("Detector: native YuNet (robust).");
    } else {
        log("Detector: pico.js (frontal-only fallback).");
        const err = window.FaceDetector.getNativeError();
        if (err) {
            log("  (native addon not loaded: " + err + ")");
        }
    }
}

function modeLabel(mode) {
    if (mode === "keep") { return "Keep only clips with a face (delete the rest)"; }
    if (mode === "range") { return "Mark face clips (range markers)"; }
    if (mode === "interval") { return "Mark every analyzed frame (diagnostic)"; }
    return mode;
}

function zeroPad(n) {
    return (n < 10 ? "0" : "") + n;
}

async function getProjectAndSequence() {
    const project = await ppro.Project.getActiveProject();
    if (!project) {
        throw new Error("No project open.");
    }
    const sequence = await project.getActiveSequence();
    if (!sequence) {
        throw new Error("No active sequence. Open a sequence first.");
    }
    return { project, sequence };
}

// Finds the first video track that actually has clips on it.
async function getFirstPopulatedVideoTrack(sequence) {
    const trackCount = await sequence.getVideoTrackCount();
    for (let t = 0; t < trackCount; t++) {
        const track = await sequence.getVideoTrack(t);
        const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
        if (items && items.length > 0) {
            return { track, items, index: t };
        }
    }
    throw new Error("No clips found on any video track.");
}

// Monotonic counter so every exported frame gets a unique filename. Reusing
// names across clips/samples races with Premiere still writing the previous
// file (export returns ok, but the file isn't there yet / can't be overwritten).
let _exportSeq = 0;

// Exports a still from the sequence at the given time (seconds) as a PNG and
// returns the UXP File entry. The detector decides how to read it (the native
// YuNet addon loads the file directly; the pico fallback decodes the PNG).
// Caller should delete the returned entry once done (see detectInClip).
function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
}

async function exportFrame(sequence, atSeconds, tmpFolder, baseName) {
    const dir = tmpFolder.nativePath;
    const time = ppro.TickTime.createWithSeconds(atSeconds);
    let lastErr = "unknown";

    // Premiere occasionally returns ok from exportSequenceFrame but never writes
    // the file (flaky under rapid back-to-back exports). Re-issue the whole
    // export a few times - with a fresh unique name each time - until one lands.
    for (let exportAttempt = 0; exportAttempt < 4; exportAttempt++) {
        // Unique name per export (basename + time + counter). filename = name
        // only, filepath = directory (a full path in the filename makes Premiere
        // write to a bad combined path and silently produce nothing).
        const fileName = baseName + "_" + Date.now().toString(36) + "_" + (_exportSeq++) + ".png";

        const ok = await ppro.Exporter.exportSequenceFrame(
            sequence, time, fileName, dir, EXPORT_W, EXPORT_H
        );
        if (!ok) {
            lastErr = "exportSequenceFrame returned false";
            await sleep(150);
            continue;
        }

        // Fetch the exact file we asked for, retrying while Premiere finishes
        // writing it (the call can return before the file is on disk).
        let entry = null;
        for (let attempt = 0; attempt < 8 && !entry; attempt++) {
            if (attempt > 0) {
                await sleep(120);
            }
            try {
                entry = await tmpFolder.getEntry(fileName);
            } catch (e) {
                entry = null;
            }
        }
        if (entry) {
            return entry;
        }
        lastErr = "file not written: " + fileName;
        await sleep(150);
    }
    throw new Error("export failed after retries (" + lastErr + ")");
}

// Formats a confidence score for display. YuNet scores are 0..1; pico scores
// are roughly 0..200, so render them differently.
function fmtScore(score, engine) {
    return engine === "yunet" ? score.toFixed(2) : score.toFixed(0);
}

// Returns the sequence times (seconds) to sample within a clip. Samples are
// placed at the centers of n equal slices, e.g. n=4 -> 12.5%, 37.5%, 62.5%,
// 87.5% of the way through. This avoids the exact cut boundaries, where an
// exported frame could land on a transition or the neighboring clip.
function sampleTimes(startSec, durSec, n) {
    if (n <= 1 || durSec <= 0) {
        return [startSec + durSec / 2];
    }
    const times = [];
    for (let i = 0; i < n; i++) {
        const frac = (i + 0.5) / n;
        times.push(startSec + frac * durSec);
    }
    return times;
}

// Samples several frames across a clip. Normally early-exits on the first face.
// When analyzeAll is true (debug), every sample is analyzed and recorded, so we
// get a per-sample result (time + hit/score) for marking the timeline.
// Returns { detected, maxScore, samplesRun, totalSamples, perSample: [...] }.
async function detectInClip(sequence, startSec, durSec, tmpFolder, baseName, rate, analyzeAll) {
    const times = sampleTimes(startSec, durSec, samplesForDuration(durSec, rate));
    let bestScore = 0;
    let detected = false;
    let engine = window.FaceDetector.getEngineName();
    const perSample = [];
    for (let i = 0; i < times.length; i++) {
        const entry = await exportFrame(sequence, times[i], tmpFolder, baseName + "_s" + (i + 1));
        let result;
        try {
            result = await window.FaceDetector.detectInImageFile(entry);
        } finally {
            try { await entry.delete(); } catch (e) { /* best-effort cleanup */ }
        }
        engine = result.engine || engine;
        if (result.maxScore > bestScore) {
            bestScore = result.maxScore;
        }
        perSample.push({ timeSec: times[i], detected: result.count > 0, score: result.maxScore, index: i + 1 });
        if (result.count > 0) {
            detected = true;
            if (!analyzeAll) {
                return { detected: true, maxScore: result.maxScore, samplesRun: i + 1, totalSamples: times.length, perSample: perSample, engine: engine };
            }
        }
    }
    return { detected: detected, maxScore: bestScore, samplesRun: times.length, totalSamples: times.length, perSample: perSample, engine: engine };
}

// --- Scan the whole track, applying the selected output mode as it goes -----
async function scanAndMark() {
    setBusy(true);
    setSection(logToggle, logBody, true); // reveal the log so progress is visible
    resetLog("Scanning...");
    try {
        const mode = selectedMode || MODE_DEFAULT;

        const { sequence } = await getProjectAndSequence();
        const { items, index } = await getFirstPopulatedVideoTrack(sequence);
        const settings = applySettings();
        log("Sequence: " + sequence.name);
        log("Video track V" + (index + 1) + " - " + items.length + " clips.");
        await window.FaceDetector.ensureNative();
        logDetector();
        log("Mode: " + modeLabel(mode) + ".");
        log("Settings: " + settings.rate.toFixed(1) + " samples/s (min " + MIN_SAMPLES +
            "/clip), min size " + settings.minsize + "px, threshold " + settings.threshold + ".");
        log("");

        const tmpFolder = await fs.getTemporaryFolder();
        if (mode === "keep") {
            await runKeepMode(index, items.length, settings, tmpFolder);
        } else {
            await runMarkerMode(mode, sequence, items, settings, tmpFolder);
        }
        log("Done.");
    } catch (e) {
        log("");
        log("ERROR: " + (e && e.message ? e.message : String(e)));
        log("(See the UXP Developer Tools console for the full stack.)");
    } finally {
        setBusy(false);
    }
}

// Marker modes (range / interval): clip positions don't change, so we iterate
// the snapshot and drop each clip's markers right after analyzing it, so they
// appear on the timeline one clip at a time.
async function runMarkerMode(mode, sequence, items, settings, tmpFolder) {
    const analyzeAll = (mode === "interval");
    let faces = 0;
    let markers = 0;

    for (let i = 0; i < items.length; i++) {
        const clip = items[i];
        const name = await clip.getName();
        const start = await clip.getStartTime();
        const end = await clip.getEndTime();
        const startSec = start.seconds;
        const durSec = end.seconds - startSec;

        try {
            const result = await detectInClip(sequence, startSec, durSec, tmpFolder, "facedetect_scan", settings.rate, analyzeAll);
            if (result.detected) {
                faces++;
                log("[" + (i + 1) + "/" + items.length + "] FACE  " + name +
                    "  (" + fmtScore(result.maxScore, result.engine) + " @ sample " + result.samplesRun + ")");
            } else {
                log("[" + (i + 1) + "/" + items.length + "] -     " + name);
            }

            if (analyzeAll) {
                const samples = [];
                for (let k = 0; k < result.perSample.length; k++) {
                    const ps = result.perSample[k];
                    samples.push({
                        timeSec: ps.timeSec,
                        detected: ps.detected,
                        scoreStr: fmtScore(ps.score, result.engine),
                        label: "c" + zeroPad(i + 1) + " s" + ps.index
                    });
                }
                await addDebugMarkersForClip(samples);
                markers += samples.length;
            } else if (result.detected) {
                await addFaceMarkerForClip({
                    startSec: startSec, durSec: durSec, name: name,
                    scoreStr: fmtScore(result.maxScore, result.engine)
                });
                markers++;
            }
        } catch (e) {
            log("[" + (i + 1) + "/" + items.length + "] skip  " + name +
                " (" + (e && e.message ? e.message : e) + ")");
        }
    }

    log("");
    log("Detected faces on " + faces + " of " + items.length + " clips.");
    if (mode === "interval") {
        log("Added " + markers + " markers (green = face, red = none).");
    } else {
        log("Added " + markers + " range markers (color index " + FACE_MARKER_COLOR + ").");
    }
}

// "Keep only faces" mode: delete each no-face clip (and its linked audio) the
// moment it's found, so the timeline collapses one clip at a time.
//
// Ripple deletes shift the later clips, so we can't iterate a stale snapshot.
// Instead we re-fetch the track every step and walk a cursor `i`: a kept clip
// advances the cursor; a deleted clip does NOT (the next clip slides into slot
// i). Each original clip is therefore examined exactly once.
async function runKeepMode(trackIndex, totalClips, settings, tmpFolder) {
    const CLIP = ppro.Constants.TrackItemType.CLIP;
    let processed = 0;
    let deletedV = 0;
    let deletedA = 0;
    let kept = 0;
    let i = 0;

    while (true) {
        const { sequence } = await getProjectAndSequence();
        const track = await sequence.getVideoTrack(trackIndex);
        const curItems = await track.getTrackItems(CLIP, false);
        if (!curItems || i >= curItems.length) { break; }

        const clip = curItems[i];
        const name = await clip.getName();
        const start = await clip.getStartTime();
        const end = await clip.getEndTime();
        const startSec = start.seconds;
        const endSec = end.seconds;
        processed++;

        let result = null;
        try {
            result = await detectInClip(sequence, startSec, endSec - startSec, tmpFolder, "facedetect_scan", settings.rate, false);
        } catch (e) {
            // Couldn't analyze -> treat as "unknown", keep it, move on.
            log("[" + processed + "/" + totalClips + "] skip  " + name +
                " (" + (e && e.message ? e.message : e) + ", kept)");
            kept++; i++;
            if (processed > totalClips + 2) { break; }
            continue;
        }

        if (result.detected) {
            log("[" + processed + "/" + totalClips + "] FACE  " + name +
                "  (" + fmtScore(result.maxScore, result.engine) + " @ sample " + result.samplesRun + ")");
            kept++; i++;
        } else {
            const res = await deleteOneClipAt(sequence, trackIndex, startSec, endSec);
            if (res.video > 0) {
                deletedV += res.video;
                deletedA += res.audio;
                log("[" + processed + "/" + totalClips + "] del   " + name +
                    (res.audio > 0 ? "  (+" + res.audio + " audio)" : ""));
                // Don't advance: the next clip has slid into slot i.
            } else {
                log("[" + processed + "/" + totalClips + "] del?  " + name +
                    " (could not delete, left in place)");
                i++;
            }
        }

        if (processed > totalClips + 2) { break; } // safety against a runaway loop
    }

    log("");
    let msg = "Deleted " + deletedV + " clip" + (deletedV === 1 ? "" : "s") + " with no face";
    if (deletedA > 0) {
        msg += " (+ " + deletedA + " linked audio clip" + (deletedA === 1 ? "" : "s") + ")";
    }
    msg += ". Kept " + kept + ".";
    log(msg);
}

// Deletes one video clip (matched by its start/end, within ~1 frame) plus its
// linked audio (same boundary match on every audio track), ripple, in a single
// transaction. Returns how many video/audio items were removed.
async function deleteOneClipAt(sequence, trackIndex, vStart, vEnd) {
    const project = await ppro.Project.getActiveProject();
    const CLIP = ppro.Constants.TrackItemType.CLIP;
    const TOL = 0.01; // seconds; < one frame at normal rates

    const track = await sequence.getVideoTrack(trackIndex);
    const items = await track.getTrackItems(CLIP, false);
    let vItem = null;
    for (let a = 0; a < items.length; a++) {
        const s = await items[a].getStartTime();
        const e = await items[a].getEndTime();
        if (Math.abs(s.seconds - vStart) <= TOL && Math.abs(e.seconds - vEnd) <= TOL) {
            vItem = items[a];
            break;
        }
    }
    if (!vItem) { return { video: 0, audio: 0 }; }

    const audioItems = [];
    const audioCount = await sequence.getAudioTrackCount();
    for (let t = 0; t < audioCount; t++) {
        const atrack = await sequence.getAudioTrack(t);
        const aitems = await atrack.getTrackItems(CLIP, false);
        for (let a = 0; a < aitems.length; a++) {
            const s = await aitems[a].getStartTime();
            const e = await aitems[a].getEndTime();
            if (Math.abs(s.seconds - vStart) <= TOL && Math.abs(e.seconds - vEnd) <= TOL) {
                audioItems.push(aitems[a]);
            }
        }
    }

    // Build selection + remove action inside the lock (PPro 26.3+ requires the
    // editor/selection feeding create*Action to originate in the locked scope).
    let count = 0;
    project.lockedAccess(function () {
        let selection = null;
        ppro.TrackItemSelection.createEmptySelection(function (sel) {
            selection = sel;
            selection.addItem(vItem, true);
            count++;
            for (let a = 0; a < audioItems.length; a++) {
                selection.addItem(audioItems[a], true);
            }
        });
        if (!selection || count === 0) { return; }

        const editor = ppro.SequenceEditor.getEditor(sequence);
        project.executeTransaction(function (compoundAction) {
            compoundAction.addAction(
                editor.createRemoveItemsAction(selection, true, ppro.Constants.MediaType.VIDEO)
            );
        }, "Delete clip without face");
    });
    return { video: count, audio: audioItems.length };
}

// Adds + colors one clip's per-sample debug markers (green hit / red miss).
// Add and color are two transactions; the marker list / comments are read
// between them (those getters are synchronous), then color actions are created
// inside the lock as PPro requires. Only this clip's markers are touched (they
// carry a unique "cNN sM" label), so re-running across clips never re-colors.
async function addDebugMarkersForClip(samples) {
    if (!samples || samples.length === 0) { return; }
    const project = await ppro.Project.getActiveProject();
    const sequence = await project.getActiveSequence();
    const markersObj = await ppro.Markers.getMarkers(sequence);
    const commentMarkerType = ppro.Marker.MARKER_TYPE_COMMENT;
    const zeroDur = ppro.TickTime.TIME_ZERO;

    project.lockedAccess(function () {
        project.executeTransaction(function (compoundAction) {
            for (let i = 0; i < samples.length; i++) {
                const s = samples[i];
                const startTime = ppro.TickTime.createWithSeconds(s.timeSec);
                const tag = s.detected ? " HIT " : " MISS ";
                const comment = DEBUG_MARKER_TAG + " " + s.label + tag + "(" + s.scoreStr + ")";
                const name = s.detected ? "face" : "no-face";
                compoundAction.addAction(markersObj.createAddMarkerAction(
                    name, commentMarkerType, startTime, zeroDur, comment));
            }
        }, "Add debug markers");
    });

    try {
        const all = await markersObj.getMarkers();
        const toColor = []; // { marker, colorIndex }
        for (let j = 0; j < all.length; j++) {
            const comment = await all[j].getComments();
            if (!comment) { continue; }
            for (let i = 0; i < samples.length; i++) {
                // label + " " keeps "c01 s1" from matching "c01 s11".
                if (comment.indexOf(samples[i].label + " ") >= 0) {
                    toColor.push({ marker: all[j], colorIndex: samples[i].detected ? DEBUG_HIT_COLOR : DEBUG_MISS_COLOR });
                    break;
                }
            }
        }
        if (toColor.length > 0) {
            project.lockedAccess(function () {
                project.executeTransaction(function (compoundAction) {
                    for (let i = 0; i < toColor.length; i++) {
                        compoundAction.addAction(toColor[i].marker.createSetColorByIndexAction(toColor[i].colorIndex));
                    }
                }, "Color debug markers");
            });
        }
    } catch (e) {
        log("(Debug markers added, but coloring failed: " + (e && e.message ? e.message : e) + ")");
    }
}

// Adds + colors a single range marker for one detected clip. Matched for
// coloring by start time (each clip starts at a unique position).
async function addFaceMarkerForClip(d) {
    const project = await ppro.Project.getActiveProject();
    const sequence = await project.getActiveSequence();
    const markersObj = await ppro.Markers.getMarkers(sequence);
    const commentMarkerType = ppro.Marker.MARKER_TYPE_COMMENT;
    const comment = FACE_MARKER_TAG + " " + d.name + " (" + d.scoreStr + ")";

    project.lockedAccess(function () {
        project.executeTransaction(function (compoundAction) {
            const startTime = ppro.TickTime.createWithSeconds(d.startSec);
            const duration = ppro.TickTime.createWithSeconds(Math.max(d.durSec, 0.04));
            compoundAction.addAction(markersObj.createAddMarkerAction(
                "Face", commentMarkerType, startTime, duration, comment));
        }, "Add face marker");
    });

    try {
        const all = await markersObj.getMarkers();
        const toColor = [];
        for (let j = 0; j < all.length; j++) {
            const st = await all[j].getStart();
            const ci = await all[j].getColorIndex();
            if (Math.abs(st.seconds - d.startSec) <= 0.05 && ci !== FACE_MARKER_COLOR) {
                toColor.push(all[j]);
            }
        }
        if (toColor.length > 0) {
            project.lockedAccess(function () {
                project.executeTransaction(function (compoundAction) {
                    for (let i = 0; i < toColor.length; i++) {
                        compoundAction.addAction(toColor[i].createSetColorByIndexAction(FACE_MARKER_COLOR));
                    }
                }, "Color face marker");
            });
        }
    } catch (e) {
        log("(Marker added, but coloring failed: " + (e && e.message ? e.message : e) + ")");
    }
}

// --- Slider readouts + persistence ------------------------------------------
// Two-way binds an editable text readout to its slider (Premiere-style): drag
// the slider to update the field, or click the field and type to move the
// slider. Typed values are clamped to the slider's min/max and snapped to step.
function bindEditable(slider, input, fmt, after) {
    function pushToInput() { input.value = fmt(parseFloat(slider.value)); }
    function pullFromInput() {
        let v = parseFloat(input.value);
        if (isNaN(v)) { pushToInput(); return; }
        const min = parseFloat(slider.min);
        const max = parseFloat(slider.max);
        const step = parseFloat(slider.step);
        const base = isNaN(min) ? 0 : min;
        if (!isNaN(step) && step > 0) {
            v = Math.round((v - base) / step) * step + base;
            v = parseFloat(v.toFixed(4));
        }
        if (!isNaN(min) && v < min) { v = min; }
        if (!isNaN(max) && v > max) { v = max; }
        slider.value = v;
        pushToInput();
        if (after) { after(); }
    }
    slider.addEventListener("input", function () { pushToInput(); if (after) { after(); } });
    slider.addEventListener("change", function () { pushToInput(); if (after) { after(); } });
    input.addEventListener("change", pullFromInput);
    input.addEventListener("blur", pullFromInput);
    input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); pullFromInput(); input.blur(); }
    });
    input.addEventListener("focus", function () { try { input.select(); } catch (e) { /* ignore */ } });
    pushToInput();
}

function refreshReadouts() {
    rateVal.value = (parseFloat(rateEl.value) || 0).toFixed(1);
    minsizeVal.value = String(Math.round(parseFloat(minsizeEl.value) || 0));
    thresholdVal.value = String(Math.round(parseFloat(thresholdEl.value) || 0));
}

function saveSettings() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
            rate: rateEl.value,
            minsize: minsizeEl.value,
            threshold: thresholdEl.value,
            mode: selectedMode
        }));
    } catch (e) { /* non-fatal */ }
}

function loadSettings() {
    try {
        const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (s) {
            if (s.rate != null) rateEl.value = s.rate;
            if (s.minsize != null) minsizeEl.value = s.minsize;
            if (s.threshold != null) thresholdEl.value = s.threshold;
            if (s.mode != null) selectedMode = s.mode;
        }
    } catch (e) { /* use defaults */ }
    // Reflect the mode into the picker.
    try { modeEl.value = selectedMode; } catch (e) { /* ignore */ }
}

bindEditable(rateEl, rateVal, function (v) { return (isNaN(v) ? 0 : v).toFixed(1); }, saveSettings);
bindEditable(minsizeEl, minsizeVal, function (v) { return String(Math.round(isNaN(v) ? 0 : v)); }, saveSettings);
bindEditable(thresholdEl, thresholdVal, function (v) { return String(Math.round(isNaN(v) ? 0 : v)); }, saveSettings);

modeEl.addEventListener("change", function (e) {
    const v = (e && e.target && e.target.value) || modeEl.value;
    if (v) { selectedMode = v; }
    saveSettings();
});

function setSection(headEl, bodyEl, open) {
    if (open) { bodyEl.classList.remove("collapsed"); }
    else { bodyEl.classList.add("collapsed"); }
    const tri = headEl.querySelector(".tri");
    if (tri) { tri.innerHTML = open ? "&#9660;" : "&#9654;"; } // ▼ / ▶
}
function toggleSection(headEl, bodyEl) {
    setSection(headEl, bodyEl, bodyEl.classList.contains("collapsed"));
}

advToggle.addEventListener("click", function () { toggleSection(advToggle, advBody); });
logToggle.addEventListener("click", function () { toggleSection(logToggle, logBody); });

loadSettings();
refreshReadouts();

scanBtn.addEventListener("click", scanAndMark);
