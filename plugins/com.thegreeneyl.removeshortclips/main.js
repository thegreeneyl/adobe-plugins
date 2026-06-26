// Remove Short Clips - panel logic.
//
// Removes every video clip whose timeline duration is below a threshold, on
// ALL video tracks, rippling each track so its gaps close (mirrors the original
// remove_clips_shorter_than.jsx behavior). For each removed video clip, only the
// audio clips that line up with it (exact start/end boundary match, like the
// facedetect plugin) are removed too, so no orphan audio is left behind.
//
// There is intentionally no track picker and no "also delete audio" toggle:
// every track is processed, and linked audio is always removed with its clip.

const ppro = require("premierepro");

const applyBtn = document.getElementById("applyBtn");
const previewEl = document.getElementById("preview");
const logEl = document.getElementById("log");

const thresholdEl = document.getElementById("threshold");
const thresholdVal = document.getElementById("thresholdVal");

const logToggle = document.getElementById("logToggle");
const logBody = document.getElementById("logBody");

const STORAGE_KEY = "removeshortclips.settings.v1";
const DEFAULT_THRESHOLD = 3;

// Boundary match tolerance for linking audio to a video clip (< one frame at
// normal rates). Same value the facedetect plugin uses.
const TOL = 0.01;

function log(msg) {
    logEl.value += "\n" + msg;
    logEl.scrollTop = logEl.scrollHeight;
}
function resetLog(msg) {
    logEl.value = msg;
    logEl.scrollTop = logEl.scrollHeight;
}
function setBusy(busy) {
    applyBtn.disabled = busy;
}
function getThreshold() {
    const v = parseFloat(thresholdEl.value);
    return (isNaN(v) || v <= 0) ? DEFAULT_THRESHOLD : v;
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

// --- Preview ----------------------------------------------------------------
// Counts how many clips (across all video tracks) are shorter than the
// threshold without changing anything, using the exact same predicate as the
// removal pass so the preview is accurate.
async function computePreview(threshold) {
    const CLIP = ppro.Constants.TrackItemType.CLIP;
    const { sequence } = await getProjectAndSequence();
    const trackCount = await sequence.getVideoTrackCount();

    let total = 0;
    let toRemove = 0;
    let tracksAffected = 0;

    for (let t = 0; t < trackCount; t++) {
        const track = await sequence.getVideoTrack(t);
        const items = await track.getTrackItems(CLIP, false);
        let shortOnTrack = 0;
        for (let i = 0; i < items.length; i++) {
            total++;
            const start = await items[i].getStartTime();
            const end = await items[i].getEndTime();
            if (end.seconds - start.seconds < threshold) {
                shortOnTrack++;
            }
        }
        if (shortOnTrack > 0) { tracksAffected++; }
        toRemove += shortOnTrack;
    }

    return { total, toRemove, tracksAffected, sequenceName: sequence.name };
}

let _previewTimer = null;
let _previewing = false;
let _previewQueued = false;

function schedulePreview() {
    if (_previewTimer) { clearTimeout(_previewTimer); }
    _previewTimer = setTimeout(refreshPreview, 200);
}

async function refreshPreview() {
    if (_previewing) { _previewQueued = true; return; }
    _previewing = true;
    try {
        const threshold = getThreshold();
        const r = await computePreview(threshold);
        previewEl.innerHTML =
            "<span class=\"count\">" + r.toRemove + "</span> of " + r.total +
            " clip" + (r.total === 1 ? "" : "s") + " shorter than " +
            threshold.toFixed(1) + "s will be removed" +
            (r.toRemove > 0 ? " (on " + r.tracksAffected + " track" + (r.tracksAffected === 1 ? "" : "s") + ")" : "") + ".";
    } catch (e) {
        previewEl.textContent = (e && e.message) ? e.message : String(e);
    } finally {
        _previewing = false;
        if (_previewQueued) { _previewQueued = false; refreshPreview(); }
    }
}

// UXP doesn't reliably fire focus / visibility / "active sequence changed"
// events for docked panels, so we poll instead. To keep polling cheap we first
// compute a lightweight signature (project present? + sequence name + video
// clip count + threshold) and only run the full preview (which reads every
// clip's in/out point) when that signature actually changes.
let _sigCache = null;
async function previewSignature() {
    const project = await ppro.Project.getActiveProject();
    if (!project) { return "noproject"; }
    const sequence = await project.getActiveSequence();
    if (!sequence) { return "noseq"; }
    const CLIP = ppro.Constants.TrackItemType.CLIP;
    const trackCount = await sequence.getVideoTrackCount();
    let total = 0;
    for (let t = 0; t < trackCount; t++) {
        const track = await sequence.getVideoTrack(t);
        const items = await track.getTrackItems(CLIP, false);
        total += items ? items.length : 0;
    }
    return sequence.name + "|" + trackCount + "|" + total + "|" + getThreshold();
}

async function pollPreview() {
    if (_previewing) { return; }
    let sig;
    try { sig = await previewSignature(); }
    catch (e) { sig = "err"; }
    if (sig !== _sigCache) {
        _sigCache = sig;
        refreshPreview();
    }
}

// --- Removal ----------------------------------------------------------------
// Deletes one video clip (matched by its start/end, within ~1 frame) plus its
// linked audio (same boundary match on every audio track), ripple, in a single
// transaction. Returns how many video/audio items were removed.
async function deleteOneClipAt(sequence, trackIndex, vStart, vEnd) {
    const project = await ppro.Project.getActiveProject();
    const CLIP = ppro.Constants.TrackItemType.CLIP;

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
    // ripple = true closes the gap left by the removed items.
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
        }, "Remove short clip");
    });
    return { video: count, audio: audioItems.length };
}

