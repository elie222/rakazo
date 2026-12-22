import { rejectDirectionMarks, rejectOversizedContent } from "./skill-validation.js";

export type SkillManageOperation = { skillId?: string } & (
  | { action: "create"; name: string; content: string; category?: string }
  | {
      action: "patch";
      name: string;
      old_string?: string;
      new_string?: string;
      replace_all?: boolean;
      file_path?: string;
      content?: string;
    }
  | { action: "write_file"; name: string; file_path: string; file_content: string }
  | { action: "remove_file"; name: string; file_path: string }
);

function optionalText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

export function parseSkillOperation(raw: unknown): SkillManageOperation | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Invalid operation." };
  const record = raw as Record<string, unknown>;
  if (record.action != null && typeof record.action !== "string") {
    return { error: "action must be text." };
  }
  if (record.name != null && typeof record.name !== "string") {
    return { error: "name must be text." };
  }
  const action = optionalText(record.action) ?? "";
  const name = (optionalText(record.name) ?? "").trim();
  const skillId = optionalText(record.skillId)?.trim();
  if (!name) return { error: "Every operation needs a skill name." };
  const marks = rejectDirectionMarks(name);
  if (marks) return { error: marks };
  // Only a create takes a category; a patch would otherwise accept one and ignore it.
  if (action !== "create" && record.category != null) {
    return { error: "category applies to create; change it in SKILL.md instead." };
  }
  switch (action) {
    case "create": {
      if (record.content != null && typeof record.content !== "string") {
        return { error: "create content must be text." };
      }
      if (record.category != null && typeof record.category !== "string") {
        return { error: "category must be text." };
      }
      if (record.file_path != null || record.file_content != null) {
        return { error: "create takes the main document; add files with write_file." };
      }
      const content = optionalText(record.content) ?? "";
      if (!content.trim()) return { error: "create needs full SKILL.md content." };
      const oversized = rejectOversizedContent(content);
      if (oversized) return { error: oversized };
      const category = optionalText(record.category)?.trim();
      return {
        action,
        name,
        content,
        ...(category ? { category } : {}),
        ...(skillId ? { skillId } : {}),
      };
    }
    case "patch": {
      for (const key of ["content", "old_string", "new_string"] as const) {
        if (record[key] != null && typeof record[key] !== "string") {
          return { error: `${key} must be text.` };
        }
      }
      const content = optionalText(record.content);
      const oldString = optionalText(record.old_string);
      const newString = optionalText(record.new_string);
      if (content !== undefined && (oldString !== undefined || newString !== undefined)) {
        return { error: "patch takes either content or old_string/new_string, not both." };
      }
      if (content !== undefined && !content.trim()) {
        return { error: "patch content cannot be blank." };
      }
      // Refused before an approval card, which would otherwise show text the save rejects.
      const oversized = content === undefined ? undefined : rejectOversizedContent(content);
      if (oversized) return { error: oversized };
      if (content === undefined && (oldString === undefined || newString === undefined)) {
        return { error: "patch needs content, or old_string and new_string." };
      }
      if (record.file_path !== undefined && record.file_path !== null) {
        if (typeof record.file_path !== "string" || !record.file_path.trim()) {
          return { error: "patch file_path must be a path." };
        }
      }
      const filePath =
        typeof record.file_path === "string" && record.file_path.trim()
          ? record.file_path.trim()
          : undefined;
      if (content !== undefined && filePath && filePath !== "SKILL.md") {
        return {
          error:
            "patch with content rewrites SKILL.md; omit file_path or use old_string and new_string for a file.",
        };
      }
      return {
        action,
        name,
        ...(content !== undefined
          ? { content }
          : { old_string: oldString!, new_string: newString! }),
        ...(record.replace_all === true ? { replace_all: true } : {}),
        ...(filePath ? { file_path: filePath } : {}),
        ...(skillId ? { skillId } : {}),
      };
    }
    case "write_file": {
      // Text only, so the approval card shows the same path the write uses.
      const filePath = typeof record.file_path === "string" ? record.file_path.trim() : "";
      if (!filePath) return { error: "write_file needs file_path." };
      if (typeof record.file_content !== "string") {
        return { error: "write_file needs file_content." };
      }
      return {
        action,
        name,
        file_path: filePath,
        file_content: record.file_content,
        ...(skillId ? { skillId } : {}),
      };
    }
    case "remove_file": {
      const filePath = typeof record.file_path === "string" ? record.file_path.trim() : "";
      if (!filePath) return { error: "remove_file needs file_path." };
      return { action, name, file_path: filePath, ...(skillId ? { skillId } : {}) };
    }
    default:
      return { error: "Unknown skill action." };
  }
}
