import { sandboxKindCapabilities } from "../../../computers/sandbox/sandbox-kind-capabilities.js";

export { desktopGuardRefusalMessage } from "./desktop-command-guard.prompt.js";

// Processes of the shared desktop: the browser, the display, its window manager, the viewer, and
// the session bus and portal the browser's file chooser uses.
const SHARED_PROCESS =
  /chrom|brave|rakazo-browser|xvfb|x11vnc|websockify|novnc|fluxbox|dbus-daemon|xdg-desktop-portal/;
const KILL = /^(?:pkill|killall|kill)$/;
// The shared browser profiles and the display's socket and lock files.
const SHARED_PATH = /\.browser-profiles|\/tmp\/\.x11-unix|\/tmp\/\.x\d+-lock/;
const CHANGE =
  /^(?:rm|rmdir|unlink|mv|cp|rsync|dd|tee|ln|shred|truncate|install|chmod|chown|-delete)$/;

/**
 * Short reason the command would reach beyond the bot's own work on a shared computer, when it
 * would. A literal check for honest mistakes: it matches words anywhere in the command, so a
 * loop, `bash -c` or `sudo` wrapper is still caught, and any other shell syntax runs. A command
 * that hides what it does is not looked into.
 */
export function protectedComputerLifecycleRefusal(command: string): string | undefined {
  const { text, words, names } = commandWords(command);
  if (names.includes("killall5") || names.includes("xkill")) return "kill of every process";
  const kill = names.find((name) => KILL.test(name));
  // kill -9 -1 and pkill -u name reach every process of this user, the shared desktop included.
  if (kill && (names.includes("-1") || names.includes("-u"))) return "kill of every process";
  if (kill && words.some((word) => SHARED_PROCESS.test(word))) return `${kill} of a shared process`;
  // A service restart inside `ssh host '...'` runs on that host, not on the shared desktop.
  const local = commandWords(withoutSshRemoteCommands(command)).names;
  const service = local.find((name) => name === "systemctl" || name === "service");
  if (service && local.some((name) => /^(?:stop|restart|kill)$/.test(name))) {
    return `${service} stop or restart`;
  }
  const sharedPath = words.some((word) => SHARED_PATH.test(word));
  const redirected =
    />\s*[^\s;&|]*(?:\.browser-profiles|\/tmp\/\.x11-unix|\/tmp\/\.x\d+-lock)/.test(text);
  if (redirected || (sharedPath && names.some((name) => CHANGE.test(name)))) {
    return "change to a shared file";
  }
  return undefined;
}

function commandWords(command: string) {
  const text = command.toLowerCase().replaceAll(/[\\'"]/g, "");
  const words = text.split(/[\s;&|()<>`$={}]+/).filter(Boolean);
  const names = words.map((word) => word.split("/").at(-1) ?? "");
  return { text, words, names };
}

// ssh options that take a value, attached (-p22) or as the next word (-p 22).
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOoPpQRSWw";
const SEPARATOR = " \t\n;&|()<>";
const LOOPBACK_HOST = /^(?:[^@]*@)?(?:localhost|127(?:\.\d+){0,3}|::1|\[::1\]|0\.0\.0\.0)$/i;

/**
 * The command with the remote command of each `ssh [options] host ...` blanked out. Only words
 * the local shell passes to ssh unexpanded are blanked; the rest of the command is kept as is.
 */
function withoutSshRemoteCommands(command: string): string {
  const words = shellWords(command);
  if (!words) return command;
  let result = command;
  for (let index = 0; index < words.length; index++) {
    const ssh = words[index];
    if (!ssh?.commandStart || !ssh.literal || ssh.value.split("/").at(-1) !== "ssh") continue;
    let next = index + 1;
    for (let word = words[next]; word?.value.startsWith("-"); word = words[next]) {
      if (word.commandStart || !word.literal) break;
      next++;
      const flags = word.value.slice(1);
      const value = [...flags].findIndex((flag) => SSH_VALUE_FLAGS.includes(flag));
      if (value === flags.length - 1) next++;
    }
    const host = words[next];
    // ssh reads options again after the host, and such an option may run a local command.
    if (!host?.literal || host.commandStart || words[next + 1]?.value.startsWith("-")) continue;
    // ssh to this machine still reaches the shared desktop.
    if (LOOPBACK_HOST.test(host.value)) continue;
    for (const word of words.slice(next + 1)) {
      if (word.commandStart || !word.literal) break;
      result = `${result.slice(0, word.start)}${" ".repeat(word.end - word.start)}${result.slice(word.end)}`;
    }
  }
  return result;
}

type ShellWord = {
  start: number;
  end: number;
  value: string;
  literal: boolean;
  commandStart: boolean;
};

/** Shell words with their unquoted value, or undefined when a quote is left open. */
function shellWords(command: string): ShellWord[] | undefined {
  const words: ShellWord[] = [];
  let commandStart = true;
  let index = 0;
  while (index < command.length) {
    if (SEPARATOR.includes(command[index] ?? "")) {
      if (!" \t".includes(command[index] ?? "")) commandStart = true;
      index++;
      continue;
    }
    const start = index;
    let value = "";
    let literal = true;
    while (index < command.length && !SEPARATOR.includes(command[index] ?? "")) {
      const char = command[index] ?? "";
      if (char === "'" || char === '"') {
        let close = index + 1;
        while (close < command.length && command[close] !== char) {
          close += char === '"' && command[close] === "\\" ? 2 : 1;
        }
        if (close >= command.length) return undefined;
        const quoted = command.slice(index + 1, close);
        if (char === '"' && /[$`]/.test(quoted)) literal = false;
        value += quoted;
        index = close + 1;
      } else if (char === "\\") {
        value += command[index + 1] ?? "";
        index += 2;
      } else {
        if (char === "$" || char === "`") literal = false;
        value += char;
        index++;
      }
    }
    words.push({ start, end: index, value, literal, commandStart });
    commandStart = false;
  }
  return words;
}

/** Whether commands reach the Linux desktop this guard protects rather than a native shell. */
export function desktopGuardApplies(computer: {
  graphical: boolean;
  stored: { kind: string };
  kind?: string;
  lazy?: { ready?: { kind: string } };
}) {
  if (!computer.graphical) return false;
  // Before the run starts its computer it may reuse the one it has or start the new kind, so
  // guard unless both have a native shell.
  const kinds = computer.lazy?.ready
    ? [computer.lazy.ready.kind]
    : [computer.stored.kind, computer.kind ?? computer.stored.kind];
  return kinds.some((kind) => !sandboxKindCapabilities(kind).nativeShell);
}
