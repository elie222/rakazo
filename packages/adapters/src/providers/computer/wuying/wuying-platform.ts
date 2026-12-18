import type { CommandRequest } from "@rakazo/adapter-kit";
import { sandboxCommandArgv } from "../../../computers/sandbox/sandbox-command-environment.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";

// Windows command lines stop at 32,767 characters, including the program and other arguments.
const MAX_ENCODED_COMMAND_CHARS = 30_000;
/** Files to write into a run's folder, then the program that runs them out of sight. */
export interface WuyingLaunch {
  files: { name: string; data: string }[];
  program: string;
  args: string[];
}

/** A key the gateway presses by name, or a chord in the notation of the desktop's key sender. */
type WuyingKeyPress = { native: string; chord?: undefined } | { native?: undefined; chord: string };

/**
 * What differs between a Windows and a Linux desktop behind the same gateway tools: paths,
 * quoting, and the short scripts that do what the gateway has no tool for.
 */
export interface WuyingPlatform {
  /** The OS as Node names it, which is how a computer's environment reports it. */
  readonly os: "win32" | "linux";
  /** The desktop user's home folder. Computers' homes and run folders live below it. */
  readonly profile: string;
  readonly separator: "\\" | "/";
  /** The shell bots' commands run in. */
  readonly shell: string;
  /** The program that opens a file or folder on the screen. */
  readonly opener: string;
  join(...parts: string[]): string;
  /** The folder names from the profile down to a path inside it; undefined for one outside. */
  below(path: string): string[] | undefined;
  /** A command request as the gateway should run it. */
  command(request: CommandRequest): {
    program: string;
    args: string[];
    env: Record<string, string>;
  };
  /** A short script as a program and arguments for one gateway call. */
  script(text: string): { program: string; args: string[] };
  /**
   * A detached command: its output goes to `out` and `err` while it runs and its exit code to
   * `exit` last, so a caller knows it ended once that file exists. `stop` is a script that ends
   * what stopping the launched program leaves running.
   */
  background(
    program: string,
    args: string[],
    paths: { dir: string; cwd: string; out: string; err: string; exit: string },
  ): WuyingLaunch & { stop?: string };
  /**
   * A script that joins `<stem>.part0` to `<stem>.part<count - 1>` beside the target, checks the
   * whole against its SHA-256, and only then moves it over the target.
   */
  joinPieces(stem: string, count: number, sha256: string, target: string): string;
  /** A script that removes a write's pieces and its unfinished join. */
  removePieces(stem: string, count: number): string;
  /** A script that sets or clears a file's executable bit, where files have one. */
  setExecutable?(path: string, executable: boolean): string;
  keyPress(key: string, modifiers?: readonly string[]): WuyingKeyPress;
  /** Sends a chord and then creates `done`. */
  chord(chord: string, run: { dir: string; done: string }): WuyingLaunch;
  /** Throws when the desktop cannot type the whole text. */
  assertTypeable(text: string): void;
}

const POWERSHELL_UTF8 =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';";

/**
 * The gateway reads output as UTF-8, while Windows consoles default to the system code page
 * (GBK on Chinese systems). PowerShell commands switch their output to UTF-8 first. They also
 * keep progress to themselves: with no console to draw it on, PowerShell writes each progress
 * record into the error output as a block of XML.
 */
function utf8Output(argv: string[]): string[] {
  const command = argv.indexOf("-Command");
  if (!isPowerShell(argv[0] ?? "") || command < 0) return argv;
  if (command + 1 >= argv.length) return argv;
  const next = [...argv];
  next[command + 1] = POWERSHELL_UTF8 + argv[command + 1];
  return next;
}

function isPowerShell(program: string) {
  return /^(powershell|pwsh)(\.exe)?$/i.test(program);
}