// Removes the short clips on one video track. Ripple deletes shift the later
// clips, so we can't iterate a stale snapshot: we re-fetch the track every step
// and walk a cursor `i`. A kept clip advances the cursor; a deleted clip does
// NOT (the next clip slides into slot i). Each original clip is examined once.
async function deleteShortClipsOnTrack(trackIndex, threshold, trackLabel) {
    const CLIP = ppro.Constants.TrackItemType.CLIP;

    // Snapshot the starting count for progress logging + a runaway guard.
    let totalClips = 0;
    {
        const { sequence } = await getProjectAndSequence();
        const track = await sequence.getVideoTrack(trackIndex);
        const items0 = await track.getTrackItems(CLIP, false);
        totalClips = items0 ? items0.length : 0;
    }

    let deletedV = 0;
    let deletedA = 0;
    let kept = 0;
    let processed = 0;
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
        const durSec = endSec - startSec;
        processed++;

        if (durSec < threshold) {
            const res = await deleteOneClipAt(sequence, trackIndex, startSec, endSec);
            if (res.video > 0) {
                deletedV += res.video;
                deletedA += res.audio;
                log("  " + trackLabel + " [" + processed + "/" + totalClips + "] del   " +
                    name + " (" + durSec.toFixed(2) + "s" +
                    (res.audio > 0 ? ", +" + res.audio + " audio" : "") + ")");
                // Don't advance: the next clip has slid into slot i.
            } else {
                log("  " + trackLabel + " [" + processed + "/" + totalClips + "] del?  " +
                    name + " (could not delete, left in place)");
                i++;
            }
        } else {
            kept++;
            i++;
        }

        if (processed > totalClips + 2) { break; } // safety against a runaway loop
    }

    return { deletedV, deletedA, kept, totalClips };
}

async function run() {
    setBusy(true);
    setSection(logToggle, logBody, true); // reveal the log so progress is visible
    resetLog("Removing short clips...");
    try {
        const threshold = getThreshold();
        const { sequence } = await getProjectAndSequence();
        const trackCount = await sequence.getVideoTrackCount();

        log("Sequence: " + sequence.name);
        log("Threshold: clips shorter than " + threshold.toFixed(2) + "s.");
        log("Video tracks: " + trackCount + ".");
        log("");

        let deletedV = 0;
        let deletedA = 0;
        let kept = 0;

        for (let t = 0; t < trackCount; t++) {
            const label = "V" + (t + 1);
            const r = await deleteShortClipsOnTrack(t, threshold, label);
            deletedV += r.deletedV;
            deletedA += r.deletedA;
            kept += r.kept;
            if (r.totalClips > 0) {
                log(label + ": removed " + r.deletedV + ", kept " + r.kept +
                    (r.deletedA > 0 ? " (+" + r.deletedA + " audio)" : "") + ".");
            }
        }

        log("");
        let msg = "Done. Removed " + deletedV + " clip" + (deletedV === 1 ? "" : "s");
        if (deletedA > 0) {
            msg += " (+ " + deletedA + " linked audio clip" + (deletedA === 1 ? "" : "s") + ")";
        }
        msg += ". Kept " + kept + ".";
        log(msg);
    } catch (e) {
        log("");
        log("ERROR: " + (e && e.message ? e.message : String(e)));
        log("(See the UXP Developer Tools console for the full stack.)");
    } finally {
        setBusy(false);
        refreshPreview();
    }
}

// --- Slider readout + persistence -------------------------------------------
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

function refreshReadout() {
    thresholdVal.value = getThreshold().toFixed(1);
}

function saveSettings() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ threshold: thresholdEl.value }));
    } catch (e) { /* non-fatal */ }
}

function loadSettings() {
    try {
        const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (s && s.threshold != null) { thresholdEl.value = s.threshold; }
    } catch (e) { /* use defaults */ }
}

bindEditable(thresholdEl, thresholdVal, function (v) { return (isNaN(v) ? DEFAULT_THRESHOLD : v).toFixed(1); }, function () {
    saveSettings();
    schedulePreview();
});

function setSection(headEl, bodyEl, open) {
    if (open) { bodyEl.classList.remove("collapsed"); }
    else { bodyEl.classList.add("collapsed"); }
    const tri = headEl.querySelector(".tri");
    if (tri) { tri.innerHTML = open ? "&#9660;" : "&#9654;"; } // down / right triangle
}
function toggleSection(headEl, bodyEl) {
    setSection(headEl, bodyEl, bodyEl.classList.contains("collapsed"));
}

logToggle.addEventListener("click", function () { toggleSection(logToggle, logBody); });
applyBtn.addEventListener("click", run);

// Keep the preview current. Polling is the reliable mechanism (see pollPreview);
// focus/visibility are kept as best-effort immediate nudges where they do fire.
window.addEventListener("focus", pollPreview);
document.addEventListener("visibilitychange", function () {
    if (!document.hidden) { pollPreview(); }
});
setInterval(pollPreview, 1000);

loadSettings();
refreshReadout();
refreshPreview();
