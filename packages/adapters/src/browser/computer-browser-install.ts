import { createHash } from "node:crypto";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import type { ComputerBrowser } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import {
  optionalBrowserCache,
  shellQuote,
  stopAssignedBrowsersCommand,
} from "@rakazo/core/node/desktop-runtime";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { computerFile } from "./page-browser-install.js";

const recipes = { camouwolf: ["install.py", "launch.py", "launcher_json.py", "requirements.txt"] };

function computerBrowserCommand(browser?: ComputerBrowser) {
  const setup = [
    "set -eu",
    "umask 077",
    `cache="${optionalBrowserCache}"`,
    'mkdir -p "$cache"',
    '[[ -O "$cache" && ! -L "$cache" ]] || exit 1',
    'exec 9>"$cache/lock"',
    "flock 9",
  ];
  // A suspended guest can retain live browser processes. Close them only on an actual switch.
  const close = stopAssignedBrowsersCommand();
  if (!browser)
    return [
      ...setup,
      'if [[ -L "$cache/active" ]]; then',
      close,
      'rm -f "$cache/active"',
      "fi",
    ].join("\n");

  const files = recipes[browser].map((name) => ({
    name,
    content: computerFile(`browsers/${browser}/${name}`),
  }));
  const version = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return [
    ...setup,
    "unset LD_PRELOAD",
    `root="$cache/${browser}-${version}"`,
    'if [[ ! -x "$root/launch" ]]; then',
    '  rm -rf "$root"',
    '  mkdir "$root"',
    ...files.map(({ name, content }) => `  printf %s ${shellQuote(content)} > "$root/${name}"`),
    '  python3 -I "$root/install.py" "$root"',
    "fi",
    'mkdir -p "$root/bin"',
    'ln -sfnT "$root/launch" "$root/bin/chromium"',
    'if [[ ! "$cache/active" -ef "$root/bin" ]]; then',
    close,
    'ln -sfnT "$root/bin" "$cache/active"',
    "fi",
    `for old in "$cache"/${browser}-*; do [[ "$old" == "$root" ]] || rm -rf "$old"; done`,
  ].join("\n");
}

/** Only managed Linux guests opt in. Never run installers on the user's own desktop. */
export async function configureComputerBrowser(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  browser: ComputerBrowser | undefined,
  context: AdapterContext,
  remainingMs: number,
) {
  const choices = sandboxKindCapabilities(computer.kind).browsers;
  if (!choices || (browser && !choices.some((choice) => choice.id === browser))) return;
  if (remainingMs <= 0)
    throw new Error("Computer start timed out before browser setup. Retry the start.");
  const timeoutMs = Math.min(180_000, remainingMs);
  let reason = "unknown";
  let exitCode: number | undefined;
  for await (const event of sandbox.execute(
    computer,
    {
      argv: ["bash", "-c", computerBrowserCommand(browser)],
      timeoutMs,
      unsetEnv: ["DISPLAY"],
      outsideWorkspace: true,
    },
    { ...context, signal: deadlineSignal(timeoutMs, context.signal) },
  )) {
    if (event.type === "stderr") {
      const diagnostic =
        /browser-setup:(dependencies|disk-full|checksum|range-support|download-or-extract)\b/.exec(
          event.data,
        );
      if (diagnostic) reason = diagnostic[1]!;
    }
    if (event.type === "exit") {
      if (event.code === 0) return;
      exitCode = event.code;
      if (event.code === 124) reason = "timeout";
    }
  }
  throw new Error(
    "Could not set up the computer browser. Retry or choose Default in space settings.",
    { cause: new Error(`Browser setup exited ${exitCode ?? "without status"} (${reason})`) },
  );
}
