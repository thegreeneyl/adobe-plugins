#!/usr/bin/env python3
"""
Double the playback framerate of all .mp4 files in a folder WITHOUT re-encoding.

How it works
------------
The framerate of an MP4 is just a function of its packet timestamps. To play
back twice as fast we scale every timestamp by 0.5 with ffmpeg's `-itsscale`
input option, while copying the compressed video stream verbatim. Because
`-itsscale` scales the PTS *and* the DTS by the same factor, the decode-order /
presentation-order relationship of B-frames is preserved -- no jitter -- and the
pixels are never touched, so it stays lossless and fast. The clip ends up playing
at 2x speed and running half as long.

(An earlier version demuxed to a raw Annex-B stream and remuxed with `-r`. That
regenerates timestamps in *decode* order, which scrambles B-frame presentation
order and produces a back-and-forth jitter. `-itsscale` avoids that entirely.)

Note on audio: halving the duration means the original audio no longer fits.
Keeping it in sync would require re-encoding (atempo), which partly defeats the
"no re-encode" goal, so by default audio is dropped. Use --keep-audio if you
accept a re-encode of just the audio track.

Usage
-----
    python3 double_framerate.py /path/to/folder
    python3 double_framerate.py /path/to/folder --suffix _2x
    python3 double_framerate.py /path/to/folder --in-place
"""

import argparse
import json
import shutil
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

# How much to speed playback up. itsscale = 1 / SPEED.
SPEED = 2


def run(cmd):
    return subprocess.run(cmd, check=True, capture_output=True, text=True)


def probe_framerate(path: Path) -> Fraction:
    """Return the average framerate of the first video stream as a Fraction."""
    out = run([
        "ffprobe", "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=r_frame_rate,avg_frame_rate",
        "-of", "json", str(path),
    ]).stdout
    streams = json.loads(out).get("streams", [])
    if not streams:
        raise RuntimeError("no video stream found")
    s = streams[0]
    rate_str = s.get("r_frame_rate") or s.get("avg_frame_rate") or "0/0"
    num, den = rate_str.split("/")
    if int(den) == 0:
        raise RuntimeError(f"could not determine framerate (got {rate_str!r})")
    return Fraction(int(num), int(den))


def process(path: Path, out_path: Path, keep_audio: bool):
    fps = probe_framerate(path)
    new_fps = fps * SPEED
    itsscale = f"{1 / SPEED:.10f}".rstrip("0").rstrip(".")

    # Scale the input timestamps (PTS and DTS together) and stream-copy the
    # video. This preserves B-frame ordering -> no jitter, no re-encode.
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-itsscale", itsscale,
        "-i", str(path),
    ]
    if keep_audio:
        # Audio re-encoded & sped up to match the shorter video. The audio comes
        # from a second, un-scaled input so atempo can do the time-stretch.
        cmd += [
            "-i", str(path),
            "-map", "0:v:0", "-map", "1:a:0?",
            "-c:v", "copy",
            "-filter:a", f"atempo={float(SPEED)}",
            "-shortest",
        ]
    else:
        cmd += ["-map", "0:v:0", "-c:v", "copy", "-an"]
    cmd += [str(out_path)]
    run(cmd)

    return fps, new_fps


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("folder", type=Path, help="Folder containing .mp4 files")
    ap.add_argument("--suffix", default="_2x",
                    help="Suffix for output files (default: _2x)")
    ap.add_argument("--in-place", action="store_true",
                    help="Overwrite the original files instead of writing copies")
    ap.add_argument("--keep-audio", action="store_true",
                    help="Keep audio (re-encoded at 2x speed) instead of dropping it")
    args = ap.parse_args()

    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        sys.exit("Error: ffmpeg/ffprobe not found on PATH.")

    folder: Path = args.folder
    if not folder.is_dir():
        sys.exit(f"Error: not a directory: {folder}")

    mp4s = sorted(p for p in folder.iterdir()
                  if p.suffix.lower() == ".mp4" and p.is_file())
    if not mp4s:
        sys.exit(f"No .mp4 files found in {folder}")

    print(f"Found {len(mp4s)} .mp4 file(s) in {folder}\n")
    failures = 0
    for p in mp4s:
        if args.in_place:
            out_path = p.with_name(p.stem + ".__tmp__.mp4")
        else:
            out_path = p.with_name(p.stem + args.suffix + ".mp4")
        try:
            old_fps, new_fps = process(p, out_path, args.keep_audio)
            if args.in_place:
                out_path.replace(p)
                dest = p
            else:
                dest = out_path
            print(f"  OK  {p.name}: {float(old_fps):g} -> {float(new_fps):g} fps  "
                  f"=> {dest.name}")
        except subprocess.CalledProcessError as e:
            failures += 1
            print(f"  FAIL {p.name}: ffmpeg error\n{e.stderr.strip()}")
            out_path.with_suffix(out_path.suffix).unlink(missing_ok=True)
        except Exception as e:  # noqa: BLE001
            failures += 1
            print(f"  FAIL {p.name}: {e}")

    print(f"\nDone. {len(mp4s) - failures} succeeded, {failures} failed.")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
