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
const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "{",
  "time",
  "coproc",
]);
// Commands that evaluate a string argument as shell code or a subcommand: inspect the full segment.
const STRING_EXEC_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "csh",
  "tcsh",
  "fish",
  "eval",
  "source",
  ".",
  "su",
  "ssh",
  "watch",
  "tmux",
  "screen",
  "script",
  "at",
  "batch",
  "crontab",
]);
// Commands that invoke another command directly from their arguments.
const COMMAND_WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "nohup",
  "timeout",
  "setsid",
  "nice",
  "ionice",
  "exec",
  "command",
  "builtin",
  "xargs",
  "find",
  "parallel",
  "stdbuf",
  "unbuffer",
  "strace",
  "ltrace",
  "chroot",
  "nsenter",
  "unshare",
  "flock",
  "caffeinate",
  "taskset",
  "chrt",
  "runuser",
  "pkexec",
  "busybox",
]);
const ENV_ASSIGNMENT = /^[a-z_][a-z0-9_]*=/i;

/**
 * Short reason the command would reach beyond the bot's own work on a shared computer, when it
 * would. A literal check for honest mistakes: plain literal commands separated by `;`, `&&`, `||`
 * or `&` are checked per command so quoted data arguments to ordinary commands are not treated as
 * executed shell code, while string evaluators (`sh -c`, `eval`, ...), command wrappers (`sudo`,
 * `env`, `xargs`, ...), pipes, substitutions, variables, comments, newlines and unclosed quotes
 * remain inspected. A command that hides what it does is not looked into.
 */
export function protectedComputerLifecycleRefusal(command: string): string | undefined {
  // A command inside `ssh host '...'` runs on that host, not on the shared desktop.
  const stripped = withoutSshRemoteCommands(command);
  const segments = plainCommandSegments(stripped);
  if (!segments) return refusalForRawCommand(stripped);
  for (const segment of segments) {
    const refusal = refusalForSegment(segment);
    if (refusal) return refusal;
  }
  return undefined;
}

function refusalFromWords(
  words: string[],
  names: string[],
  redirected: boolean,
): string | undefined {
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
  if (redirected || (sharedPath && names.some((name) => CHANGE.test(name)))) {
    return "change to a shared file";
  }
  return undefined;
}

function refusalForRawCommand(raw: string): string | undefined {
  const { text, words, names } = commandWords(raw);
  const redirected =
    />\s*[^\s;&|]*(?:\.browser-profiles|\/tmp\/\.x11-unix|\/tmp\/\.x\d+-lock)/.test(text);
  return refusalFromWords(words, names, redirected);
}

type CommandSegment = {
  text: string;
  words: ShellWord[];
};

function refusalForSegment(segment: CommandSegment): string | undefined {
  if (
    segment.words.some(
      (word) => word.redirect === "out" && SHARED_PATH.test(word.value.toLowerCase()),
    )
  ) {
    return "change to a shared file";
  }
  const argv = segment.words.filter((word) => !word.redirect);
  let cmdIndex = 0;
  while (cmdIndex < argv.length) {
    const raw = argv[cmdIndex]?.value ?? "";
    if (SHELL_KEYWORDS.has(raw.toLowerCase()) || ENV_ASSIGNMENT.test(raw)) {
      cmdIndex++;
      continue;
    }
    break;
  }
  const cmdWords = argv.slice(cmdIndex);
  if (cmdWords.length === 0) return undefined;

  const values = cmdWords.map((word) => word.value.toLowerCase());
  const names = values.map((value) => value.split("/").at(-1) ?? "");
  const cmd = names[0] ?? "";
  const hasRgPre =
    names.includes("rg") && values.some((value) => value === "--pre" || value.startsWith("--pre="));

  if (STRING_EXEC_COMMANDS.has(cmd) || hasRgPre) {
    return refusalForRawCommand(segment.text);
  }

  if (COMMAND_WRAPPERS.has(cmd)) {
    const envSplitString =
      cmd === "env" &&
      cmdWords.some(
        (word) =>
          word.value === "-S" ||
          word.value === "--split-string" ||
          word.value.startsWith("--split-string="),
      );
    if (envSplitString || names.slice(1).some((name) => STRING_EXEC_COMMANDS.has(name))) {
      return refusalForRawCommand(segment.text);
    }
    return refusalFromWords(values, names, false);
  }

  if (
    cmd === "killall5" ||
    cmd === "xkill" ||
    KILL.test(cmd) ||
    cmd === "systemctl" ||
    cmd === "service" ||
    CHANGE.test(cmd)
  ) {
    return refusalFromWords(values, names, false);
  }

  return undefined;
}

