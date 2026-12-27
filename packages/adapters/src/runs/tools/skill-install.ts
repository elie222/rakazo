import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { mapConcurrent } from "@rakazo/core";
import type { ComputerMode, PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import { manageComputerWorkspaceDirectories } from "../../computers/computer-workspace.js";
import { nativeShellCommandArgv, psLiteral } from "../../computers/host/native-shell.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import {
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
} from "../../computers/screens/computer-support.js";
import type { SkillOnComputer } from "../../tools/skill-tools.js";
import { skillForComputer, skillVersions } from "../../tools/skill-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { skillCopiesOutdatedNotice } from "./run-tools-computer.prompt.js";

/** Relative to the bot's shell starting folder, which is the bot's own on every kind of computer. */
const SKILLS_FOLDER = ".skills";
/**
 * Records which version of the skill the folder holds and the files that version put there. The bot
 * can change it, so it only ever picks among the real files inside the folder.
 */
const STAMP_FILE = ".rakazo-skill";
const StampSchema = z.object({
  version: z.string().optional(),
  // No file name holds a NUL, and no command can be given one.
  files: z.array(z.string().refine((name) => !name.includes("\0"))),
  /** The folder may hold files of an earlier version that no list names. */
  incomplete: z.boolean().optional(),
});
const NO_STAMP: z.infer<typeof StampSchema> = { files: [] };
const MAX_STAMP_BYTES = 64 * 1024;
const WRITES_AT_ONCE = 8;

function folderTag(skillId: string): string {
  return `-${createHash("sha256").update(skillId).digest("hex").slice(0, 8)}`;
}

/** The name keeps the folder readable; the id keeps skills whose names shorten alike apart. */
export function skillFolder(skill: Pick<SkillOnComputer, "id" | "name">): string {
  const slug = skill.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|-+$/g, "");
  return path.posix.join(SKILLS_FOLDER, `${slug || "skill"}${folderTag(skill.id)}`);
}

function skillFingerprint(skill: SkillOnComputer): string {
  const hash = createHash("sha256").update(skill.content);
  for (const [file, text] of Object.entries(skill.files).sort(([a], [b]) => a.localeCompare(b)))
    hash.update(`\0${file}\0${text}`);
  return hash.digest("hex");
}

/** One bot's home on the computer its commands run on. */
export type SkillCopyHome = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  computer: ComputerRef;
  mode: ComputerMode;
  botId: string;
  /** Whose skills the bot uses. */
  owner: { spaceId: string; userId: string };
  context: AdapterContext;
  /** Called before the home changes. */
  onWrite?: () => void;
};

function skillCopyHome(ctx: RunContext, computer: ComputerRef): SkillCopyHome {
  return {
    prisma: ctx.deps.prisma,
    sandbox: ctx.deps.sandbox,
    computer,
    mode: ctx.computer.mode,
    botId: ctx.bot.id,
    owner: ctx.run,
    context: ctx.context,
    onWrite: () => ctx.computer.checkpoint.markDirty(),
  };
}

function inHome(home: SkillCopyHome, file: string) {
  return resolveBotWorkspacePath(home.mode, home.botId, file);
}

function list(home: SkillCopyHome, folder: string) {
  return home.sandbox.listFiles(home.computer, inHome(home, folder), home.context);
}

/**
 * The skill folders in the bot's home. Their parent is made first, so a listing that fails is a
 * failure and never reads as none.
 */
async function copiedFolders(home: SkillCopyHome): Promise<Set<string>> {
  await manageComputerWorkspaceDirectories(
    home.sandbox,
    home.computer,
    { action: "ensure", paths: [inHome(home, SKILLS_FOLDER)] },
    home.context,
  );
  const entries = await list(home, SKILLS_FOLDER);
  return new Set(
    entries.map((entry) => path.posix.join(SKILLS_FOLDER, path.posix.basename(entry.path))),
  );
}

/**
 * Reads a folder's stamp, or returns undefined when nothing there lists the files: no stamp, one
 * from a release that listed none, or one the bot broke. A read that only failed this time throws.
 */
async function readStamp(home: SkillCopyHome, folder: string) {
  const entries = await list(home, folder);
  if (!entries.length) return NO_STAMP;
  const stamp = entries.find((entry) => path.posix.basename(entry.path) === STAMP_FILE);
  if (stamp?.kind !== "file" || stamp.size > MAX_STAMP_BYTES) return;
  const file = path.posix.join(folder, STAMP_FILE);
  let text: string;
  try {
    const bytes = await home.sandbox.readFile(home.computer, inHome(home, file), home.context, {
      maxBytes: MAX_STAMP_BYTES,
    });
    text = new TextDecoder().decode(bytes);
  } catch (error) {
    if (await isBlocked(home, file)) return;
    throw error;
  }
  try {
    return StampSchema.parse(JSON.parse(text));
  } catch {
    return;
  }
}

/**
 * Makes a folder hold the skill's files, removing those an earlier copy put there and no others.
 * Returns whether no unlisted file of an earlier copy can be left, which the stamp remembers.
 */
