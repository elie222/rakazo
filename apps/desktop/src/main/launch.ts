import { existsSync } from "node:fs";
import { createRequire, enableCompileCache, flushCompileCache } from "node:module";
import path from "node:path";

// Keeps V8's compiled main bundle on disk, keyed by its contents and the runtime, so a
// launch after the first skips most of the compile. It only covers modules loaded after
// this call, so the bundle loads from here.
enableCompileCache();
// The release workflow checks that the signed app loads its native modules; the binary cannot
// run as Node for that.
if (process.argv.includes("--native-smoke-test")) {
  try {
    const appRequire = createRequire(import.meta.url);
    const koffi = appRequire("koffi");
    const getpid =
      process.platform === "win32"
        ? koffi.load("kernel32.dll").func("uint32_t __stdcall GetCurrentProcessId()")
        : koffi.load(null).func("int getpid()");
    if (getpid() !== process.pid)
      throw new Error("Packaged native bridge dependency failed");
    const native = path.join(process.resourcesPath, "app.asar.unpacked", "node_modules");
    const abi = { win32: "-msvc", linux: "-gnu" }[process.platform as string] ?? "";
    const target = `${process.platform}-${process.arch}${abi}`;
    const parser = appRequire(`${native}/@oxc-parser/binding-${target}/parser.${target}.node`);
    if (parser.parseSync("smoke.js", "const ready = true;").errors.length !== 0)
      throw new Error("Packaged monitoring parser dependency failed");
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
// A page installed as its own app is a copy of Rakazo carrying its page's config on macOS, and
// Rakazo started by the app's launcher with `--page-app=<id>` elsewhere (this file is not
// bundled, so page-app.ts checks the id).
if (
  existsSync(path.join(process.resourcesPath, "page-app.json")) ||
  (process.platform !== "darwin" && process.argv.some((each) => each.startsWith("--page-app=")))
)
  await import("./page-app.js");
else await import("./main.js");
// Saved now rather than at exit, which a crash or forced quit never reaches.
flushCompileCache();
