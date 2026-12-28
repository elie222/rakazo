import { spawnSync } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The macOS helpers ship as extra resources, outside asar, so they can run. Each is one universal
// binary: the universal app build keeps a file that is already universal as is. Other platforms
// have no helpers. Local builds can still run without a recent Swift toolchain.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPERS = [
  { folder: "point" },
  { folder: "speech", embedInfo: true },
  { folder: "mac-apps", embedInfo: true },
  // Only the SwiftUI panel needs Liquid Glass. Other helpers keep Electron's macOS minimum.
  { folder: "mini-chat", macOS: "26.0", swift: "6" },
];

if (process.platform !== "darwin") process.exit(0);

for (const { folder, embedInfo, macOS = "12", swift = "5" } of HELPERS) {
  const binary = `rakazo-${folder}`;
  const source = path.join(root, "native", folder);
  const out = path.join(root, "build", folder);
  const helper = path.join(out, binary);
  const files = (await readdir(source))
    .filter((file) => file.endsWith(".swift"))
    .sort()
    .map((file) => path.join(source, file));

  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  const slices = [];
  for (const arch of ["arm64", "x86_64"]) {
    const slice = path.join(out, `${binary}-${arch}`);
    const result = spawnSync(
      "xcrun",
      [
        "swiftc",
        "-O",
        "-swift-version",
        swift,
        "-target",
        `${arch}-apple-macos${macOS}`,
        ...files,
        ...(embedInfo
          ? ["-sectcreate", "__TEXT", "__info_plist", path.join(source, "Info.plist")].flatMap(
              (arg) => ["-Xlinker", arg],
            )
          : []),
        "-o",
        slice,
      ],
      { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
    );
    if (result.status === 0) slices.push(slice);
    // Command Line Tools alone cannot link x86_64 for macOS 12; release builds verify both slices.
    else console.warn(`Skipped the ${arch} ${binary}: ${result.stderr?.trim() || result.error}`);
  }

  if (slices.length > 0) {
    const lipo = spawnSync("xcrun", ["lipo", "-create", "-output", helper, ...slices], {
      stdio: "inherit",
    });
    if (lipo.status !== 0) process.exit(lipo.status ?? 1);
  }
  await Promise.all(slices.map((slice) => rm(slice, { force: true })));
}