async function writeCopy(
  home: SkillCopyHome,
  folder: string,
  skill: SkillOnComputer,
  copied: boolean,
): Promise<boolean> {
  const files: Record<string, string> = { ...skill.files, "SKILL.md": skill.content };
  const version = skillFingerprint(skill);
  const installed = copied ? await readStamp(home, folder) : NO_STAMP;
  if (installed?.version === version) return !installed.incomplete;
  const write = (file: string, text: string) =>
    home.sandbox.writeFile(
      home.computer,
      {
        path: inHome(home, path.posix.join(folder, file)),
        content: new TextEncoder().encode(text),
        executable: text.startsWith("#!"),
      },
      home.context,
    );
  const names = Object.keys(files);
  home.onWrite?.();
  if (!installed) await setStampAside(home, folder);
  const incomplete = !installed || installed.incomplete;
  const listed = installed?.files ?? [];
  // Without a version, a copy cut short is redone, and still knows every file it may hold.
  const held = [...new Set([...listed, ...names])];
  const writeHeld = () => write(STAMP_FILE, JSON.stringify({ files: held, incomplete }));
  try {
    await writeHeld();
  } catch (error) {
    // Some computers leave a link out of the listing, so only the write meets it.
    if (!(await isBlocked(home, path.posix.join(folder, STAMP_FILE)))) throw error;
    await setStampAside(home, folder);
    await writeHeld();
  }
  const withdrawn = listed.filter((file) => !Object.hasOwn(files, file));
  if (withdrawn.length) await removeFiles(home, folder, withdrawn);
  await mapConcurrent(names, WRITES_AT_ONCE, (file) => write(file, files[file]!));
  await write(STAMP_FILE, JSON.stringify({ version, files: names, incomplete }));
  return !incomplete;
}

/** Runs a command in the bot's home and returns its output. A command that fails throws. */
async function runInHome(home: SkillCopyHome, argv: string[], windowsCommand: string) {
  const native = sandboxKindCapabilities(home.computer.kind).nativeShell
    ? await home.sandbox.environment?.(home.computer, home.context)
    : undefined;
  const request = {
    argv: native?.platform === "win32" ? nativeShellCommandArgv(windowsCommand, native) : argv,
    cwd: resolveBotWorkspaceCwd(home.mode, home.botId, undefined),
  };
  let stdout = "";
  let stderr = "";
  for await (const event of home.sandbox.execute(home.computer, request, home.context)) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "stderr") stderr += event.data;
    if (event.type === "exit" && event.code !== 0)
      throw new Error(stderr.trim() || "could not update a skill's folder");
  }
  return stdout;
}

/** Whether a file is a link or may not be used, unlike a read or write that only failed once. */
async function isBlocked(home: SkillCopyHome, file: string) {
  const answer = await runInHome(
    home,
    [
      "sh",
      "-c",
      'if [ -L "$1" ] || { [ -e "$1" ] && ! { [ -r "$1" ] && [ -w "$1" ]; }; }; then echo blocked; fi',
      "sh",
      file,
    ],
    `$file = Get-Item -Force -LiteralPath ${psLiteral(file)} -ErrorAction Stop
if ($file.LinkType -eq 'SymbolicLink') { 'blocked'; exit }
try { [IO.File]::Open($file.FullName, 'Open', 'ReadWrite').Dispose() }
catch { if ($_.Exception.InnerException -is [UnauthorizedAccessException]) { 'blocked' } }`,
  );
  return answer.trim() === "blocked";
}

/** Renames whatever is in the stamp's place, so nothing the bot put there is lost. */
async function setStampAside(home: SkillCopyHome, folder: string) {
  const aside = `${STAMP_FILE}-${randomUUID().slice(0, 8)}`;
  await runInHome(
    home,
    [
      "sh",
      "-c",
      '[ -L "$1" ] || [ -L "$2" ] || ! { [ -e "$2/$3" ] || [ -L "$2/$3" ]; } || mv "$2/$3" "$2/$4"',
      "sh",
      SKILLS_FOLDER,
      folder,
      STAMP_FILE,
      aside,
    ],
    `$ErrorActionPreference = 'Stop'
${TEST_LINK}
if (-not (Test-Link (Get-Item -Force -LiteralPath ${psLiteral(SKILLS_FOLDER)})) -and -not (Test-Link (Get-Item -Force -LiteralPath ${psLiteral(folder)}))) {
  Get-ChildItem -Force -LiteralPath ${psLiteral(folder)} |
    Where-Object { $_.Name -eq ${psLiteral(STAMP_FILE)} } |
    Rename-Item -Force -NewName ${psLiteral(aside)}
}`,
  );
}

/**
 * Deletes the named files of a skill folder. Both commands walk the folder without entering links
 * and compare names, so a name can only ever pick a real file inside it.
 */
async function removeFiles(home: SkillCopyHome, folder: string, names: string[]) {
  await runInHome(home, removeFilesArgv(folder, names), removeFilesOnWindows(folder, names));
}

