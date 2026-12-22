import { execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LINUX_UPDATE_PUBLIC_KEY,
  linuxUpdateSignatureMessage,
  sha512File,
} from "./linux-update-signature.js";

const installer = readFileSync(
  path.join(import.meta.dirname, "../../../scripts/install-linux.sh"),
  "utf8",
);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const ICON = "usr/share/icons/hicolor/1024x1024/apps/rakazo.png";

let root: string;
let appDir: string;
let entry: string;
let image: string;

/** Serves `release/` in place of GitHub and installs into `data/`. */
function run(...args: string[]) {
  return spawnSync("bash", [path.join(root, "install-linux.sh"), ...args], {
    encoding: "utf8",
    env: {
      HOME: root,
      XDG_DATA_HOME: path.join(root, "my data"),
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
    },
  });
}

/** Publishes a signed stand-in for the AppImage, which mounts only where FUSE 2 works. */
async function release(version: string, fuse: boolean) {
  image = path.join(root, "release", `Rakazo-${version}.AppImage`);
  writeFileSync(
    image,
    `#!/usr/bin/env bash
case "$1" in
  --appimage-mount) ${fuse ? "echo /tmp/.mount_rakazo" : "exit 1"} ;;
  --appimage-extract)
    mkdir -p "squashfs-root/$(dirname ${ICON})"
    echo icon > squashfs-root/${ICON}
    printf '#!/bin/sh\\necho "$APPIMAGE|$RAKAZO_DISABLE_AUTO_UPDATE|$*"\\n' > squashfs-root/AppRun
    chmod +x squashfs-root/AppRun ;;
  *) echo "${version}" ;;
esac
`,
  );
  const message = linuxUpdateSignatureMessage(
    version,
    path.basename(image),
    await sha512File(image),
  );
  writeFileSync(`${image}.sig`, `${sign(null, message, privateKey).toString("base64")}\n`);
  writeFileSync(path.join(root, "release/latest-linux.yml"), `version: ${version}\nfiles: []\n`);
}

describe.runIf(process.platform === "linux" && process.arch === "x64")("install-linux.sh", () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "install-linux-"));
    appDir = path.join(root, "my data/rakazo-desktop");
    entry = path.join(root, "my data/applications/rakazo.desktop");
    for (const dir of ["bin", "release"]) mkdirSync(path.join(root, dir));
    writeFileSync(
      path.join(root, "bin/curl"),
      `#!/usr/bin/env bash\nwhile [[ "$1" != -o ]]; do shift; done\ncp "${root}/release/\${3##*/}" "$2"\n`,
      { mode: 0o755 },
    );
    const key = publicKey.export({ type: "spki", format: "pem" }).toString();
    writeFileSync(
      path.join(root, "install-linux.sh"),
      installer.replace(LINUX_UPDATE_PUBLIC_KEY.trim(), key.trim()),
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("checks downloads with the app's own update key", () => {
    expect(installer).toContain(LINUX_UPDATE_PUBLIC_KEY.trim());
  });

  it("installs unpacked without FUSE 2, becomes an AppImage with it, and uninstalls", async () => {
    await release("1.2.3", false);
    expect(run()).toMatchObject({ status: 0 });
    const command = path.join(appDir, "rakazo");
    expect(execFileSync(command, ["rakazo://sso"], { encoding: "utf8" })).toBe(
      `${command}|1|rakazo://sso\n`,
    );
    expect(readFileSync(entry, "utf8")).toContain(`Exec="${command}" %U\n`);

    await release("1.2.4", true);
    expect(run()).toMatchObject({ status: 0 });
    expect(readFileSync(command)).toEqual(readFileSync(image));
    expect(readdirSync(appDir).sort()).toEqual(["rakazo", "rakazo.png"]);

    const other = path.join(path.dirname(entry), "other.desktop");
    writeFileSync(other, "");
    expect(run("--uninstall")).toMatchObject({ status: 0 });
    expect([appDir, entry, other].map((file) => existsSync(file))).toEqual([false, false, true]);
  });

  it("leaves an open unpacked app alone", async () => {
    await release("1.2.3", false);
    expect(run()).toMatchObject({ status: 0 });
    const binary = path.join(appDir, "app/rakazo");
    copyFileSync("/bin/bash", binary);
    const app = spawn(binary, ["-c", "read"], { stdio: ["pipe", "ignore", "ignore"] });
    await once(app, "spawn");
    try {
      for (const result of [run(), run("--uninstall")]) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Rakazo is open.");
      }
      expect(existsSync(binary)).toBe(true);
    } finally {
      app.stdin.end();
      await once(app, "exit");
    }
    expect(run("--uninstall")).toMatchObject({ status: 0 });
  });

  it("keeps the installed app when a download does not match its signature", async () => {
    await release("1.2.3", true);
    expect(run()).toMatchObject({ status: 0 });
    const installed = readFileSync(path.join(appDir, "rakazo"));

    await release("1.2.4", true);
    appendFileSync(image, "# tampered\n");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("signature is not valid");
    expect(readFileSync(path.join(appDir, "rakazo"))).toEqual(installed);
    expect(readdirSync(appDir).sort()).toEqual(["rakazo", "rakazo.png"]);
  });
});
