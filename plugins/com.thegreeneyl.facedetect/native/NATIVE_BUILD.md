# Building the native YuNet detector (`facedetect.uxpaddon`)

The plugin already works today with the pure-JS **pico.js** fallback. This guide
builds the **robust** detector: a native UXP Hybrid addon wrapping OpenCV's
**YuNet** `FaceDetectorYN`, which detects frontal **and** profile / 3-4 / tilted
faces.

When the compiled addon is installed and declared in the manifest, `detector.js`
loads it automatically and the panel logs **"Detector: native YuNet (robust)"**.
Until then it stays on pico ("frontal-only fallback") — so the plugin keeps
working the whole time you're building this.

> Build it on the target machine. Everything else (JS/HTML, model, C++ source)
> is ready. Your dev machine is **Apple Silicon (arm64)**, macOS 26.5, Xcode
> installed — so you build the **arm64** binary. Add Intel (x64) / Windows later
> only if a colleague needs them.

Do the steps in order. Steps 1-7 leave the plugin on pico (still working); the
**last** step (8, manifest edit) switches it to native.

---

## Step 1 — Download the UXP Hybrid Plugin SDK

It's on the **Adobe Developer Console**, not the normal docs site:

1. Go to **https://developer.adobe.com/console/** and sign in with your Adobe ID
   (the same one tied to your Creative Cloud subscription).
2. In the top navigation, open the **Downloads** tab
   (direct: **https://developer.adobe.com/console/downloads**).
3. Find the card **"UXP Hybrid Plugin SDK"** and download it.
   - If you see **"Access Denied"**, it's an account/profile issue — follow the
     "Access Denied" FAQ linked from
     https://developer.adobe.com/premiere-pro/uxp/plugins/hybrid-plugins/
4. Unzip it somewhere stable, e.g. `~/uxp-hybrid-sdk`.

Inside you'll find (names may vary slightly by SDK release — its own `README.md`
is authoritative):
- `src/api/` — `UxpAddon.h`, `UxpAddonShared.h`, `UxpAddonTypes.h` (include these)
- `src/utilities/` — helper sources the addon compiles in
- `template/template-dev/` — a minimal **buildable** addon project (your harness)
- `template/template-plugin/` — a pre-compiled addon you can load in UDT to
  sanity-check your setup before building anything

**Verify the toolchain first** (load `template-plugin` in UDT and confirm it
appears under Window > UXP Plugins). If that works, your UDT/Premiere side is good.

---

## Step 2 — Install build tools

```bash
brew install cmake opencv
```

- `opencv` gives you `FaceDetectorYN` (it lives in `opencv2/objdetect/face.hpp`,
  part of the **objdetect** module + **dnn** — no opencv-contrib needed).
- Note the install prefix (Apple Silicon → `/opt/homebrew/opt/opencv`):

```bash
brew --prefix opencv
```

---

## Step 3 — Put our source into the template

1. Copy `template/template-dev` to a working folder, e.g. `~/facedetect-addon`.
2. Open its Xcode project (the SDK README points to it).
3. Add **this project's** source file to the target, replacing the template's
   sample `module.cpp`:
   `plugins/com.thegreeneyl.facedetect/native/src/facedetect.cpp`
   (it includes `UxpAddon.h` / `UxpAddonShared.h` and the OpenCV headers, and
   exports `detect(modelPath, imagePath, scoreThreshold)`).
4. Keep the template's utility sources (from `src/utilities`) in the target —
   they define the addon entry glue.

---

## Step 4 — Point the build at OpenCV (Xcode target settings)

In the addon target's **Build Settings** (paths for Apple Silicon Homebrew; for
Intel swap `/opt/homebrew` → `/usr/local`):

- **Header Search Paths** → add `/opt/homebrew/opt/opencv/include/opencv4`
- **Library Search Paths** → add `/opt/homebrew/opt/opencv/lib`
- **Other Linker Flags** → add
  `-lopencv_core -lopencv_imgcodecs -lopencv_imgproc -lopencv_objdetect -lopencv_dnn`
- **C++ Language Dialect** → `C++17` (or later)

> YuNet runs through OpenCV's DNN module, so `-lopencv_dnn` is required alongside
> `objdetect`.

Make sure the **Architectures** include `arm64` (your machine). Build
**Release**.

---

## Step 5 — Produce `facedetect.uxpaddon`

Build the target. You get a dynamic library (`.dylib`). Rename its extension to
`.uxpaddon`:

```bash
mv build/.../libfacedetect.dylib facedetect.uxpaddon
```

Ad-hoc sign it so macOS will load it locally (full Developer ID signing is only
needed for distribution — see Step 9):

```bash
codesign --force --sign - facedetect.uxpaddon
```

---

