export const SAVE_TO_INVALID = "saveTo must be a file path, or { path, overwrite }.";

export const SAVE_TO_UNAVAILABLE =
  "This result cannot be saved to a file here: saving needs a run on a bot's computer.";

export const SAVE_TO_NOTHING = "This result has no text or JSON to save.";

export function saveToTooLarge(bytes: number, maxBytes: number): string {
  const mb = (value: number) => (value / 1024 / 1024).toFixed(1);
  return `The result is ${mb(bytes)} MB, over the ${mb(maxBytes)} MB a saved file can hold. Ask for fewer items per call and save each page to its own file.`;
}