function plainCommandSegments(command: string): CommandSegment[] | undefined {
  if (/[#\r\n]/.test(command) || usesOutputLocally(command, true)) return undefined;
  const words = shellWords(command);
  if (!words || words.some((word) => !word.literal)) return undefined;
  const segments: ShellWord[][] = [];
  for (const word of words) {
    const last = segments.at(-1);
    if (word.segmentStart || !last) {
      segments.push([word]);
    } else {
      last.push(word);
    }
  }
  return segments.map((segmentWords) => ({
    text: command.slice(segmentWords[0]!.start, segmentWords.at(-1)!.end),
    words: segmentWords,
  }));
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
  "serveraliveinterval",
  "serveralivecountmax",
  "stricthostkeychecking",
  "userknownhostsfile",
]);
const SEPARATOR = " \t\n;&|()<>";
const SEGMENT_SEPARATOR = "\n;&|()";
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
 * words the local shell passes to ssh unexpanded are blanked; anything unusual (comments, new
 * lines, other options, a local-looking host, ssh output fed to a pipe or substitution) leaves the
 * command as is. An ssh config alias for this machine is not looked into, like the rest of this
 * check.
 */
function withoutSshRemoteCommands(command: string): string {
  if (/[#\r\n]/.test(command) || usesOutputLocally(command)) return command;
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
function usesOutputLocally(command: string, allowLogicalOr = false): boolean {
  let quote = "";
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") quote = char === "'" ? "" : quote;
    else if (char === "\\") index++;
    else if (char === "`" || (char === "$" && command[index + 1] === "(")) return true;
    else if (quote === '"') quote = char === '"' ? "" : quote;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "|") {
      if (allowLogicalOr && command[index + 1] === "|") {
        index++;
        continue;
      }
      return true;
    } else if ((char === "<" || char === ">") && command[index + 1] === "(") {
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
  segmentStart: boolean;
  redirect?: "in" | "out" | "fd";
};

/** Shell words with their unquoted value, or undefined when a quote is left open. */
function shellWords(command: string): ShellWord[] | undefined {
  const words: ShellWord[] = [];
  let commandStart = true;
  let segmentStart = true;
  let pendingRedirect: "in" | "out" | undefined;
  let index = 0;
  while (index < command.length) {
    const sep = command[index] ?? "";
    if (SEPARATOR.includes(sep)) {
      if (sep === "&" && command[index + 1] === ">") {
        commandStart = true;
        pendingRedirect = "out";
        index += command[index + 2] === ">" ? 3 : 2;
        continue;
      }
      if (sep === ">" || sep === "<") {
        const prev = words.at(-1);
        if (prev && prev.end === index && /^\d+$/.test(command.slice(prev.start, prev.end))) {
          prev.redirect = "fd";
        }
        commandStart = true;
        const next = command[index + 1];
        if (sep === ">") {
          pendingRedirect = "out";
          index += next === ">" || next === "|" || next === "&" ? 2 : 1;
        } else if (next === ">") {
          pendingRedirect = "out";
          index += 2;
        } else {
          pendingRedirect = "in";
          if (next === "<") index += command[index + 2] === "<" ? 3 : 2;
          else index += next === "&" ? 2 : 1;
        }
        continue;
      }
      if (!" \t".includes(sep)) commandStart = true;
      if (SEGMENT_SEPARATOR.includes(sep)) {
        segmentStart = true;
        pendingRedirect = undefined;
      }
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
    words.push({
      start,
      end: index,
      value,
      literal,
      commandStart,
      segmentStart,
      ...(pendingRedirect ? { redirect: pendingRedirect } : {}),
    });
    commandStart = false;
    segmentStart = false;
    pendingRedirect = undefined;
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
