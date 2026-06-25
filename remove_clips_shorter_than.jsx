(function () {
    var RIPPLE_DELETE = 1;
    var ALIGN_TO_VIDEO_FRAME = 1;
    var TOLERANCE = 0.001; // seconds, guards against float rounding

    var seq = app.project.activeSequence;

    if (!seq) {
        alert("No active sequence. Open the sequence first.");
        return;
    }

    if (seq.videoTracks.numTracks === 0) {
        alert("The sequence has no video tracks.");
        return;
    }

    // Build the list of video track labels for the dropdown.
    var trackLabels = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var vt = seq.videoTracks[t];
        var label = "V" + (t + 1);
        if (vt.name && vt.name !== label) {
            label += " - " + vt.name;
        }
        label += " (" + vt.clips.numItems + " clips)";
        trackLabels.push(label);
    }

    // --- Input ------------------------------------------------------------
    // Premiere's ExtendScript engine has no ScriptUI Window, so we collect
    // input via prompt()/confirm() instead of a real dialog.
    var trackMenu = "Choose the video track to run on:\n\n";
    for (var li = 0; li < trackLabels.length; li++) {
        trackMenu += (li + 1) + ") " + trackLabels[li] + "\n";
    }
    trackMenu += "\nEnter the track number:";

    var trackInput = prompt(trackMenu, "1");
    if (trackInput === null) {
        return;
    }

    var trackChoice = parseInt(trackInput, 10);
    if (isNaN(trackChoice) || trackChoice < 1 || trackChoice > trackLabels.length) {
        alert("Please enter a track number between 1 and " + trackLabels.length + ".");
        return;
    }
    var VIDEO_TRACK_INDEX = trackChoice - 1;

    var threshInput = prompt("Remove clips shorter than how many seconds?", "2.5");
    if (threshInput === null) {
        return;
    }

    var MIN_DURATION_SECONDS = parseFloat(threshInput);
    if (isNaN(MIN_DURATION_SECONDS) || MIN_DURATION_SECONDS <= 0) {
        alert("Please enter a valid positive number.");
        return;
    }

    var DELETE_AUDIO = confirm("Also delete connected audio clips?", false, "Remove Short Clips");

    // --- Processing -------------------------------------------------------
    var track = seq.videoTracks[VIDEO_TRACK_INDEX];
    var removed = 0;
    var kept = 0;
    var audioRemoved = 0;

    // Removes connected audio clips that line up with the given video clip's
    // time span. A clip is treated as "connected" when it overlaps the video
    // clip and is not longer than it, so unrelated long audio (e.g. music
    // beds) is left untouched. Each track is rippled so it stays in sync.
    function removeLinkedAudio(vidStart, vidEnd, vidDur) {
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
    }

    for (var i = track.clips.numItems - 1; i >= 0; i--) {
        var clip = track.clips[i];
        var dur = clip.duration.seconds;

        if (dur < MIN_DURATION_SECONDS) {
            var start = clip.start.seconds;
            var end = clip.end.seconds;

            if (DELETE_AUDIO) {
                removeLinkedAudio(start, end, dur);
            }

            clip.remove(RIPPLE_DELETE, ALIGN_TO_VIDEO_FRAME);
            removed++;
        } else {
            kept++;
        }
    }

    alert(
        "Done.\n\n" +
        "Track: " + trackLabels[VIDEO_TRACK_INDEX] + "\n" +
        "Removed clips shorter than " + MIN_DURATION_SECONDS + " seconds: " + removed + "\n" +
        "Removed connected audio clips: " + (DELETE_AUDIO ? audioRemoved : "skipped") + "\n" +
        "Kept clips: " + kept
    );
})();
