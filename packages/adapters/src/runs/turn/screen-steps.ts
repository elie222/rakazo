import type {
  BrowserActRequest,
  BrowserActResult,
  BrowserDownload,
  ComputerAction,
  ComputerActionResult,
} from "@rakazo/adapter-kit";

/**
 * Side panel lab: a multi-action screen or browser call on a shared screen runs one action at a
 * time and stops before the next action that could click or type once the person uses the screen
 * again. Without a shared screen the whole batch goes to the computer in one call, as before.
 */
export const PERSON_STARTED_USING = (left: number) =>
  `A person started using the screen, so the remaining ${left} action${left === 1 ? " was" : "s were"} not performed. Take a fresh screenshot before continuing.`;

/**
 * The batch split where the person may step in: one action each, except that a pointer press
 * stays with the actions up to its release, so the bot never leaves a mouse button held down.
 */
export function computerActionChunks(actions: ComputerAction[]): ComputerAction[][] {
  const chunks: ComputerAction[][] = [];
  let pressed = false;
  for (const action of actions) {
    if (pressed) chunks[chunks.length - 1]!.push(action);
    else chunks.push([action]);
    if (action.kind === "pointer" && action.type === "down") pressed = true;
    if (action.kind === "pointer" && action.type === "up") pressed = false;
  }
  return chunks;
}

/** A wait moves nothing on the screen, so it needs no check before it. */
function changesScreen(chunk: ComputerAction[]): boolean {
  return chunk.some((action) => action.kind !== "wait");
}

export async function runComputerActionsStepwise(input: {
  actions: ComputerAction[];
  /** Runs one chunk; last is true for the final chunk, which observes and settles. */
  run: (chunk: ComputerAction[], last: boolean) => Promise<ComputerActionResult>;
  /** Whether the person used the screen since the batch started. */
  personArrived: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<ComputerActionResult & { stopped?: string }> {
  const chunks = computerActionChunks(input.actions);
  let completed = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    input.signal?.throwIfAborted();
    // The first chunk was checked when the call started.
    if (i > 0 && changesScreen(chunk) && (await input.personArrived())) {
      return { completed, stopped: PERSON_STARTED_USING(input.actions.length - completed) };
    }
    const last = i === chunks.length - 1;
    const result = await input.run(chunk, last);
    completed += result.completed;
    if (last || result.completed < chunk.length) return { ...result, completed };
  }
  return { completed };
}

/** How the page browser's result notes an alert it closed (its own words, copied here). */
const PAGE_ALERT_CLOSED = "The page showed an alert";

/**
 * Runs a browser_act batch one action at a time. The merged result counts actions across the
 * whole batch, so callers that index fills, codes and purchases by step see the same numbers as a
 * single call. A stop before an action is settled: that action and the rest never ran.
 */
export async function actBrowserStepwise(input: {
  request: BrowserActRequest;
  act: (request: BrowserActRequest) => Promise<BrowserActResult>;
  personArrived: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<BrowserActResult> {
  const { actions } = input.request;
  let completed = 0;
  let last: BrowserActResult | undefined;
  const downloads: BrowserDownload[] = [];
  const notes: string[] = [];
  const merged = (result: BrowserActResult): BrowserActResult => ({
    ...result,
    completed,
    ...(downloads.length ? { downloads: [...downloads] } : {}),
    ...(notes.length ? { note: notes.join("\n") } : {}),
  });
  for (let i = 0; i < actions.length; i++) {
    input.signal?.throwIfAborted();
    if (i > 0 && (await input.personArrived())) {
      // A note of its own keeps the stop from reading as a page refusing the next step.
      notes.push("Stopped because a person is using the screen.");
      return {
        ...merged(last ?? { ok: false, completed: 0, url: "", title: "" }),
        ok: false,
        uncertain: false,
        error: PERSON_STARTED_USING(actions.length - completed),
      };
    }
    const result = await input.act({ ...input.request, actions: [actions[i]!] });
    completed += result.completed;
    if (result.downloads?.length) downloads.push(...result.downloads);
    if (result.note) notes.push(result.note);
    last = result;
    if (!result.ok || result.completed < 1 || result.dialog) return merged(result);
    // The page browser closes an alert by itself and, in one call, stops the rest of the batch.
    // Split into single steps it cannot know more steps follow, so stop here the same way.
    if (i < actions.length - 1 && result.note?.includes(PAGE_ALERT_CLOSED)) {
      return {
        ...merged(result),
        ok: false,
        uncertain: result.uncertain ?? false,
        error: `${result.note} The remaining steps did not run.`,
      };
    }
  }
  return merged(last!);
}
