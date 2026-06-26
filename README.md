# Premiere Pro Tooling — UMG Medienfassade

A small collection of Adobe Premiere Pro panels and helper scripts used for the
UMG Medienfassade project. Everything here automates a repetitive timeline or
media-prep task.

## Structure

```
.
├── scripts/                  Standalone scripts (run directly, not panels)
│   ├── remove_clips_shorter_than.jsx   ExtendScript: ripple-delete short clips
│   └── double_framerate.py             ffmpeg: 2x playback speed, no re-encode
├── plugins/                  Premiere panels
│   ├── com.thegreeneyl.facedetect/             UXP panel — face detection
│   ├── com.thegreeneyl.removeshortclips/       UXP panel — remove short clips
│   ├── legacy-cep/                             Deprecated CEP extensions
│   │   └── com.thegreeneyl.removeshortclips/   Old CEP version (superseded)
│   └── template-dev/                           Adobe UXP Hybrid SDK sample
│                                               (gitignored; download separately)
└── tools/                    Local tooling downloads (gitignored)
    └── adobe.extendscript-debug-*.vsix         ExtendScript debugger for VS Code
```

## Components

### scripts/

- **`remove_clips_shorter_than.jsx`** — Standalone ExtendScript. Ripple-deletes
  clips shorter than a threshold on a chosen video track. Kept as a reference /
  fallback; the maintained version is the UXP plugin below. Run via Premiere's
  *File > Scripts* or the ExtendScript debugger (see `tools/`).
- **`double_framerate.py`** — Doubles the playback framerate of every `.mp4` in a
  folder by rescaling timestamps with `ffmpeg -itsscale` (lossless, no
  re-encode). Requires `ffmpeg`/`ffprobe` on `PATH`. Run:
  `python3 scripts/double_framerate.py /path/to/folder`.

### plugins/ (UXP)

UXP is Adobe's current panel platform (CEP is deprecated). Both UXP panels are
loaded the same way:

1. Install the **UXP Developer Tools** (UDT) from Creative Cloud.
2. In UDT: **Add Plugin** → select the plugin's `manifest.json`.
3. **Load** it, then open the panel in Premiere under **Window > UXP Plugins**.

If a plugin folder is moved on disk, re-add it in UDT (the path is remembered).

- **`com.thegreeneyl.facedetect/`** — Scans a video track for faces and either
  keeps only clips with a face, or adds markers. Optionally uses a native YuNet
  addon; see [`com.thegreeneyl.facedetect/native/NATIVE_BUILD.md`](plugins/com.thegreeneyl.facedetect/native/NATIVE_BUILD.md).
- **`com.thegreeneyl.removeshortclips/`** — Removes clips shorter than a
  threshold across **all** video tracks (ripple per track), and deletes only the
  audio clips linked to each removed video clip (exact start/end match) so no
  orphan audio is left behind. Shows a live preview of how many clips will be
  removed before you apply.

### plugins/legacy-cep/

- **`com.thegreeneyl.removeshortclips/`** — The original CEP version of the
  remove-short-clips panel (`CSInterface` + `jsx/host.jsx`). Superseded by the
  UXP plugin above and kept only for reference. CEP extensions load from
  Premiere's CEP extensions folder, independent of this repo location.

### plugins/template-dev/ and tools/

Both are gitignored. `template-dev/` is the Adobe UXP Hybrid SDK sample used to
build the native facedetect addon (download per `NATIVE_BUILD.md`); it must stay
a sibling of `com.thegreeneyl.facedetect/` so `native/build-mac.sh` resolves it.
`tools/` holds the ExtendScript debugger `.vsix` for VS Code.
