import { createHash } from "node:crypto";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import type { ComputerBrowser } from "@rakazo/contracts";
import { shellQuote } from "@rakazo/core/node/desktop-runtime";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { computerFile } from "./page-browser-install.js";

const recipes = { camouwolf: ["install.py", "launch.py", "launcher_json.py", "requirements.txt"] };

function computerBrowserCommand(browser?: ComputerBrowser) {
  const setup = [
    "set -eu",
    "umask 077",
    'cache="/var/tmp/rakazo-browser-$UID"',
    'mkdir -p "$cache"',
    '[[ -O "$cache" && ! -L "$cache" ]] || exit 1',
    'exec 9>"$cache/lock"',
    "flock 9",
  ];
  if (!browser) return [...setup, 'rm -f "$cache/active"'].join("\n");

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
    'ln -sfnT "$root/launch" "$cache/active"',
    `for old in "$cache"/${browser}-*; do [[ "$old" == "$root" ]] || rm -rf "$old"; done`,
  ].join("\n");
}

/** Only managed Linux guests opt in. Never run installers on the user's own desktop. */
export async function configureComputerBrowser(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  browser: ComputerBrowser | undefined,
  context: AdapterContext,
) {
  const choices = sandboxKindCapabilities(computer.kind).browsers;
  if (!choices || (browser && !choices.some((choice) => choice.id === browser))) return;
  for await (const event of sandbox.execute(
    computer,
    {
      argv: ["bash", "-c", computerBrowserCommand(browser)],
      timeoutMs: 300_000,
      unsetEnv: ["DISPLAY"],
      outsideWorkspace: true,
    },
    context,
  )) {
    if (event.type === "exit" && event.code === 0) return;
  }
  throw new Error(
    "Could not set up the computer browser. Retry or choose Default in space settings.",
  );
}
