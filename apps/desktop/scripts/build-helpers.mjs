import { execFile } from "node:child_process";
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

function runTool(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8" }, (error, _stdout, stderr) => {
      resolve({
        status: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        stderr,
        error,
      });
    });
  });
}

await Promise.all(
  HELPERS.map(async ({ folder, embedInfo, macOS = "12", swift = "5" }) => {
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

    const compiled = await Promise.all(
      ["arm64", "x86_64"].map(async (arch) => {
        const slice = path.join(out, `${binary}-${arch}`);
        const result = await runTool("xcrun", [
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
        ]);
        if (result.status === 0) return slice;
        // Command Line Tools alone cannot link x86_64 for macOS 12; release builds verify both slices.
        console.warn(`Skipped the ${arch} ${binary}: ${result.stderr?.trim() || result.error}`);
        return null;
      }),
    );
    const slices = compiled.filter((slice) => slice !== null);

    if (slices.length > 0) {
      const lipo = await runTool("xcrun", ["lipo", "-create", "-output", helper, ...slices]);
      if (lipo.status !== 0) {
        if (lipo.stderr) process.stderr.write(lipo.stderr);
        process.exit(lipo.status ?? 1);
      }
    }
    await Promise.all(slices.map((slice) => rm(slice, { force: true })));
  }),
);
