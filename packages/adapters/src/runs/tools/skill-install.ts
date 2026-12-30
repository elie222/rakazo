import { createHash } from "node:crypto";
import path from "node:path";
import { mapConcurrent } from "@rakazo/core";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import type { SkillOnComputer } from "../../tools/skill-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";

/** Relative to the bot's shell starting folder, which is the bot's own on every kind of computer. */
const SKILLS_FOLDER = ".skills";
/** Records which version of the skill the folder holds, so an unchanged skill is not rewritten. */
const STAMP_FILE = ".rakazo-skill";
const WRITES_AT_ONCE = 8;

/** The name keeps the folder readable; the id keeps skills whose names shorten alike apart. */
export function skillFolder(skill: Pick<SkillOnComputer, "id" | "name">): string {
  const slug = skill.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|-+$/g, "");
  const tag = createHash("sha256").update(skill.id).digest("hex").slice(0, 8);
  return path.posix.join(SKILLS_FOLDER, `${slug || "skill"}-${tag}`);
}

function skillFingerprint(skill: SkillOnComputer): string {
  const hash = createHash("sha256").update(skill.content);
  for (const [file, text] of Object.entries(skill.files).sort(([a], [b]) => a.localeCompare(b)))
    hash.update(`\0${file}\0${text}`);
  return hash.digest("hex");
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
  const target = (file: string) =>
    resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, path.posix.join(folder, file));
  const fingerprint = skillFingerprint(skill);
  const computer = await ctx.computer.get("tool", call.name);
  let installed: string | undefined;
  try {
    const stamp = await ctx.deps.sandbox.readFile(computer, target(STAMP_FILE), ctx.context, {
      maxBytes: 256,
    });
    installed = new TextDecoder().decode(stamp).trim();
  } catch {
    // No stamp: this computer has no copy yet, or an unreadable one, so write it below.
  }
  // Spelled from the shell's starting folder, where the bot's commands begin.
  const shown = `./${folder}`;
  if (installed === fingerprint) return shown;
  ctx.computer.checkpoint.markDirty();
  // A failed update must not leave the previous version marked as complete.
  await ctx.deps.sandbox.writeFile(
    computer,
    { path: target(STAMP_FILE), content: new TextEncoder().encode("pending") },
    ctx.context,
  );
  const files = Object.entries({ ...skill.files, "SKILL.md": skill.content });
  await mapConcurrent(files, WRITES_AT_ONCE, ([file, text]) =>
    ctx.deps.sandbox.writeFile(
      computer,
      {
        path: target(file),
        content: new TextEncoder().encode(text),
        executable: text.startsWith("#!"),
      },
      ctx.context,
    ),
  );
  // Written last, so a copy cut short is redone on the next read.
  await ctx.deps.sandbox.writeFile(
    computer,
    { path: target(STAMP_FILE), content: new TextEncoder().encode(fingerprint) },
    ctx.context,
  );
  return shown;
}
