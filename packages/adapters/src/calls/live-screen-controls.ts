import { looksLikeCredential } from "@rakazo/core/credentials";
import { z } from "zod";
import { HOST_SCREEN_MAX_TREE_CHARS, liveFill } from "../computers/screens/host-screen.js";
import { SCREEN_REPLIES } from "./live-voice.prompt.js";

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

// Element numbers belong to a single snapshot. Keep only the approved names
// and roles between clicks, and resolve them again on every fresh view.
function inspectionTargets(tree: string, elements: number[]) {
  const rows = controlRows(tree);
  const targets: { label: string; role: string }[] = [];
  for (const element of elements) {
    const matches = rows.filter((row) => row.element === element);
    const item = matches[0];
    if (
      matches.length !== 1 ||
      !item?.label?.trim() ||
      !["button", "tab", "row", "listitem"].includes(item.role.toLowerCase()) ||
      /["→\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(item.label)
    )
      return;
    const target = { label: item.label, role: item.role };
    if (resolveInspection(rows, target) !== element) return;
    targets.push(target);
  }
  const control = targets.map((t) => JSON.stringify(t.label)).join(" → ");
  if (control.length <= 160) return { targets, control };
}

function resolveInspection(
  rows: ReturnType<typeof controlRows>,
  target: { label: string; role: string },
) {
  const matches = rows.filter((row) => spokenLabel(row.label ?? "") === spokenLabel(target.label));
  const item = matches[0];
  if (
    matches.length === 1 &&
    item?.label === target.label &&
    item.role === target.role &&
    rows.filter((row) => row.element === item.element).length === 1
  )
    return item.element;
}

// Snapshot-local numbers can change without changing the page. Everything
// else, including surrounding text, is part of the approved context.
function inspectionContext(tree: string) {
  return tree.replace(/^( *- )\[\d+\] /gm, "$1[] ");
}

const inspection = z.strictObject({
  kind: z.literal("inspect"),
  elements: z
    .array(z.number().int().min(0).max(100_000))
    .min(2)
    .max(8)
    .refine((ids) => new Set(ids).size === ids.length),
});

export async function inspectControls(
  raw: Record<string, unknown>,
  signal: AbortSignal,
  current: () =>
    | { tree: string; treeComplete?: boolean; guideWindow?: string; snapshot?: string }
    | undefined,
  confirm: (control: string) => Promise<boolean>,
  click: (
    element: number,
  ) => Promise<
    { completed: number; error?: string; view?: { tree: string; revision: number } } | undefined
  >,
) {
  const initial = current();
  const plan = inspection.safeParse(raw);
  if (!initial?.treeComplete || !initial.guideWindow || !plan.success)
    return SCREEN_REPLIES.ambiguous;
  const batch = inspectionTargets(initial.tree, plan.data.elements);
  if (!batch) return SCREEN_REPLIES.ambiguous;
  if (!(await confirm(batch.control))) return signal.aborted ? undefined : SCREEN_REPLIES.declined;
  const context = inspectionContext(initial.tree);
  let grouped = true;
  let completed = 0;
  let error: string | undefined;
  const observations = [];
  let size = 0;
  for (const target of batch.targets) {
    signal.throwIfAborted();
    const view = current();
    if (!view?.snapshot || !view.treeComplete || view.guideWindow !== initial.guideWindow) break;
    const id = resolveInspection(controlRows(view.tree), target);
    if (id === undefined) break;
    if (grouped && inspectionContext(view.tree) !== context) grouped = false;
    if (!grouped && !(await confirm(target.label))) {
      signal.throwIfAborted();
      error = SCREEN_REPLIES.declined;
      break;
    }
    signal.throwIfAborted();
    const result = await click(id);
    signal.throwIfAborted();
    // The driver can acknowledge the click even if its follow-up read times out.
    if (result?.completed === 1) completed++;
    if (result?.completed !== 1 || result.error || !result.view) {
      error = SCREEN_REPLIES.unavailable;
      break;
    }
    observations.push({ label: target.label, ...result.view });
    size += result.view.tree.length;
    if (size >= HOST_SCREEN_MAX_TREE_CHARS) break;
  }
  return JSON.stringify({
    completed,
    error,
    observations,
    stopped: observations.length !== batch.targets.length,
  });
}