/** One argument quoted the way Windows' CommandLineToArgvW reads it back. */
export function quoteWindowsArgument(argument: string) {
  if (argument && !/[\s"]/.test(argument)) return argument;
  let quoted = '"';
  let slashes = 0;
  for (const char of argument) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? slashes * 2 + 1 : slashes) + char;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

// Key names as computer tools send them (X11 keysyms and common aliases), lowercased, mapped to
// the gateway's own names, to SendKeys codes and to the keysyms xdotool reads.
const NAMED_KEYS: Record<string, { native?: string; sendKeys: string; keysym: string }> = {
  return: { native: "Enter", sendKeys: "{ENTER}", keysym: "Return" },
  enter: { native: "Enter", sendKeys: "{ENTER}", keysym: "Return" },
  kp_enter: { native: "Enter", sendKeys: "{ENTER}", keysym: "KP_Enter" },
  backspace: { native: "Backspace", sendKeys: "{BS}", keysym: "BackSpace" },
  tab: { native: "Tab", sendKeys: "{TAB}", keysym: "Tab" },
  escape: { native: "Escape", sendKeys: "{ESC}", keysym: "Escape" },
  esc: { native: "Escape", sendKeys: "{ESC}", keysym: "Escape" },
  space: { native: "Space", sendKeys: " ", keysym: "space" },
  delete: { native: "Delete", sendKeys: "{DEL}", keysym: "Delete" },
  del: { native: "Delete", sendKeys: "{DEL}", keysym: "Delete" },
  home: { native: "Home", sendKeys: "{HOME}", keysym: "Home" },
  end: { native: "End", sendKeys: "{END}", keysym: "End" },
  up: { native: "Up", sendKeys: "{UP}", keysym: "Up" },
  down: { native: "Down", sendKeys: "{DOWN}", keysym: "Down" },
  left: { native: "Left", sendKeys: "{LEFT}", keysym: "Left" },
  right: { native: "Right", sendKeys: "{RIGHT}", keysym: "Right" },
  prior: { native: "PageUp", sendKeys: "{PGUP}", keysym: "Prior" },
  page_up: { native: "PageUp", sendKeys: "{PGUP}", keysym: "Prior" },
  pageup: { native: "PageUp", sendKeys: "{PGUP}", keysym: "Prior" },
  next: { native: "PageDown", sendKeys: "{PGDN}", keysym: "Next" },
  page_down: { native: "PageDown", sendKeys: "{PGDN}", keysym: "Next" },
  pagedown: { native: "PageDown", sendKeys: "{PGDN}", keysym: "Next" },
  insert: { sendKeys: "{INS}", keysym: "Insert" },
};
const MODIFIERS: Record<string, { native: string; sendKeys?: string; keysym: string }> = {
  ctrl: { native: "Control", sendKeys: "^", keysym: "ctrl" },
  control: { native: "Control", sendKeys: "^", keysym: "ctrl" },
  control_l: { native: "Control", sendKeys: "^", keysym: "ctrl" },
  control_r: { native: "Control", sendKeys: "^", keysym: "ctrl" },
  shift: { native: "Shift", sendKeys: "+", keysym: "shift" },
  shift_l: { native: "Shift", sendKeys: "+", keysym: "shift" },
  shift_r: { native: "Shift", sendKeys: "+", keysym: "shift" },
  alt: { native: "Alt", sendKeys: "%", keysym: "alt" },
  alt_l: { native: "Alt", sendKeys: "%", keysym: "alt" },
  alt_r: { native: "Alt", sendKeys: "%", keysym: "alt" },
  // SendKeys has no Windows key, so there it can only be pressed alone.
  super: { native: "Meta", keysym: "super" },
  super_l: { native: "Meta", keysym: "super" },
  meta: { native: "Meta", keysym: "super" },
  win: { native: "Meta", keysym: "super" },
  cmd: { native: "Meta", keysym: "super" },
};
// xdotool reads `+` between keys, so punctuation goes by its keysym name.
const PUNCTUATION_KEYSYMS: Record<string, string> = {
  "!": "exclam",
  '"': "quotedbl",
  "#": "numbersign",
  $: "dollar",
  "%": "percent",
  "&": "ampersand",
  "'": "apostrophe",
  "(": "parenleft",
  ")": "parenright",
  "*": "asterisk",
  "+": "plus",
  ",": "comma",
  "-": "minus",
  ".": "period",
  "/": "slash",
  ":": "colon",
  ";": "semicolon",
  "<": "less",
  "=": "equal",
  ">": "greater",
  "?": "question",
  "@": "at",
  "[": "bracketleft",
  "\\": "backslash",
  "]": "bracketright",
  "^": "asciicircum",
  _: "underscore",
  "`": "grave",
  "{": "braceleft",
  "|": "bar",
  "}": "braceright",
  "~": "asciitilde",
};

/**
 * One key press split into the modifiers held and the key pressed; keys also arrive as `ctrl+a`
 * in the key itself. `native` is the gateway's name for a key it can press by itself.
 */
function keyParts(key: string, modifiers: readonly string[]) {
  const parts = [...modifiers, ...(key.length > 1 ? key.split("+") : [key])]
    .map((part) => part.trim())
    .filter(Boolean);
  const main = parts.pop();
  if (!main) throw new Error("No key to press");
  const held = parts.map((part) => {
    const modifier = MODIFIERS[part.toLowerCase()];
    if (!modifier) throw new Error(`Unknown modifier key: ${part}`);
    return modifier;
  });
  const lower = main.toLowerCase();
  const named = NAMED_KEYS[lower];
  const modifierOnly = MODIFIERS[lower];
  return {
    main,
    held,
    named,
    modifierOnly,
    fn: /^f([1-9]|1[0-6])$/.exec(lower)?.[1],
    native: held.length
      ? undefined
      : (modifierOnly?.native ?? named?.native ?? (main.length === 1 ? main : undefined)),
  };
}

/**
 * One key press as the gateway's key name when it is a single key, or as a SendKeys string when
 * it needs modifiers held.
 */
export function windowsKeyChord(
  key: string,
  modifiers: readonly string[] = [],
): { native: string; sendKeys?: undefined } | { native?: undefined; sendKeys: string } {
  const { main, held, named, modifierOnly, fn, native } = keyParts(key, modifiers);
  if (native !== undefined) return { native };
  if (held.some((modifier) => !modifier.sendKeys) || modifierOnly)
    throw new Error("This key combination is not available on Windows computers");
  let code: string;
  if (named) code = named.sendKeys;
  else if (fn) code = `{F${fn}}`;
  else if (main.length === 1 && /^[\x20-\x7e]$/.test(main))
    // SendKeys reads these characters as syntax, and a capital letter as Shift plus the letter.
    code = /[+^%~(){}[\]]/.test(main) ? `{${main}}` : main.toLowerCase();
  else throw new Error(`Unknown key: ${main}`);
  return { sendKeys: `${held.map((modifier) => modifier.sendKeys).join("")}${code}` };
}

/**
 * One key press as the gateway's key name when it is a single key, or as the `ctrl+shift+Left`
 * string xdotool presses when it needs modifiers held.
 */
export function linuxKeyChord(key: string, modifiers: readonly string[] = []): WuyingKeyPress {
  const { main, held, named, modifierOnly, fn, native } = keyParts(key, modifiers);
  if (native !== undefined) return { native };
  let keysym: string;
  if (modifierOnly) keysym = modifierOnly.keysym;
  else if (named) keysym = named.keysym;
  else if (fn) keysym = `F${fn}`;
  else if (main.length === 1 && /^[\x21-\x7e]$/.test(main))
    // A capital letter would press Shift as well.
    keysym = PUNCTUATION_KEYSYMS[main] ?? main.toLowerCase();
  else throw new Error(`Unknown key: ${main}`);
  return { chord: [...held.map((modifier) => modifier.keysym), keysym].join("+") };
}

/**
 * PowerShell that moves one quoted path over the file at another. Unlike Move-Item, a folder at
 * the target is an error rather than somewhere to put the file.
 */
function psMoveOver(from: string, to: string) {
  return `if ([IO.File]::Exists(${to})) { [IO.File]::Delete(${to}) }; [IO.File]::Move(${from}, ${to})`;
}

/** A PowerShell single-quoted string literal. PowerShell also closes one on curly single quotes. */
export function psLiteral(value: string) {
  return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/** Runs a UTF-8 script file without the execution policy that gates `-File`. */
function psRunFile(path: string, preserveExit = false) {
  const read = `(Get-Content -Raw -Encoding UTF8 -LiteralPath ${psLiteral(path)})`;
  // Check $? inside the evaluated script, before Invoke-Expression can mask a failed native call.
  const check = "if (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }";
  return preserveExit
    ? `Invoke-Expression (${read} + [Environment]::NewLine + ${psLiteral(check)})`
    : `Invoke-Expression ${read}`;
}

const HIDDEN_POWERSHELL = ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden"];

/**
 * Starts the command with its output redirected to files and records its exit code last, so a
 * caller can read the output while it runs and knows it ended once the exit file exists.
 */
function backgroundRunScript(
  program: string,
  args: string[],
  paths: { cwd: string; out: string; err: string; exit: string },
  child: string,
) {
  const commandLine = args.map(quoteWindowsArgument).join(" ");
  return [
    "$ErrorActionPreference = 'Stop'",
    "$code = 127",
    "try {",
    `  $p = Start-Process -FilePath ${psLiteral(program)}${commandLine ? ` -ArgumentList ${psLiteral(commandLine)}` : ""} -WorkingDirectory ${psLiteral(paths.cwd)} -RedirectStandardOutput ${psLiteral(paths.out)} -RedirectStandardError ${psLiteral(paths.err)} -NoNewWindow -PassThru`,
    // Reading the handle first keeps ExitCode available after the wait.
    "  $null = $p.Handle",
    // The child may finish before StartTime is queried. Even if recording its identity
    // fails, keep waiting for the real exit code rather than orphaning a running render.
    "  if (!$p.HasExited) {",
    "    try {",
    `      [IO.File]::WriteAllText(${psLiteral(child)}, ([string]$p.Id + ':' + $p.StartTime.ToFileTimeUtc()))`,
    "    } catch { if (!$p.HasExited) { Write-Warning ($_.Exception.GetType().Name) } }",
    "  }",
    "  $p.WaitForExit()",
    "  $code = $p.ExitCode",
    "} catch {",
    `  [IO.File]::WriteAllText(${psLiteral(paths.err)}, $_.Exception.Message)`,
    "}",
    `[IO.File]::WriteAllText(${psLiteral(`${paths.exit}.tmp`)}, [string]$code)`,
    `Move-Item -LiteralPath ${psLiteral(`${paths.exit}.tmp`)} -Destination ${psLiteral(paths.exit)}`,
  ].join("\r\n");
}

/** Stopping the gateway launcher can leave PowerShell and the render process running. */
function stopWindowsTree(child: string, exit: string) {
  return [
    `if ([IO.File]::Exists(${psLiteral(exit)}) -or ![IO.File]::Exists(${psLiteral(child)})) { return }`,
    `$record = [IO.File]::ReadAllText(${psLiteral(child)})`,
    "if ($record -notmatch '^([0-9]{1,10}):([0-9]{1,19})$') { return }",
    // Keep the handle open through taskkill and refuse a PID the OS has already reused.
    "$p = Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue",
    "if (!$p) { return }",
    "$null = $p.Handle",
    "if (!$p.HasExited -and $p.StartTime.ToFileTimeUtc() -eq [long]$Matches[2]) { & ([Environment]::SystemDirectory + '\\taskkill.exe') /PID $p.Id /T /F }",
  ].join("; ");
}

/** A Windows desktop: PowerShell scripts, backslash paths, chords through SendKeys. */
export function windowsDesktop(profile: string): WuyingPlatform {
  const join = (...parts: string[]) => parts.join("\\");
  // Parts are named by index, so the join script stays short however large the file is.
  const part = (stem: string, index: string) => `${psLiteral(stem)} + '.part' + ${index}`;
  return {
    os: "win32",
    profile,
    separator: "\\",
    shell: "powershell.exe",
    opener: "explorer.exe",
    join,
    below(path) {
      const prefix = `${profile}\\`;
      // Windows reads a path the same whatever its case.
      return path.toLowerCase().startsWith(prefix.toLowerCase())
        ? path.slice(prefix.length).split("\\")
        : undefined;
    },
    command(request) {
      const [program = "cmd.exe", ...args] = utf8Output(
        request.argv.length ? request.argv : ["cmd.exe", "/c", "echo ready"],
      );
      // Python writes in the system code page (GBK on Chinese systems) unless told otherwise,
      // while output is read as UTF-8. Its UTF-8 mode reads and writes files the same way.
      const env: Record<string, string> = {
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ...request.env,
      };
      // The gateway's environment overlay has no unset; an empty value is the closest it offers.
      for (const name of request.unsetEnv ?? []) env[name] = "";
      return { program, args, env };
    },
    script: (text) => ({
      program: "powershell.exe",
      args: [...HIDDEN_POWERSHELL, "-Command", text],
    }),
    background(program, args, paths) {
      const files: WuyingLaunch["files"] = [];
      let runArgs = args;
      const script = args.indexOf("-Command");
      if (isPowerShell(program) && script >= 0 && script + 1 < args.length) {
        // Encoded, the command needs no quoting and keeps the exit code -Command gives it in the
        // foreground. Only one too long for a command line goes through a file.
        const encoded = Buffer.from(args[script + 1] ?? "", "utf16le").toString("base64");
        const encodedArgs = [
          ...args.slice(0, script),
          "-EncodedCommand",
          encoded,
          ...args.slice(script + 2),
        ];
        if ([program, ...encodedArgs].join(" ").length <= MAX_ENCODED_COMMAND_CHARS) {
          runArgs = encodedArgs;
        } else {
          files.push({ name: "command.ps1", data: args[script + 1] ?? "" });
          runArgs = [...args.slice(0, script + 1), psRunFile(join(paths.dir, "command.ps1"), true)];
        }
      }
      const child = join(paths.dir, "child");
      files.push({ name: "run.ps1", data: backgroundRunScript(program, runArgs, paths, child) });
      return {
        files,
        program: "powershell.exe",
        args: [...HIDDEN_POWERSHELL, "-Command", psRunFile(join(paths.dir, "run.ps1"))],
        stop: stopWindowsTree(child, paths.exit),
      };
    },
    joinPieces(stem, count, sha256, target) {
      const joined = psLiteral(`${stem}.joined`);
      return `$ErrorActionPreference = 'Stop'; $out = [IO.File]::Create(${joined}); try { for ($i = 0; $i -lt ${count}; $i++) { $b = [IO.File]::ReadAllBytes(${part(stem, "$i")}); $out.Write($b, 0, $b.Length) } } finally { $out.Close() }; if ((Get-FileHash -LiteralPath ${joined} -Algorithm SHA256).Hash -ne '${sha256}') { throw 'The file did not arrive whole' }; ${psMoveOver(joined, psLiteral(target))}`;
    },
    removePieces(stem, count) {
      return `for ($i = 0; $i -lt ${count}; $i++) { Remove-Item -LiteralPath (${part(stem, "$i")}) -Force -ErrorAction SilentlyContinue }; Remove-Item -LiteralPath ${psLiteral(`${stem}.joined`)} -Force -ErrorAction SilentlyContinue`;
    },
    keyPress(key, modifiers) {
      const press = windowsKeyChord(key, modifiers);
      return press.sendKeys === undefined ? { native: press.native } : { chord: press.sendKeys };
    },
    // Windows' own SendKeys, from a windowless script that leaves the foreground window focused.
    chord(chord, run) {
      return {
        files: [
          {
            name: "keys.vbs",
            data: [
              `CreateObject("WScript.Shell").SendKeys "${chord.replace(/"/g, '""')}"`,
              `CreateObject("Scripting.FileSystemObject").CreateTextFile("${run.done}").Close`,
            ].join("\r\n"),
          },
        ],
        program: "wscript.exe",
        args: ["//B", "//Nologo", join(run.dir, "keys.vbs")],
      };
    },
    assertTypeable() {},
  };
}

/** A Linux desktop: POSIX shell scripts, slash paths, chords through xdotool. */
export function linuxDesktop(home: string, shell: string): WuyingPlatform {
  const join = (...parts: string[]) => parts.join("/");
  const hashOf = (file: string) => `"$(sha256sum < ${file} | cut -c1-64)"`;
  /** Moves a file over another; like the Windows move, a folder at the target is an error. */
  const moveOver = (from: string, to: string) => `[ ! -d ${to} ] && mv -f -- ${from} ${to}`;
  return {
    os: "linux",
    profile: home,
    separator: "/",
    shell,
    opener: "xdg-open",
    join,
    below(path) {
      const prefix = `${home}/`;
      return path.startsWith(prefix) ? path.slice(prefix.length).split("/") : undefined;
    },
    command(request) {
      const argv = request.argv.length ? request.argv : ["/bin/sh", "-c", "echo ready"];
      const [program = "/bin/sh", ...args] = sandboxCommandArgv({ ...request, argv });
      return { program, args, env: { ...request.env } };
    },
    script: (text) => ({ program: "/bin/sh", args: ["-c", text] }),
    background(program, args, paths) {
      const pid = shellQuote(join(paths.dir, "pid"));
      const pending = shellQuote(`${paths.exit}.tmp`);
      return {
        files: [
          {
            name: "run.sh",
            data: [
              `cd -- ${shellQuote(paths.cwd)} || { printf 1 > ${pending}; mv -f -- ${pending} ${shellQuote(paths.exit)}; exit 1; }`,
              // Its own session, so everything the command starts can be stopped with it.
              `setsid ${[program, ...args].map(shellQuote).join(" ")} > ${shellQuote(paths.out)} 2> ${shellQuote(paths.err)} < /dev/null &`,
              `printf %s "$!" > ${pid}`,
              'wait "$!"',
              `printf %s "$?" > ${pending}`,
              `mv -f -- ${pending} ${shellQuote(paths.exit)}`,
              "",
            ].join("\n"),
          },
        ],
        program: "/bin/sh",
        args: [join(paths.dir, "run.sh")],
        // Stopping the launcher leaves the command running, so its whole session is ended.
        stop: `pid=$(cat ${pid}) || exit 1; case "$pid" in ''|0*|1|*[!0-9]*) exit 1;; esac; kill -s KILL -- "-$pid"`,
      };
    },
    joinPieces(stem, count, sha256, target) {
      return [
        "set -e",
        `s=${shellQuote(stem)}`,
        "i=0",
        // Parts are named by index, so the script stays short however large the file is.
        `while [ "$i" -lt ${count} ]; do cat -- "$s.part$i"; i=$((i + 1)); done > "$s.joined"`,
        `[ ${hashOf('"$s.joined"')} = ${sha256} ] || { echo 'The file did not arrive whole' >&2; exit 1; }`,
        moveOver('"$s.joined"', shellQuote(target)),
      ].join("\n");
    },
    removePieces(stem, count) {
      return `s=${shellQuote(stem)}; i=0; while [ "$i" -lt ${count} ]; do rm -f -- "$s.part$i"; i=$((i + 1)); done; rm -f -- "$s.joined"`;
    },
    setExecutable: (path, executable) => `chmod ${executable ? "+x" : "-x"} -- ${shellQuote(path)}`,
    keyPress: linuxKeyChord,
    chord(chord, run) {
      return {
        files: [],
        program: "/bin/sh",
        args: ["-c", `xdotool key ${shellQuote(chord)} && : > ${shellQuote(run.done)}`],
      };
    },
    assertTypeable(text) {
      // The desktop's text input takes ASCII only, and would stop partway through anything else.
      if (/[\u0080-￿]/.test(text))
        throw new Error(
          "Linux computers type ASCII characters only, and this text has others. Nothing was typed",
        );
    },
  };
}
