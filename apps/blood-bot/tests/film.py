"""Compose a silent X cut from verified native captures and a paired report.

Usage: python3 film.py SHOWCASE_DIR BENCHMARK_DIR output.mp4
Requires Pillow, macOS system fonts and FFmpeg. Captures are discrete frames.
"""
import json
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

shots, report, dest = map(Path, sys.argv[1:])
data = json.loads((report / "summary.json").read_text())
blood, desktop = data["blood"], data["electron"]
width, height, fps = 1200, 900, 30
ink, quiet, accent = "#f5f6f7", "#a6aaae", "#53e2c2"
bg = "#151719"
assets = Path(__file__).resolve().parents[1]/"build"/"Verify.app"/"Contents"/"Resources"
colors = json.loads((assets/"palette.json").read_text())
cyan = next(i for i,c in enumerate(colors) if c["name"]=="Cyber Cyan")
piper = Image.frombytes("RGBA", (128,128), (assets/f"{cyan*18+1}.rgba").read_bytes())
metrics = [
    ("Active memory", "activeFootprintMiB", "MiB"),
    ("CPU time", "cpuMsPer100Activations", "s"),
    ("App size", "bundleMiB", "MiB"),
]


@lru_cache(None)
def font(size, bold):
    return ImageFont.truetype("/System/Library/Fonts/HelveticaNeue.ttc", size, index=1 if bold else 0)


def label(d, xy, value, size, color=ink, bold=False, anchor="lm"):
    d.text(xy, value, font=font(size, bold), fill=color, anchor=anchor)


def ease(x):
    x = min(max(x, 0), 1)
    return x*x*(3-2*x)


def title(t, end=False):
    im = Image.new("RGB", (width, height), bg)
    d = ImageDraw.Draw(im)
    label(d, (70, 76), "RAKAZO     /     BLOOD BOT", 20, accent, True)
    label(d, (70, 182), "100 chat switches." if end else "Rakazo, rebuilt in Blood.", 74, bold=True)
    label(d, (70, 260), f"Native macOS client   vs   Rakazo {desktop['version']} on Electron", 32, quiet)
    im.paste(piper, (990, 108+int(16*(1-ease(t*2)))), piper)
    if not end:
        for i, (name, key, _) in enumerate(metrics):
            x = 70 + 363*i
            y = 460 + 40*(1-ease((t-i*.12)*2.6))
            label(d, (x, y), f"{1-blood[key]/desktop[key]:.0%}", 105, accent, True)
            label(d, (x, y+95), ["less memory", "less CPU time", "smaller bundle"][i], 32, ink)
        label(d, (70, 730), "100 chat switches  ·  Local benchmark", 27, bold=True)
    else:
        for i, (name, key, unit) in enumerate(metrics):
            y = 372+135*i
            label(d,(70,y+20), name, 26, bold=True)
            for j, app in enumerate([blood, desktop]):
                value = app[key]
                length = 492 * value/desktop[key]*ease((t-i*.14)*1.9)
                color = accent if j == 0 else "#9b9fa3"
                pos = y+j*44
                label(d,(398,pos), ["Blood","Electron"][j], 21, color, True, "rm")
                if length > 2:
                    d.rounded_rectangle((430,pos-9,430+length,pos+9),radius=8,fill=color)
                number = f"{value/1000:.2f}" if unit=="s" else f"{value:.1f}"
                label(d,(1122,pos),f"{number} {unit}",27,color,True,"rm")
    label(d,(70,812),f"{data['cpu']}   /   Local API   /   Median of 3 runs   /   Different feature sets",23,quiet)
    return im


# The pointer is an editorial guide to the actions in connect.ts and showcase.ts.
scenes = [
    ("00-rail", .78, "Create a bot", (286,25)),
    ("01-create", .85, "Create a bot", (563,111)),
    ("02-piper", 1.45, "Meet Piper", (725,619)),
    ("03-intro", 1.1, "Meet Piper", (568,687)),
    ("04-request", 1.65, "Ask about the workshop", (1071,688)),
    ("05-approval", 1.8, "Connect Gmail in chat", (729,315)),
    ("06-connected", .65, "Connect Gmail in chat", None),
    ("06-permission", 1.8, "Approve one search", (501,478)),
    ("07-mail", 2.05, "21 guests. Three seats left.", (147,710)),
    ("07-apps", 1.6, "Review Piper’s access", (1051,82)),
    ("08-open", 1.6, "Ask Piper to open a website", (1071,687)),
    ("09-permission", 1.85, "Approve the website", (501,617)),
    ("10-opened", 1.4, "Piper needs you", None),
    ("11-screen", .9, "Take control", (756,614)),
    ("12-control", 1.75, "Click inside the desktop", (432,354)),
    ("13-click", 1.25, "See the terminal instructions", (1080,628)),
    ("14-scroll", 1.1, "Scroll the page", (650,131)),
    ("14-type", 1.25, "Type a new address", (966,628)),
    ("14-address", 1.05, "Go to rakazo.com", (1004,628)),
    ("14-rakazo", 2.15, "Hand the computer back", (963,78)),
    ("15-released", 1.1, "Back to Piper", (356,78)),
    ("16-back", 1.4, "Finish the handoff", (595,614)),
    ("17-done", 1.25, "Back to Piper", None),
]
# Never ask runs omit both per-action permission cards.
if not any((shots / f"{key}.png").exists() for key in ("06-permission", "09-permission")):
    scenes = [scene for scene in scenes if not scene[0].endswith("-permission")]

encode = subprocess.Popen([
    "ffmpeg","-loglevel","error","-y","-f","rawvideo","-pix_fmt","rgb24",
    "-s", f"{width}x{height}","-r",str(fps),"-i","-","-an","-c:v","libx264",
    "-pix_fmt","yuv420p","-crf","15","-movflags","+faststart",str(dest)
],stdin=subprocess.PIPE)
def write(im):
    encode.stdin.write(im.tobytes())

try:
    for n in range(90):
        write(title(n/fps))
    prev=(549,359)
    for i,(name,duration,caption,target) in enumerate(scenes):
        img=Image.open(shots/f"{name}.png").convert("RGB")
        assert img.size==(1120,740)
        base=Image.new("RGB",(width,height),bg)
        base.paste(img,(40,82))
        d=ImageDraw.Draw(base)
        label(d,(40,41),caption,32,ink,True)
        label(d,(1160,41),"BLOOD BOT   /   macOS",19,accent,True,"rm")
        label(d,(40,862),"Emulated model and Gmail   ·   Live remote desktop   ·   Edited UI captures",19,quiet)
        label(d,(1160,862),f"{i+1:02d}   /   {len(scenes)}",18,quiet,True,"rm")
        count=round(duration*fps)
        for n in range(count):
            out=base.copy()
            d=ImageDraw.Draw(out)
            d.rectangle((40,826,40+1120*(i+n/count)/len(scenes),828),fill=accent)
            if target:
                k=ease((n-count+24)/17)
                x=40+prev[0]+(target[0]-prev[0])*k
                y=82+prev[1]+(target[1]-prev[1])*k
                if n>=count-6:
                    r=6+(n-count+6)*3
                    d.ellipse((x-r,y-r,x+r,y+r),outline=accent,width=3)
                d.polygon([(x,y),(x+1,y+21),(x+6,y+16),(x+11,y+25),(x+15,y+23),(x+11,y+14),(x+19,y+14)],fill="white",outline="black",width=2)
            write(out)
        if target:
            prev=target
    for n in range(135):
        write(title(n/fps,True))
finally:
    encode.stdin.close()
    if encode.wait():
        raise SystemExit("FFmpeg failed")
