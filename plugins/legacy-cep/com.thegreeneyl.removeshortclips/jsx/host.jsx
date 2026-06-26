// Host-side logic for the "Remove Short Clips" CEP panel.
// Functions are called from js/main.js via CSInterface.evalScript() and return
// JSON strings. The removal logic mirrors the original remove_clips_shorter_than.jsx.

//@include "json2.js"

var RIPPLE_DELETE = 1;
var ALIGN_TO_VIDEO_FRAME = 1;
var TOLERANCE = 0.001; // seconds, guards against float rounding

// Builds a human-readable label for a video track, e.g. "V1 - B-Roll (37 clips)".
function rscTrackLabel(track, index) {
    var label = "V" + (index + 1);
    if (track.name && track.name !== label) {
        label += " - " + track.name;
    }
    label += " (" + track.clips.numItems + " clips)";
    return label;
}

// Returns the active sequence or null. Callers report the error themselves so
// the panel can show a friendly message.
function rscActiveSequence() {
    return app.project ? app.project.activeSequence : null;
}

// -> '{"ok":true,"tracks":[{"index":0,"label":"V1 (37 clips)","clips":37}, ...]}'
function rscGetTracks() {
    try {
        var seq = rscActiveSequence();
        if (!seq) {
            return JSON.stringify({ ok: false, error: "No active sequence. Open a sequence first." });
        }

        var tracks = [];
        for (var t = 0; t < seq.videoTracks.numTracks; t++) {
            var vt = seq.videoTracks[t];
            tracks.push({
                index: t,
                label: rscTrackLabel(vt, t),
                clips: vt.clips.numItems
            });
        }

        return JSON.stringify({ ok: true, sequence: seq.name, tracks: tracks });
    } catch (e) {
        return JSON.stringify({ ok: false, error: String(e) });
    }
}

// Counts clips shorter than the threshold on the given track without removing
// anything. Uses the same predicate as rscRemove so the preview is exact.
// -> '{"ok":true,"count":12,"total":37}'
function rscCountShort(trackIndex, threshold) {
    try {
        var seq = rscActiveSequence();
        if (!seq) {
            return JSON.stringify({ ok: false, error: "No active sequence." });
        }
        if (trackIndex < 0 || trackIndex >= seq.videoTracks.numTracks) {
            return JSON.stringify({ ok: false, error: "Track out of range." });
        }

        var track = seq.videoTracks[trackIndex];
        var total = track.clips.numItems;
        var count = 0;
        for (var i = 0; i < total; i++) {
            if (track.clips[i].duration.seconds < threshold) {
                count++;
            }
        }

        return JSON.stringify({ ok: true, count: count, total: total });
    } catch (e) {
        return JSON.stringify({ ok: false, error: String(e) });
    }
}

// Removes connected audio clips lined up with a video clip's time span. A clip
// counts as "connected" when it overlaps the video clip and is not longer than
// it, so unrelated long audio (e.g. music beds) is left untouched. Each track
// is rippled so it stays in sync. Returns the number of audio clips removed.
function rscRemoveLinkedAudio(seq, vidStart, vidEnd, vidDur) {
    var audioRemoved = 0;
    for (var a = 0; a < seq.audioTracks.numTracks; a++) {
        var aTrack = seq.audioTracks[a];
        for (var j = aTrack.clips.numItems - 1; j >= 0; j--) {
            var aClip = aTrack.clips[j];
            var aStart = aClip.start.seconds;
            var aEnd = aClip.end.seconds;
            var aDur = aClip.duration.seconds;

            var overlaps = aStart < vidEnd - TOLERANCE && aEnd > vidStart + TOLERANCE;
            var notLonger = aDur <= vidDur + TOLERANCE;

            if (overlaps && notLonger) {
                aClip.remove(RIPPLE_DELETE, ALIGN_TO_VIDEO_FRAME);
                audioRemoved++;
            }
        }
    }
    return audioRemoved;
}

// Performs the removal. deleteAudio is a real boolean passed from the panel.
// -> '{"ok":true,"removed":12,"audioRemoved":18,"kept":25,"track":"V1 (37 clips)"}'
function rscRemove(trackIndex, threshold, deleteAudio) {
    try {
        var seq = rscActiveSequence();
        if (!seq) {
            return JSON.stringify({ ok: false, error: "No active sequence." });
        }
        if (trackIndex < 0 || trackIndex >= seq.videoTracks.numTracks) {
            return JSON.stringify({ ok: false, error: "Track out of range." });
        }
        if (isNaN(threshold) || threshold <= 0) {
            return JSON.stringify({ ok: false, error: "Threshold must be a positive number." });
        }

        var track = seq.videoTracks[trackIndex];
        var label = rscTrackLabel(track, trackIndex);
        var removed = 0;
        var kept = 0;
        var audioRemoved = 0;

        for (var i = track.clips.numItems - 1; i >= 0; i--) {
            var clip = track.clips[i];
            var dur = clip.duration.seconds;

            if (dur < threshold) {
                var start = clip.start.seconds;
                var end = clip.end.seconds;

                if (deleteAudio) {
                    audioRemoved += rscRemoveLinkedAudio(seq, start, end, dur);
                }

                clip.remove(RIPPLE_DELETE, ALIGN_TO_VIDEO_FRAME);
                removed++;
            } else {
                kept++;
            }
        }

        return JSON.stringify({
            ok: true,
            track: label,
            removed: removed,
            audioRemoved: audioRemoved,
            kept: kept,
            deleteAudio: deleteAudio ? true : false
        });
    } catch (e) {
        return JSON.stringify({ ok: false, error: String(e) });
    }
}
