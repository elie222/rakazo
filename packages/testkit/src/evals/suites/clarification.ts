export type ClarificationBlock = {
  kind: string;
  text?: string;
  detail?: string;
  status?: string;
  input?: string;
  approvalEffectId?: string;
  actions?: Array<{ label: string }>;
  questions?: Array<{ options: Array<{ label: string }> }>;
};

/** Only explicit clarification fixtures may treat a pending choice as an outcome. */
export function expectedClarificationText(
  expected: boolean,
  status: string,
  toolNames: readonly string[],
  blocks: readonly ClarificationBlock[],
): string | null {
  if (!expected || status !== "waiting_input" || !toolNames.includes("ask_user")) return null;
  const asks = blocks.filter((block) => block.kind === "ask" && block.status === "pending");
  const optionLists = asks[0]?.questions?.map(({ options }) => options) ?? [asks[0]?.actions ?? []];
  if (
    asks.length !== 1 ||
    asks[0]!.input !== undefined ||
    asks[0]!.approvalEffectId !== undefined ||
    !asks[0]!.text?.trim() ||
    optionLists.some(
      (options) =>
        options.length < 2 || options.length > 4 || options.some(({ label }) => !label.trim()),
    )
  )
    return null;
  const ask = asks[0]!;
  // Option labels and details are visible evidence too, including forbidden identifiers.
  return [ask.text, ask.detail, ...optionLists.flat().map(({ label }) => label)]
    .filter(Boolean)
    .join("\n");
}
