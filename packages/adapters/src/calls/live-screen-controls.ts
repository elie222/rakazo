import { looksLikeCredential } from "@rakazo/core/credentials";
import { liveFill } from "../computers/screens/host-screen.js";

export function controlRows(tree: string) {
  return tree.split("\n").flatMap((line) => {
    const row = line.match(/^\s*- \[(\d+)\] (\S+)(.*)$/);
    if (!row) return [];
    const [, number, role, rest] = row;
    // Editable values are user content. Only the description after the value names the field.
    const field = /^(AXComboBox|AXTextField|AXSearchField|AXCheckBox)$/.test(role!);
    const raw = rest?.trimStart();
    const quoted = field ? raw?.replace(/^=\s*"(?:[^"\\]|\\.)*"\s+/, "") : raw;
    let label: string | undefined;
    // macOS exposes some controls by accessibility description instead of title.
    if ((role === "AXButton" || field) && quoted?.startsWith("(")) {
      label = quoted.match(/^\(([^()[\]]+)\)(?=\s*\[|$)/)?.[1];
    } else if (quoted?.startsWith('"')) {
      const literal = quoted.match(/^"(?:[^"\\]|\\.)*"(?=\s|$)/)?.[0];
      if (!literal) return [];
      try {
        label = JSON.parse(literal) as string;
      } catch {
        return [];
      }
    }
    return [{ element: Number(number), role: role!.replace(/^AX/, ""), label }];
  });
}

// Dictation can insert commas between words. Normalize both sides so two
// labels that differ only in punctuation still require the caller to choose.
export function spokenLabel(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/(\p{L}), +(?=\p{L})/gu, "$1 ");
}

export function requestedControl(requestText: string, rows: ReturnType<typeof controlRows>) {
  const spoken = spokenLabel(requestText);
  const matches = rows.filter(({ label, role }) => {
    const name = label && spokenLabel(label);
    if (!name?.trim()) return false;
    return (
      spoken === `click ${name}` ||
      spoken === `click the ${name} ${role.toLowerCase()}` ||
      (role.toLowerCase() === "tab" && spoken === `select the ${name} tab`)
    );
  });
  const control = matches[0];
  return matches.length === 1 &&
    control &&
    /^(button|tab|link|combobox|textfield|searchfield|checkbox)$/i.test(control.role)
    ? control
    : undefined;
}

// Validate an explicit dictation command against one complete view. The
// replacement text must come verbatim from the caller, never a tool argument.
export function requestedFill(text: string, rows: ReturnType<typeof controlRows>) {
  const command = text.trim().replace(/[.!?]+$/, "");
  const normalized = command.toLowerCase();
  if (
    !normalized.startsWith("type ") ||
    !normalized.endsWith(" field") ||
    looksLikeCredential(text)
  )
    return;
  const parts = command.slice(5, -" field".length).split(/ in the /i);
  if (parts.length !== 2) return;
  const name = spokenLabel(parts[1]!);
  const matches = rows.filter((row) => row.label && spokenLabel(row.label) === name);
  const field = matches[0];
  if (matches.length !== 1 || field?.role !== "TextField" || !field.label) return;
  return liveFill.safeParse({ kind: "fill", label: field.label, value: parts[0]!.trim() }).data;
}
