import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { getLogger } from "@rakazo/logging";

/**
 * Characters of operator policy kept in the system prompt. The same cap as a short bot
 * instruction budget: long enough for a deployment policy, small enough to leave the turn
 * its context. Longer text is cut on a character boundary.
 */
export const OPERATOR_INSTRUCTIONS_MAX_CHARS = 8_000;

/** Bytes read from the file, enough to fill the character cap when every character is 4-byte UTF-8. */
export const OPERATOR_INSTRUCTIONS_FILE_BYTES = OPERATOR_INSTRUCTIONS_MAX_CHARS * 4 + 16;

export function capPromptChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const tail = text.charCodeAt(end - 1);
  // A high surrogate without its pair would land in the prompt as a broken character.
  if (tail >= 0xd800 && tail <= 0xdbff) end -= 1;
  return end > 0 ? text.slice(0, end) : "";
}

type OperatorInstructionEnv = {
  RAKAZO_OPERATOR_INSTRUCTIONS?: string;
  RAKAZO_OPERATOR_INSTRUCTIONS_FILE?: string;
};

type LoadedOperatorInstructions = {
  text: string | undefined;
  /** True when the combined text was longer than the prompt cap. */
  truncated: boolean;
  chars: number;
};

function normalize(value: string | undefined): string {
  return (value ?? "").replace(/^\uFEFF/, "").trim();
}

/**
 * The operator's policy for every run. Inline text comes first, then the file, so a short
 * rule stays visible when the file is truncated. A set file that cannot be read fails the
 * load: dropping it would run bots without the policy the operator asked for.
 */
export function loadOperatorInstructions(
  env: OperatorInstructionEnv,
  readFile: (filePath: string) => string,
): LoadedOperatorInstructions {
  const inline = normalize(env.RAKAZO_OPERATOR_INSTRUCTIONS);
  const filePath = normalize(env.RAKAZO_OPERATOR_INSTRUCTIONS_FILE);
  let fromFile = "";
  if (filePath) {
    try {
      fromFile = normalize(readFile(filePath));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `RAKAZO_OPERATOR_INSTRUCTIONS_FILE could not be read (${filePath}): ${reason}`,
      );
    }
  }
  const combined = [inline, fromFile].filter(Boolean).join("\n\n");
  if (!combined) return { text: undefined, truncated: false, chars: 0 };
  const text = capPromptChars(combined, OPERATOR_INSTRUCTIONS_MAX_CHARS);
  return { text, truncated: text.length < combined.length, chars: combined.length };
}

/** Reads only the start of the file, so a huge mount cannot fill memory on every run. */
export function readOperatorInstructionsFile(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, OPERATOR_INSTRUCTIONS_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

let notedTruncation = false;

/** Policy text for this process, or undefined when the operator set none. Read on each run. */
export function operatorInstructionsText(): string | undefined {
  const loaded = loadOperatorInstructions(process.env, readOperatorInstructionsFile);
  if (loaded.truncated && !notedTruncation) {
    notedTruncation = true;
    getLogger().warn("Operator instructions exceed the prompt cap and were truncated", {
      maxChars: OPERATOR_INSTRUCTIONS_MAX_CHARS,
      chars: loaded.chars,
    });
  }
  return loaded.text;
}
