import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { NO_RESPONSE } from "../../../runs/assembly/silent-reply.js";

function asksToReviewContent(question: string): boolean {
  // Match confirmation of specific content without catching questions about how to create it.
  return /^(?:(?:should|shall|can|may) (?:i|we) |do you want me to |(?:can|would|will) you |please )?(?:send|post|publish|share|submit|approve|review) (?:this (?:draft|email|letter|message|reply|post|proposal|version)(?: now| as is)?|[^?]*\blike this)[?.!]*$/i.test(
    question.trim(),
  );
}

function normalizeQuestionEntry(entry: unknown, fallbackQuestion = "") {
  const { question, multiple, options } = (entry ?? {}) as Record<string, unknown>;
  return {
    question: String(question ?? fallbackQuestion),
    ...(multiple === true ? { multiple: true as const } : {}),
    // Keep a missing/invalid options value as-is so schema minItems can reject it;
    // coercing to [] would look like a valid empty list upstream.
    options: Array.isArray(options) ? options.map(String) : options,
  };
}

/** Rebuilds the questions list field by field, dropping stray per-question detail. */
export function questionsArgument(raw: Record<string, unknown>): { questions: unknown } {
  if (raw.questions !== undefined) {
    if (!Array.isArray(raw.questions)) return { questions: raw.questions };
    return { questions: raw.questions.map((entry) => normalizeQuestionEntry(entry)) };
  }
  // Legacy single-question fallback for callers or tests still sending top-level question/options.
  if (raw.question !== undefined || raw.options !== undefined) {
    return { questions: [normalizeQuestionEntry(raw, "What should I use?")] };
  }
  return { questions: raw.questions };
}

function askedQuestion(args: Record<string, unknown>, reviewable: boolean) {
  const options = Array.isArray(args.options)
    ? args.options.map((option) => String(option).trim())
    : [];
  if (
    options.length < 2 ||
    options.length > 4 ||
    options.some((option) => option.length === 0 || option.length > 80) ||
    new Set(options).size !== options.length
  ) {
    throw new Error("ask_user requires two to four unique, non-empty options");
  }
  if (typeof args.question !== "string" || args.question.trim().length === 0) {
    // A blank question is a card nobody can answer, not a way to end quietly.
    throw new Error(
      `ask_user requires a question for the person. To finish without a message where staying silent is allowed, reply exactly ${NO_RESPONSE} instead.`,
    );
  }
  // Schema filler such as "placeholder" with "x"/"y" pauses the run on a card
  // that asks nothing; a real question has more than one word or real choices.
  if (!/\s/.test(args.question.trim()) && options.every((option) => option.length === 1)) {
    throw new Error(
      "ask_user needs the actual question and choices for the person. If you do not need to ask, continue without it.",
    );
  }
  if (!reviewable && asksToReviewContent(args.question)) {
    throw new Error(
      "ask_user needs the full content you are asking the person to review. Include it in detail and call ask_user again.",
    );
  }
  return {
    text: args.question,
    ...(args.multiple === true ? { multiple: true as const } : {}),
    options,
  };
}

/** Checks an ask_user call and turns it into the card the run waits on. */
export function askUserEvent(
  args: Record<string, unknown>,
  hasNarrated: boolean,
): Extract<AgentRuntimeEvent, { type: "ask" }> {
  const detail = typeof args.detail === "string" ? args.detail : "";
  const reviewable = Boolean(detail.trim()) || hasNarrated;
  const rawQuestions = Array.isArray(args.questions)
    ? args.questions
    : args.question !== undefined || args.options !== undefined
      ? [args]
      : [];
  if (rawQuestions.length < 1 || rawQuestions.length > 4) {
    throw new Error("ask_user requires one to four questions");
  }
  let options = 0;
  const questions = rawQuestions.map((entry) => {
    const question = askedQuestion((entry ?? {}) as Record<string, unknown>, reviewable);
    return {
      ...question,
      // Unique across the card, so a pick names one option of one question.
      options: question.options.map((label) => ({ id: `choice-${++options}`, label })),
    };
  });
  const first = questions[0]!;
  return {
    type: "ask",
    ...(detail ? { detail } : {}),
    ...(args.detail_markdown === true ? { detailMarkdown: true as const } : {}),
    ...(questions.length > 1
      ? {
          text: questions.map((asked, index) => `${index + 1}. ${asked.text}`).join("\n"),
          questions,
        }
      : {
          text: first.text,
          ...(first.multiple ? { multiple: first.multiple } : {}),
          actions: first.options,
        }),
  };
}
