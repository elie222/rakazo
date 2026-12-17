"""Import untrusted comparison files and shorten one selected clip."""

import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path


def gallery(archive, directory):
    # Never extract paths, links, HTML or scripts supplied by the PR.
    with zipfile.ZipFile(archive) as files:
        entries = files.infolist()
        # Eight views, each with two PNGs, one clip and its crop coordinates.
        if len(entries) > 32 or len(set(files.namelist())) != len(entries):
            raise ValueError("Too many replay files or duplicate names")
        if sum(entry.file_size for entry in entries) > 50_000_000:
            raise ValueError("Expanded replay exceeds 50 MB")
        directory.mkdir()
        for entry in entries:
            if not re.fullmatch(r"view-[1-8](-(before|after)\.png|\.webm|\.crop)", entry.filename):
                continue
            if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                continue
            if entry.file_size > (20_000_000 if entry.filename.endswith(".webm") else 5_242_880):
                continue
            data = files.read(entry)
            if entry.filename.endswith(".png") and not data.startswith(b"\x89PNG\r\n\x1a\n"):
                continue
            (directory / entry.filename).write_bytes(data)
    links = []
    for i in range(1, 9):
        name = f"view-{i}"
        before, after = (directory / f"{name}-{side}.png" for side in ("before", "after"))
        if not before.exists() or not after.exists() or before.read_bytes() == after.read_bytes():
            continue
        video = f"{name}.webm" if all((directory / f"{name}.{ext}").is_file() for ext in ("crop", "webm")) else ""
        links.append(f'<p>{before.name} | {after.name} {video}</p><img width="49%" src="{before.name}"> <img width="49%" src="{after.name}">')
    (directory / "index.html").write_text("\n".join(links))


def clip(directory, result, output):
    name = result.get("video", "")
    if not re.fullmatch(r"(?:view-[1-8]|video-[0-9TZ.-]{1,60})\.webm", name):
        return
    source = directory / name
    if source.is_symlink() or not source.is_file() or source.stat().st_size > 20_000_000:
        return
    filters = []
    if name.startswith("view-"):
        if result["screenshots"] and not any(s["file"] == source.stem + "-after.png" for s in result["screenshots"]):
            return
        crop = source.with_suffix(".crop").read_text()
        if not re.fullmatch(r"\d{1,4}(:\d{1,4}){3}", crop):
            return
        filters += [f"crop={crop}", "pad=iw+32:ih+32:16:16:white"]
    # Drop static frames, cap gaps between the remaining frames, hold the final state.
    filters += ["mpdecimate", r"setpts=if(eq(N\,0)\,0\,PREV_OUTPTS+min(PTS-PREV_INPTS\,0.20/TB))",
                "fps=25", "tpad=start_mode=clone:start_duration=0.4:stop_mode=clone:stop_duration=1.5"]
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file",
                    "-xerror", "-filter_threads", "2", "-threads", "2", "-max_pixels", "4194304",
                    "-f", "matroska", "-i", str(source), "-an", "-vf", ",".join(filters),
                    "-pix_fmt", "yuv420p", "-c:v", "libx264", "-movflags", "+faststart",
                    "-threads", "2", str(output)], check=True, timeout=45)
    duration = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                              "-of", "csv=p=0", str(output)], timeout=5))
    if not 2 <= duration <= 8 or output.stat().st_size > 5_000_000:
        output.unlink()


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "gallery":
        gallery(Path(args[0]), Path(args[1]))
    elif command == "clip":
        clip(Path(args[0]), json.loads(args[1]), Path(args[2]))
