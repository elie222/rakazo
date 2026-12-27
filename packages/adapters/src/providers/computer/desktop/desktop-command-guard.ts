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
  // A command inside `ssh host '...'` runs on that host, not on the shared desktop.
  const { text, words, names } = commandWords(withoutSshRemoteCommands(command));
  if (names.includes("killall5") || names.includes("xkill")) return "kill of every process";
  const kill = names.find((name) => KILL.test(name));
  // kill -9 -1 and pkill -u name reach every process of this user, the shared desktop included.
  if (kill && (names.includes("-1") || names.includes("-u"))) return "kill of every process";
  if (kill && words.some((word) => SHARED_PROCESS.test(word))) return `${kill} of a shared process`;
  const service = names.find((name) => name === "systemctl" || name === "service");
  if (service && names.some((name) => /^(?:stop|restart|kill)$/.test(name))) {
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

// The ssh options let through: ones that cannot point ssh at another host or run a local
// command. Any other option (-F, -J, other -o settings...) keeps the whole command checked.
const SSH_FLAGS = "46ACNTXaqtvx";
const SSH_VALUE_FLAGS = "ilp";
const SSH_SETTINGS = new Set([
  "batchmode",
  "connecttimeout",
  "identitiesonly",
  "loglevel",
  "passwordauthentication",
  "preferredauthentications",
  "pubkeyauthentication",
  "serveraliveinterval",
  "serveralivecountmax",
  "stricthostkeychecking",
  "userknownhostsfile",
]);
const SEPARATOR = " \t\n;&|()<>";
const OCTET = "(?:0|[1-9]\\d{0,2})";
const PLAIN_IPV4 = new RegExp(`^(?!0\\.|127\\.)${OCTET}(?:\\.${OCTET}){3}$`);

/**
 * A plainly remote host: a name, or a plain dotted IPv4 address outside 0.x and 127.x. A host made
 * only of numeric parts (127.1, 0177.0.0.1, 127.0.0x1) can be another spelling of this machine.
 */
function isRemoteHost(value: string): boolean {
  const host = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
  if (/^(?:localhost|ip6-)/.test(host) || !/^[a-z\d-]+(?:\.[a-z\d-]+)*$/.test(host)) return false;
  const numeric = host.split(".").every((part) => /^(?:0x[\da-f]*|\d+)$/.test(part));
  return numeric ? PLAIN_IPV4.test(host) : true;
}

/**
 * The command with the remote command of each plain `ssh [options] host ...` blanked out. Only
 * words the local shell passes to ssh unexpanded are blanked; anything unusual (comments,
 * here-documents, continued lines, other options, a local-looking host, ssh output fed to a pipe
 * or substitution) leaves the command as is. An ssh config alias for this machine is not looked
 * into, like the rest of this check.
 */
function withoutSshRemoteCommands(command: string): string {
  // A here-document's lines are input, not commands, so its quotes cannot be paired up here.
  const hereDocument = command.includes("\n") && command.includes("<<");
  if (/[#\r]|\\\n/.test(command) || hereDocument || usesOutputLocally(command)) return command;
  const words = shellWords(command);
  if (!words) return command;
  let result = command;
  for (let index = 0; index < words.length; index++) {
    const ssh = words[index];
    if (!ssh?.commandStart || !ssh.literal || ssh.value.split("/").at(-1) !== "ssh") continue;
    const next = sshHostIndex(words, index + 1);
    const host = next === undefined ? undefined : words[next];
    if (!host?.literal || host.commandStart || !isRemoteHost(host.value)) continue;
    const remote: ShellWord[] = [];
    for (const word of words.slice(next! + 1)) {
      if (word.commandStart || !word.literal) break;
      remote.push(word);
    }
    // ssh may read an option after the host, and such an option may run a local command.
    if (remote.some((word) => word.value.startsWith("-"))) continue;
    for (const word of remote) {
      result = `${result.slice(0, word.start)}${" ".repeat(word.end - word.start)}${result.slice(word.end)}`;
    }
  }
  return result;
}

/** A pipe or command or process substitution the local shell runs: outside single quotes. */
function usesOutputLocally(command: string): boolean {
  let quote = "";
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") quote = char === "'" ? "" : quote;
    else if (char === "\\") index++;
    else if (char === "`" || (char === "$" && command[index + 1] === "(")) return true;
    else if (quote === '"') quote = char === '"' ? "" : quote;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "|" || ((char === "<" || char === ">") && command[index + 1] === "(")) {
      return true;
    }
  }
  return false;
}

/** Index of the host after ssh's options, or undefined when an option is not let through. */
function sshHostIndex(words: ShellWord[], start: number): number | undefined {
  let next = start;
  for (let word = words[next]; word?.value.startsWith("-"); word = words[next]) {
    if (word.commandStart || !word.literal) return undefined;
    next++;
    const flags = [...word.value.slice(1)];
    for (const [at, flag] of flags.entries()) {
      if (SSH_FLAGS.includes(flag)) continue;
      if (flag === "o") {
        // -oName=value carries its setting; -o takes the next word.
        const setting = at === flags.length - 1 ? words[next++] : undefined;
        if (setting && (!setting.literal || setting.commandStart)) return undefined;
        const name = (setting?.value ?? word.value.slice(at + 2)).split(/[=\s]/)[0] ?? "";
        if (!SSH_SETTINGS.has(name.toLowerCase())) return undefined;
        break;
      }
      if (!SSH_VALUE_FLAGS.includes(flag)) return undefined;
      // -p22 carries its value; -p takes the next word.
      if (at === flags.length - 1) next++;
      break;
    }
  }
  return next;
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