## Step 6 — Install the addon into the plugin (per-architecture layout)

The binary must live in an architecture subfolder — **not** the plugin root:

```
plugins/com.thegreeneyl.facedetect/
├── manifest.json
├── index.html
├── main.js
├── detector.js
├── models/
│   └── face_detection_yunet_2023mar.onnx     (already bundled)
└── mac/
    └── arm64/
        └── facedetect.uxpaddon               (put it here)
```

(Add `mac/x64/` and `win/x64/` later for Intel / Windows. The plugin loads with
only a subset of architectures — it just falls back to pico on architectures you
didn't build.)

```bash
cd "<the plugin folder>"
mkdir -p mac/arm64
cp ~/facedetect-addon/.../facedetect.uxpaddon mac/arm64/
```

---

## Step 7 — Quick check (still on pico)

At this point the manifest hasn't been changed, so the plugin still runs pico.
That's fine — don't switch yet. Confirm the file is in place:

```bash
ls -la "mac/arm64/facedetect.uxpaddon"
```

---

## Step 8 — Switch the plugin to native (manifest edit)

Edit `plugins/com.thegreeneyl.facedetect/manifest.json` to add the three Hybrid
requirements: **manifestVersion 6**, the **`addon`** field, and the
**`enableAddon`** permission. Replace the file with:

```json
{
    "id": "com.thegreeneyl.facedetect",
    "name": "Face Detect",
    "version": "0.1.0",
    "main": "index.html",
    "manifestVersion": 6,
    "host": [
        {
            "app": "premierepro",
            "minVersion": "26.2.0"
        }
    ],
    "entrypoints": [
        {
            "type": "panel",
            "id": "facedetect.panel",
            "label": { "default": "Face Detect" },
            "minimumSize": { "width": 230, "height": 200 },
            "maximumSize": { "width": 2000, "height": 2000 },
            "preferredDockedSize": { "width": 300, "height": 360 },
            "preferredFloatingSize": { "width": 320, "height": 420 }
        }
    ],
    "addon": {
        "name": "facedetect.uxpaddon"
    },
    "requiredPermissions": {
        "localFileSystem": "fullAccess",
        "allowCodeGenerationFromStrings": true,
        "enableAddon": true
    }
}
```

Notes:
- `minVersion` becomes **26.2.0** because Hybrid plugins require it. (Hosts older
  than that can't run the native path anyway.)
- The `addon.name` must match the file name (`facedetect.uxpaddon`); `require()`
  in `detector.js` resolves it and UXP auto-picks `mac/arm64` on your machine.

---

## Step 9 — Reload & verify native

1. In UDT, **Reload** the plugin (or remove + Load again after the manifest change).
2. Open the panel → **Test on first clip**.
3. The log should now read **"Detector: native YuNet (robust)"**.

If it still says pico after the manifest change, open the **UDT console** and
look for the `require("facedetect.uxpaddon")` error. Most common causes:
- a missing OpenCV dylib at runtime → see Distribution below;
- wrong file name or wrong folder (`mac/arm64/`);
- not ad-hoc signed (Step 5).

### Tuning the native engine

- **Detection threshold** slider is mapped to YuNet's 0..1 confidence by ÷100
  (slider `60` → `0.60`), clamped `[0.05, 0.99]`. Start around **40-70**.
- **Min face size** still applies (px at the 640x360 export size).

---

## Distribution to another Mac / Windows (later)

Homebrew's OpenCV is **dynamically linked**, so its `libopencv_*.dylib` won't
exist on someone else's machine and the addon won't load there. Before sharing:

1. **Static-link OpenCV** (cleanest): build OpenCV from source with
   `-DBUILD_SHARED_LIBS=OFF` and link the `.a` libs, giving a self-contained
   `.uxpaddon`. Or
2. **Bundle the dylibs** next to the addon and fix paths with `install_name_tool`
   to resolve via `@loader_path`.

For a real installer (`.ccx`):
- Build all needed arches (`mac/arm64`, `mac/x64`, `win/x64`).
- macOS binaries must be **code-signed + notarized** with an Apple **Developer
  ID** certificate (self-signed/test certs are rejected for distribution).
- Package via UDT: ••• menu → **Package** → produces the `.ccx`.

For Windows: the same `facedetect.cpp` compiles in Visual Studio against an
OpenCV Windows build, producing `win/x64/facedetect.uxpaddon`.

---

## Reference: what `detect()` returns

```json
{ "w": 640, "h": 360, "faces": [ { "x": 120, "y": 64, "w": 88, "h": 96, "score": 0.94 } ] }
```

`score` is YuNet's 0..1 confidence; `x,y,w,h` are pixels at the export size.
On read failure it returns `{"error":"...","faces":[]}`.
