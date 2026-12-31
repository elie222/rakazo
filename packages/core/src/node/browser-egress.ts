import { createHash } from "node:crypto";
import { shellQuote } from "../primitives/shell-quote.js";

export const BROWSER_EGRESS_PROXY_CONFIGURED_EXIT = 79;

export function browserEgressPath(screenId: string) {
  const key = createHash("sha256").update(screenId).digest("hex").slice(0, 32);
  return `/tmp/rakazo/browser-egress-${key}`;
}

export function readBrowserEgressLease(screenId: string) {
  return `sed -n '1p' ${shellQuote(browserEgressPath(screenId))}`;
}

export function clearBrowserEgressCommand(screenId: string, keepLease = false) {
  const file = shellQuote(browserEgressPath(screenId));
  return [
    `if [ -f ${file} ]; then`,
    `  egress_pid=$(sed -n '2p' ${file})`,
    `  egress_instance=$(sed -n '4p' ${file})`,
    // Chromium caches the PAC. Keep its lease until Chromium is confirmed stopped.
    keepLease
      ? `  egress_lease=$(sed -n '1p' ${file}); printf '%s\\n' "$egress_lease" >${file}`
      : `  rm -f -- ${file}`,
    '  if [ -n "$egress_pid" ] && [ -n "$egress_instance" ]; then',
    '    rakazo-browser-egress --stop "$egress_pid" "$egress_instance" 2>/dev/null || true',
    "  fi",
    "fi",
  ].join("\n");
}

export function stopAllBrowserEgressLines() {
  return [
    "for egress_file in /tmp/rakazo/browser-egress-*; do",
    '  [ -f "$egress_file" ] || continue',
    '  egress_pid=$(sed -n "2p" "$egress_file")',
    '  egress_instance=$(sed -n "4p" "$egress_file")',
    '  if [ -n "$egress_pid" ] && [ -n "$egress_instance" ]; then',
    '    rakazo-browser-egress --stop "$egress_pid" "$egress_instance" 2>/dev/null || true',
    "  fi",
    "done",
  ];
}

export function acceptLeaseCommand(
  leaseId?: string,
  release = false,
  readCurrent = 'sed -n "2p" "$slot"',
) {
  return [
    `incoming=${shellQuote(leaseId ?? "")}`,
    `current=$(${readCurrent} 2>/dev/null || true)`,
    'if [ -n "$incoming" ] && [ -n "$current" ] && [ "$incoming" != "$current" ]; then',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    "  incoming_fence=${incoming##*:}; current_fence=${current##*:}",
    '  case "$incoming_fence:$current_fence" in *[!0-9:]*|:*|*:) exit 75 ;; esac',
    release
      ? // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
        '  [ "${incoming%:*}" = "${current%:*}" ] && [ "$incoming_fence" -ge "$current_fence" ] || exit 75'
      : '  [ "$incoming_fence" -gt "$current_fence" ] || exit 75',
    "fi",
  ];
}

export function installBrowserEgressBody(screenId: string, stopBrowser: string) {
  const marker = shellQuote(browserEgressPath(screenId));
  return [
    `if [ -n "\${RAKAZO_BROWSER_PROXY_PAC_URL:-}" ]; then exit ${BROWSER_EGRESS_PROXY_CONFIGURED_EXIT}; fi`,
    "command -v rakazo-browser >/dev/null && command -v rakazo-browser-egress >/dev/null || exit 78",
    clearBrowserEgressCommand(screenId, true),
    stopBrowser,
    `rm -f -- ${marker}`,
    `exec rakazo-browser-egress ${marker}`,
  ];
}

export function buildInstallBrowserEgressCommand(
  screenId: string,
  leaseId: string,
  stopBrowser: string,
) {
  return [
    "set -eu",
    ...acceptLeaseCommand(leaseId, false, readBrowserEgressLease(screenId)),
    ...installBrowserEgressBody(screenId, stopBrowser),
  ].join("\n");
}

export function buildRetireBrowserEgressCommand(
  screenId: string,
  leaseId: string | undefined,
  stopBrowser: string,
) {
  const marker = shellQuote(browserEgressPath(screenId));
  return [
    "set -eu",
    `if [ ! -f ${marker} ]; then exit 0; fi`,
    ...acceptLeaseCommand(leaseId, true, readBrowserEgressLease(screenId)),
    clearBrowserEgressCommand(screenId, true),
    stopBrowser,
    clearBrowserEgressCommand(screenId),
  ].join("\n");
}

export function buildClearStaleBrowserEgressCommand(
  screenId: string,
  leaseId: string,
  stopBrowser: string,
) {
  const marker = shellQuote(browserEgressPath(screenId));
  return [
    "set -eu",
    ...acceptLeaseCommand(leaseId, false, readBrowserEgressLease(screenId)),
    `if [ -f ${marker} ] && { [ "$(${readBrowserEgressLease(screenId)})" != ${shellQuote(leaseId)} ] || [ -z "$(sed -n '2p' ${marker})" ]; }; then`,
    clearBrowserEgressCommand(screenId, true),
    stopBrowser,
    `  rm -f -- ${marker}`,
    "fi",
  ].join("\n");
}