function removeFilesArgv(folder: string, names: string[]) {
  const matches = names.flatMap((name) => [
    "-o",
    "-path",
    `${folder}/${name}`.replace(/[\\*?[\]]/g, "\\$&"),
  ]);
  return [
    "sh",
    "-c",
    // Only -delete holds each folder open, so no link swapped in leads out, but it cannot skip a
    // folder. The second walk, which does, tells whether a named file is left.
    `find ${SKILLS_FOLDER} "$@" -delete
left=$(find ${SKILLS_FOLDER} -name '${STAMP_FILE}-*' -prune -o "$@" -print) && [ -z "$left" ]`,
    "sh",
    "-type",
    "f",
    "(",
    ...matches.slice(1),
    ")",
  ];
}

/**
 * Windows PowerShell can leave a junction's LinkType empty, and a cloud placeholder folder has none
 * either. Neither is entered: the error reaches the bot as a notice that names the skill.
 */
const TEST_LINK = `function Test-Link($item) {
  if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
  if ($item.LinkType -in 'SymbolicLink', 'Junction') { return $true }
  throw "$($item.FullName) may be a link"
}`;

export function removeFilesOnWindows(folder: string, names: string[]) {
  return `$ErrorActionPreference = 'Stop'
$names = @(${names.map(psLiteral).join(", ")})
${TEST_LINK}
function Remove-Named($folder, $prefix) {
  foreach ($item in Get-ChildItem -Force -LiteralPath $folder) {
    $name = $prefix + $item.Name
    if ($item.PSIsContainer) {
      $inside = $names | Where-Object { $_.StartsWith($name + '/', 'OrdinalIgnoreCase') }
      if ($inside -and -not (Test-Link $item)) { Remove-Named $item.FullName ($name + '/') }
    }
    elseif ($names -contains $name -and $item.LinkType -ne 'SymbolicLink') {
      Remove-Item -Force -LiteralPath $item.FullName
    }
  }
}
$folder = Get-Item -Force -LiteralPath ${psLiteral(folder)}
if (-not (Test-Link $folder) -and -not (Test-Link (Get-Item -Force -LiteralPath ${psLiteral(SKILLS_FOLDER)}))) {
  Remove-Named $folder.FullName ''
}`;
}

/**
 * Copies a skill's SKILL.md and files to the bot's computer, so its scripts can run there. Any
 * computer may be new, replaced or another bot's, so each read checks the folder and rewrites it
 * when it is missing or holds another version.
 * The notice says that files an earlier version put there may be left.
 */
export async function installSkillOnComputer(
  ctx: RunContext,
  call: ToolCall,
  skill: SkillOnComputer,
): Promise<{ folder: string; notice?: string }> {
  const folder = skillFolder(skill);
  const home = skillCopyHome(ctx, await ctx.computer.get("tool", call.name));
  const complete = await writeCopy(home, folder, skill, (await copiedFolders(home)).has(folder));
  return {
    // Spelled from the shell's starting folder, where the bot's commands begin.
    folder: `./${folder}`,
    ...(complete ? {} : { notice: skillCopiesOutdatedNotice([skill.name]) }),
  };
}

/** The last change of each skill already brought up to date on a computer. */
const refreshed = new WeakMap<ComputerRef, Map<string, number>>();

export function refreshRunSkillCopies(ctx: RunContext, computer: ComputerRef) {
  return refreshSkillCopies(skillCopyHome(ctx, computer));
}

/**
 * Brings the skills already copied to a bot's home up to date before a command runs there, so one
 * that was rolled back or changed since does not run from an old copy. Never fails the command:
 * returns what to tell the bot when a copy may be out of date.
 */
export async function refreshSkillCopies(home: SkillCopyHome): Promise<string | undefined> {
  const done = refreshed.get(home.computer) ?? new Map<string, number>();
  refreshed.set(home.computer, done);
  const outdated: string[] = [];
  try {
    const versions = await skillVersions(home.prisma, home.owner);
    const changed = versions.filter(({ id, updatedAt }) => done.get(id) !== updatedAt.getTime());
    if (!changed.length) return;
    const folders = [...(await copiedFolders(home))];
    for (const { id, name, updatedAt } of changed) {
      const copies = folders.filter((folder) => folder.endsWith(folderTag(id)));
      try {
        const skill = copies.length ? await skillForComputer(home.prisma, home.owner, id) : null;
        let complete = true;
        if (skill)
          for (const folder of copies)
            complete = (await writeCopy(home, folder, skill, true)) && complete;
        if (!complete) outdated.push(name);
        done.set(id, updatedAt.getTime());
      } catch (error) {
        getLogger().error("refresh skill copy", error);
        outdated.push(name);
      }
    }
  } catch (error) {
    getLogger().error("check skill copies", error);
    return skillCopiesOutdatedNotice([]);
  }
  return outdated.length ? skillCopiesOutdatedNotice(outdated) : undefined;
}
