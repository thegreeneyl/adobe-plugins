(function () {
    "use strict";

    var cs = new CSInterface();
    var STORAGE_KEY = "rsc.settings.v1";

    var trackSelect = document.getElementById("trackSelect");
    var thresholdRange = document.getElementById("thresholdRange");
    var thresholdNumber = document.getElementById("thresholdNumber");
    var audioCheck = document.getElementById("audioCheck");
    var refreshBtn = document.getElementById("refreshBtn");
    var applyBtn = document.getElementById("applyBtn");
    var preview = document.getElementById("preview");
    var statusEl = document.getElementById("status");

    var countTimer = null;
    var busy = false;

    // --- ExtendScript bridge ------------------------------------------------
    // Wraps evalScript in a callback that parses the JSON our host returns.
    function callHost(fnCall, cb) {
        cs.evalScript(fnCall, function (raw) {
            if (raw === "EvalScript error." || raw === undefined || raw === null || raw === "") {
                cb({ ok: false, error: "Could not reach Premiere (EvalScript error)." });
                return;
            }
            try {
                cb(JSON.parse(raw));
            } catch (e) {
                cb({ ok: false, error: "Bad response: " + raw });
            }
        });
    }

    // --- Settings persistence ----------------------------------------------
    function loadSettings() {
        try {
            return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
        } catch (e) {
            return {};
        }
    }

    function saveSettings() {
        var data = {
            trackIndex: parseInt(trackSelect.value, 10),
            threshold: parseFloat(thresholdNumber.value),
            deleteAudio: audioCheck.checked
        };
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch (e) { /* non-fatal */ }
    }

    // --- UI helpers ---------------------------------------------------------
    function setStatus(msg, kind) {
        statusEl.textContent = msg || "";
        statusEl.className = "status" + (kind ? " " + kind : "");
    }

    function clampThreshold(val) {
        var min = parseFloat(thresholdRange.min);
        var max = parseFloat(thresholdRange.max);
        if (isNaN(val)) {
            val = min;
        }
        return Math.min(max, Math.max(min, val));
    }

    function currentThreshold() {
        return clampThreshold(parseFloat(thresholdNumber.value));
    }

    function setControlsEnabled(enabled) {
        trackSelect.disabled = !enabled;
        thresholdRange.disabled = !enabled;
        thresholdNumber.disabled = !enabled;
        audioCheck.disabled = !enabled;
        refreshBtn.disabled = !enabled;
        applyBtn.disabled = !enabled || trackSelect.options.length === 0;
    }

    // --- Track loading ------------------------------------------------------
    function loadTracks() {
        setStatus("");
        callHost("rscGetTracks()", function (res) {
            if (!res.ok) {
                trackSelect.innerHTML = "";
                applyBtn.disabled = true;
                preview.className = "preview empty";
                preview.innerHTML = "<strong>-</strong>";
                setStatus(res.error, "error");
                return;
            }

            var saved = loadSettings();
            var prev = isNaN(parseInt(trackSelect.value, 10)) ? saved.trackIndex : parseInt(trackSelect.value, 10);

            trackSelect.innerHTML = "";
            for (var i = 0; i < res.tracks.length; i++) {
                var t = res.tracks[i];
                var opt = document.createElement("option");
                opt.value = t.index;
                opt.textContent = t.label;
                trackSelect.appendChild(opt);
            }

            if (res.tracks.length === 0) {
                applyBtn.disabled = true;
                preview.className = "preview empty";
                preview.innerHTML = "<strong>-</strong>";
                setStatus("No video tracks in \"" + res.sequence + "\".", "error");
                return;
            }

            // Restore previously selected track if it still exists.
            if (prev !== undefined && prev !== null && prev < res.tracks.length) {
                trackSelect.value = prev;
            }

            applyBtn.disabled = false;
            updateCount();
        });
    }

    // --- Live preview count -------------------------------------------------
    function updateCount() {
        if (trackSelect.options.length === 0) {
            return;
        }
        var trackIndex = parseInt(trackSelect.value, 10);
        var threshold = currentThreshold();
        preview.className = "preview";

        callHost("rscCountShort(" + trackIndex + ", " + threshold + ")", function (res) {
            if (!res.ok) {
                preview.className = "preview empty";
                preview.innerHTML = "<strong>-</strong>";
                setStatus(res.error, "error");
                return;
            }
            preview.innerHTML =
                "Will remove <strong>" + res.count + "</strong> of " + res.total + " clips";
            if (statusEl.className.indexOf("error") === -1) {
                setStatus("");
            }
        });
    }

    function scheduleCount() {
        if (countTimer) {
            clearTimeout(countTimer);
        }
        countTimer = setTimeout(updateCount, 150);
    }

    // --- Apply --------------------------------------------------------------
    function apply() {
        if (busy || trackSelect.options.length === 0) {
            return;
        }
        busy = true;
        setControlsEnabled(false);
        applyBtn.textContent = "Working...";
        setStatus("");

        var trackIndex = parseInt(trackSelect.value, 10);
        var threshold = currentThreshold();
        var deleteAudio = audioCheck.checked;

        var call = "rscRemove(" + trackIndex + ", " + threshold + ", " + (deleteAudio ? "true" : "false") + ")";
        callHost(call, function (res) {
            busy = false;
            applyBtn.textContent = "Apply";
            setControlsEnabled(true);

            if (!res.ok) {
                setStatus(res.error, "error");
                return;
            }

            var audioMsg = res.deleteAudio ? (res.audioRemoved + " audio") : "audio skipped";
            setStatus(
                "Done on " + res.track + "\n" +
                "Removed " + res.removed + " clips (" + audioMsg + "), kept " + res.kept + ".",
                "success"
            );
            // Re-read the timeline so counts/labels reflect the new state.
            loadTracks();
        });
    }

    // --- Wiring -------------------------------------------------------------
    function init() {
        var saved = loadSettings();
        if (saved.threshold !== undefined && !isNaN(saved.threshold)) {
            var v = clampThreshold(saved.threshold);
            thresholdRange.value = v;
            thresholdNumber.value = v;
        }
        if (saved.deleteAudio !== undefined) {
            audioCheck.checked = !!saved.deleteAudio;
        }

        thresholdRange.addEventListener("input", function () {
            thresholdNumber.value = thresholdRange.value;
            saveSettings();
            scheduleCount();
        });

        thresholdNumber.addEventListener("input", function () {
            var v = clampThreshold(parseFloat(thresholdNumber.value));
            thresholdRange.value = v;
            saveSettings();
            scheduleCount();
        });

        thresholdNumber.addEventListener("change", function () {
            var v = clampThreshold(parseFloat(thresholdNumber.value));
            thresholdNumber.value = v;
            thresholdRange.value = v;
            saveSettings();
            updateCount();
        });

        trackSelect.addEventListener("change", function () {
            saveSettings();
            updateCount();
        });

        audioCheck.addEventListener("change", saveSettings);
        refreshBtn.addEventListener("click", loadTracks);
        applyBtn.addEventListener("click", apply);

        // Re-read tracks when the panel regains focus (e.g. after switching sequences).
        window.addEventListener("focus", loadTracks);

        loadTracks();
    }

    init();
})();
