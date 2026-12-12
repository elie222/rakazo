export const SAVE_TO_INVALID = "saveTo must be a file path, or { path, overwrite }.";

export const SAVE_TO_UNAVAILABLE =
  "This result cannot be saved to a file here: saving needs a run on a bot's computer.";

export const SAVE_TO_NOTHING = "This result has no text or JSON to save.";

export function saveToTooLarge(bytes: number, maxBytes: number): string {
  const mb = (value: number) => (value / 1024 / 1024).toFixed(1);
  return `The result is ${mb(bytes)} MB, over the ${mb(maxBytes)} MB a saved file can hold. Ask for fewer items per call and save each page to its own file.`;
}

export const SAVE_TO_SECRET_PATH = "That path contains a secret. Choose another file name.";

export const SAVE_TO_TURNED_OFF =
  "Saving results to files was turned off for this server. Call the tool again without saveTo.";

/** A call that succeeded but whose result could not be saved: the result comes back as usual. */
export function notSaved<Result extends object>(reason: string, result: Result) {
  return { ...result, notSaved: `The call succeeded, but its result was not saved: ${reason}` };
}

export function saveBlocked(toolName: string, ruleSuffix: string): string {
  return `Saving results to files is blocked in this space${ruleSuffix}. Call ${toolName} again without saveTo to get the result directly.`;
}
