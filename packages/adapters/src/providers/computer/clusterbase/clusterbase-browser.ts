import type { Sandbox } from "@clusterbase/sdk";
import type { PageBrowserCommand } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { installPageBrowserCommand } from "../../../browser/page-browser-install.js";
import { PAGE_BROWSER_INTERRUPTED } from "../../../computers/screens/computer-screens.js";
import {
  pageBrowserResult,
  pageBrowserTimeoutMs,
} from "../../../computers/screens/linux-desktop.js";
import { scratch } from "./clusterbase-workspace.js";

// Keep the template's supervised Blink untouched. Only the desktop user owns
// this second profile, and Chromium chooses its own loopback debugging port.
const browser = `set -eu
export DISPLAY=:99 HOME=/workspace RAKAZO_BROWSER_ARGS_STDIN=1
export RAKAZO_BROWSER_PROFILE=/var/lib/rakazo-browser
unit=rakazo-browser.service
# A desktop press can target the template browser before any page tool has run.
# Only its read-only purchase probe can inspect that window. Never launch or focus it.
if [[ $2 == purchase_check && $3 == desktop ]]; then
  native=$(systemctl show -p MainPID --value cluster-desktop-browser.service)
  if ! systemctl is-active --quiet "$unit" || [[ $(xdotool getactivewindow getwindowpid) == "$native" ]]; then
    if [[ $native == 0 ]]; then
      echo '{"ok":true,"purchase":null,"url":"","title":""}'
      exit 0
    fi
    export RAKAZO_BROWSER_PROFILE=/var/lib/cluster-desktop/blink
    unit=cluster-desktop-browser.service
  fi
fi
if ! systemctl is-active --quiet "$unit"; then
  # Never redirect a pending click, script or purchase check to a newly opened window.
  case "$2" in navigate|snapshot|hydrate_session) ;; *) exit 1 ;; esac
  rm -f "$RAKAZO_BROWSER_PROFILE/DevToolsActivePort"
  systemd-run --quiet --collect --unit="$unit" --uid=cluster-desktop --setenv=DISPLAY=:99 \\
    -p StateDirectory=rakazo-browser -p StateDirectoryMode=0700 \\
    /usr/bin/x-www-browser --class=RakazoBrowser --user-data-dir="$RAKAZO_BROWSER_PROFILE" --no-first-run \\
    --no-default-browser-check --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 about:blank
fi
for i in {1..80}; do
  if read -r RAKAZO_CDP_PORT 2>/dev/null <"$RAKAZO_BROWSER_PROFILE/DevToolsActivePort" &&
     [[ $RAKAZO_CDP_PORT =~ ^[0-9]+$ ]] &&
     curl --noproxy '*' -fs --max-time 1 "http://127.0.0.1:$RAKAZO_CDP_PORT/json/version" >/dev/null; then
    export RAKAZO_CDP_PORT
    exec 0<"$1"
    rm -- "$1"
    exec /usr/local/bin/rakazo-page-browser "$2"
  fi
  sleep 0.1
done
exit 1`;

export async function preparePageBrowser(sandbox: Sandbox, signal: AbortSignal) {
  const result = await sandbox.commands.run(
    "flock",
    ["-w", "5", "/run/rakazo-page-install.lock", "bash", "-ec", installPageBrowserCommand()],
    { signal, timeoutSeconds: 120, timeoutMs: 125_000 },
  );
  if (result.exitCode !== 0 || result.error || result.timedOut)
    throw new Error(PAGE_BROWSER_INTERRUPTED);
}

export async function runPageBrowser(
  sandbox: Sandbox,
  request: PageBrowserCommand,
  caller: AbortSignal,
) {
  const timeoutMs = pageBrowserTimeoutMs(request);
  const desktopProbe = request.command === "purchase_check" && request.desktop && !request.actions;
  const signal = deadlineSignal(25_000, caller);
  for await (const dir of scratch(sandbox, signal)) {
    const input = `${dir}/request`;
    await sandbox.files.writeText(input, `${JSON.stringify(request)}\n`, { signal });
    // Once dispatched, finish or time out before releasing control. Never replay an action.
    signal.throwIfAborted();
    const result = await sandbox.commands.run(
      "bash",
      ["-ec", browser, "browser", input, request.command, desktopProbe ? "desktop" : "page"],
      {
        workingDir: "/workspace",
        timeoutSeconds: Math.ceil(timeoutMs / 1000),
        timeoutMs: timeoutMs + 5000,
      },
    );
    caller.throwIfAborted();
    if (result.error && !result.timedOut) throw new Error(PAGE_BROWSER_INTERRUPTED);
    return pageBrowserResult(request, {
      code: result.timedOut ? 124 : result.exitCode,
      stdout: result.stdout,
    });
  }
  throw new Error(PAGE_BROWSER_INTERRUPTED);
}
