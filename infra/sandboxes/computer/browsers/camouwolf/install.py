"""Install into a private, replaceable cache outside the computer's saved workspace."""

import errno
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

VERSION = "158.0.8127.36-alpha.2"
# The zip has one contiguous fonts/ tree. Pin the two ranges around it (including
# the central directory) from the verified upstream release. Use Linux's fonts.
RELEASES = {
    "x86_64": (
        197285111, 1379955766,
        "17e9ea7cc025ff81f0a99fdde4cac3b549bc95119d2dd5a8c45e7521340bae33",
        "ef2ac0cba752c6d69cf623555697446bef1c3844eb998ade8f86e34f9dc39166",
        "23bf5552d220e0842b65c862097b2ebaeba0064b74eda5e565e77fd25969d8c8",
    ),
    "aarch64": (
        179783808, 1362454463,
        "166481f143843bf92a57082baf10a80ad81c8121af83c2d4640a379477460c0b",
        "76b6e47ed9239464714caaff55cea1f3d8ba33fa2485f9bae48d6725ac84781c",
        "0804e9b164c64b6914182d5920c08551958a095986f10a3731056df701126436",
    ),
}


def download(url, path, digest, start=0, end=None):
    # A retry keeps only the recipe's downloads. Recheck every byte before using it.
    checksum = hashlib.sha256()
    with path.open("a+b") as output:
        if end and output.tell() > end:
            output.truncate(end)  # Remove the sparse gap and ZIP directory from a previous attempt.
        output.seek(0)
        while chunk := output.read(1024 * 1024):
            checksum.update(chunk)
        if checksum.hexdigest() == digest:
            return
        offset = output.tell()
        if end and offset == end:
            output.truncate(0)
            checksum = hashlib.sha256()
            offset = 0
        headers = {}
        if start or end or offset:
            headers["Range"] = f"bytes={start + offset}-{end - 1 if end else ''}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as response:
                if headers and response.status != 206:
                    raise RuntimeError("Browser download requires HTTP range support")
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
                    checksum.update(chunk)
        except urllib.error.HTTPError as error:
            if error.code == 416:
                output.truncate(0)
            raise
        if checksum.hexdigest() != digest:
            output.truncate(0)
            raise RuntimeError("Browser download did not match the pinned checksum")


def install(root):
    machine = platform.machine()
    end, start, first, last, uv_hash = RELEASES[machine]
    arch = "arm64" if machine == "aarch64" else machine
    name = f"camouwolf-{VERSION}"
    url = f"https://github.com/CamouBrowser/camouwolf/releases/download/v{VERSION}/{name}-lin.{arch}.zip"
    cache = root.with_suffix(".downloads")
    cache.mkdir(exist_ok=True)
    download(url, cache / "browser.zip", first, end=end)
    download(url, cache / "directory", last, start=start)
    with (cache / "browser.zip").open("r+b") as archive, (cache / "directory").open("rb") as tail:
        archive.seek(start)
        shutil.copyfileobj(tail, archive)
        with zipfile.ZipFile(archive) as package:
            for item in package.infolist():
                if not item.filename.startswith((name + "/fonts/", name + "/fontconfig/")):
                    package.extract(item, root)
    (root / name).rename(root / "browser")
    (root / "browser/camouwolf").chmod(0o755)
    (root / "browser/chrome_crashpad_handler").chmod(0o755)

    uv = shutil.which("uv")
    if not uv:
        target = f"uv-{machine}-unknown-linux-gnu"
        url = f"https://github.com/astral-sh/uv/releases/download/0.12.19/{target}.tar.gz"
        download(url, cache / "uv.tar.gz", uv_hash)
        with tarfile.open(cache / "uv.tar.gz") as package, (root / "uv").open("wb") as binary:
            shutil.copyfileobj(package.extractfile(target + "/uv"), binary)
        uv = root / "uv"
        uv.chmod(0o755)
    os.environ["UV_CACHE_DIR"] = str(cache / "uv-cache")
    os.environ["UV_PYTHON_INSTALL_DIR"] = str(root / "python")
    subprocess.run([uv, "venv", "--python", ">=3.12,<3.14", root / "env"], check=True)
    python = root / "env/bin/python"
    subprocess.run([uv, "pip", "install", "--python", python, "--no-deps", "--require-hashes", "--only-binary=:all:",
                    "-r", root / "requirements.txt"], check=True)
    # The complete dependency list is pinned. Both launch libraries import orjson,
    # whose native releases have unpatched advisories. Use stdlib JSON in this venv.
    site = next(root.glob("env/lib/python*/site-packages"))
    shutil.copyfile(root / "launcher_json.py", site / "orjson.py")
    subprocess.run([python, "-I", "-c", "from camoucore.fpgen_model import ensure_fpgen_model; ensure_fpgen_model()"], check=True)
    # launch_options only needs the Python API. Rakazo drives the browser itself.
    for driver in root.glob("env/lib/python*/site-packages/playwright/driver"):
        shutil.rmtree(driver)
    (root / "uv").unlink(missing_ok=True)
    shutil.rmtree(cache)
    (root / "launch").write_text(f'#!/bin/sh\nexec "{python}" -I "{root}/launch.py" "$@"\n')
    (root / "launch").chmod(0o755)


try:
    install(Path(sys.argv[1]))
except Exception as error:
    if isinstance(error, subprocess.CalledProcessError):
        reason = "dependencies"
    elif isinstance(error, OSError) and error.errno == errno.ENOSPC:
        reason = "disk-full"
    elif isinstance(error, RuntimeError):
        reason = "checksum" if "checksum" in str(error) else "range-support"
    else:
        reason = "download-or-extract"
    sys.exit(f"browser-setup:{reason}")
