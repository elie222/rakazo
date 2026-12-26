import { createHash } from "node:crypto";
import path from "node:path";
import type { ComputerRef } from "@rakazo/adapter-kit";
import { mapConcurrent } from "@rakazo/core";
import * as z from "zod";
import { nativeShellCommandArgv } from "../../computers/host/native-shell.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import type { SkillOnComputer } from "../../tools/skill-tools.js";
import { skillForComputer, skillVersions } from "../../tools/skill-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

/** Relative to the bot's shell starting folder, which is the bot's own on every kind of computer. */
const SKILLS_FOLDER = ".skills";
/** Records which version of the skill the folder holds and the files that version put there. */
const STAMP_FILE = ".rakazo-skill";
const StampSchema = z.object({ version: z.string().optional(), files: z.array(z.string()) });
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

type Stamp = z.infer<typeof StampSchema>;

async function readStamp(ctx: RunContext, computer: ComputerRef, folder: string): Promise<Stamp> {
  try {
    const bytes = await ctx.deps.sandbox.readFile(
      computer,
      inWorkspace(ctx, folder, STAMP_FILE),
      ctx.context,
      { maxBytes: MAX_STAMP_BYTES },
    );
    return StampSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    // This computer has no copy yet, or one from a release that did not list its files.
    return { files: [] };
  }
}

function inWorkspace(ctx: RunContext, folder: string, file = "") {
  return resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, path.posix.join(folder, file));
}

/** Makes a folder hold the skill's files, removing those an earlier copy put there and no others. */
async function writeCopy(
  ctx: RunContext,
  computer: ComputerRef,
  folder: string,
  skill: SkillOnComputer,
) {
  const files: Record<string, string> = { ...skill.files, "SKILL.md": skill.content };
  const version = skillFingerprint(skill);
  const installed = await readStamp(ctx, computer, folder);
  if (installed.version === version) return;
  const { sandbox } = ctx.deps;
  const write = (file: string, text: string) =>
    sandbox.writeFile(
      computer,
      {
        path: inWorkspace(ctx, folder, file),
        content: new TextEncoder().encode(text),
        executable: text.startsWith("#!"),
      },
      ctx.context,
    );
  const stamp = (value: Stamp) => write(STAMP_FILE, JSON.stringify(value));
  const names = Object.keys(files);
  ctx.computer.checkpoint.markDirty();
  // Without a version, a copy cut short is redone, and still knows every file it may hold.
  await stamp({ files: [...new Set([...installed.files, ...names])] });
  const withdrawn = installed.files.filter((file) => !Object.hasOwn(files, file));
  if (withdrawn.length)
    await removeFiles(
      ctx,
      computer,
      withdrawn.map((file) => inWorkspace(ctx, folder, file)),
    );
  await mapConcurrent(names, WRITES_AT_ONCE, (file) => write(file, files[file]!));
  await stamp({ version, files: names });
}

async function removeFiles(ctx: RunContext, computer: ComputerRef, files: string[]) {
  const native = sandboxKindCapabilities(computer.kind).nativeShell
    ? await ctx.deps.sandbox.environment?.(computer, ctx.context)
    : undefined;
  const quoted = files.map((file) => `'${file.replaceAll("'", "''")}'`).join(",");
  const argv =
    native?.platform === "win32"
      ? nativeShellCommandArgv(
          `foreach ($f in ${quoted}) { if (Test-Path -LiteralPath $f) { Remove-Item -Force -LiteralPath $f -ErrorAction Stop } }`,
          native,
        )
      : ["rm", "-f", "--", ...files];
  let stderr = "";
  for await (const event of ctx.deps.sandbox.execute(computer, { argv, cwd: "." }, ctx.context)) {
    if (event.type === "stderr") stderr += event.data;
    if (event.type === "exit" && event.code !== 0)
      throw new Error(stderr.trim() || "could not remove a skill's withdrawn files");
  }
}

/** The skill folders this run knows to be on its computer, and the versions already checked. */
type SkillCopies = { folders: Set<string>; checked: Map<string, number> };
const copiesByComputer = new WeakMap<ComputerRef, Promise<SkillCopies>>();

function skillCopies(ctx: RunContext, computer: ComputerRef): Promise<SkillCopies> {
  let copies = copiesByComputer.get(computer);
  if (!copies) {
    copies = ctx.deps.sandbox
      .listFiles(computer, inWorkspace(ctx, SKILLS_FOLDER), ctx.context)
      .then(
        (entries) => ({
          folders: new Set(
            entries
              .filter((entry) => entry.kind === "dir")
              .map((entry) => path.posix.join(SKILLS_FOLDER, path.posix.basename(entry.path))),
          ),
          checked: new Map(),
        }),
        // No skill was copied here yet.
        () => ({ folders: new Set<string>(), checked: new Map() }),
      );
    copiesByComputer.set(computer, copies);
  }
  return copies;
}

/**
 * Copies a skill's SKILL.md and files to the bot's computer, so its scripts can run there. Any
 * computer may be new, replaced or another bot's, so each read checks the folder and rewrites it
 * when it is missing or holds another version.
 */
export async function installSkillOnComputer(
  ctx: RunContext,
  call: ToolCall,
  skill: SkillOnComputer,
): Promise<string> {
  const folder = skillFolder(skill);
  const computer = await ctx.computer.get("tool", call.name);
  await writeCopy(ctx, computer, folder, skill);
  (await skillCopies(ctx, computer)).folders.add(folder);
  // Spelled from the shell's starting folder, where the bot's commands begin.
  return `./${folder}`;
}

/**
 * Brings the skills already copied to this computer up to date before a command runs, so one that
 * was rolled back or changed since cannot run from an old copy.
 */
export async function refreshSkillCopies(ctx: RunContext, computer: ComputerRef): Promise<void> {
  const versions = await skillVersions(ctx.deps.prisma, ctx.run);
  if (!versions.length) return;
  const { folders, checked } = await skillCopies(ctx, computer);
  for (const { id, updatedAt } of versions) {
    const copies = [...folders].filter((folder) => folder.endsWith(folderTag(id)));
    if (!copies.length || checked.get(id) === updatedAt.getTime()) continue;
    const skill = await skillForComputer(ctx.deps.prisma, ctx.run, id);
    if (!skill) continue;
    for (const folder of copies) await writeCopy(ctx, computer, folder, skill);
    checked.set(id, updatedAt.getTime());
  }
}
