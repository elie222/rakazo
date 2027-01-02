import remarkGfm from "remark-gfm";
import type { Data, Processor } from "unified";
import { LINK_END_PUNCTUATION } from "../primitives/link-end.js";

type Extension = NonNullable<Data["micromarkExtensions"]>[number];
type Construct = Extract<NonNullable<Extension["text"]>[number], { tokenize: unknown }>;
type Tokenizer = Construct["tokenize"];
type Effects = Parameters<Tokenizer>[0];
type State = ReturnType<Tokenizer>;

const LINK_END = new RegExp(`[${LINK_END_PUNCTUATION}]`);
const BARE_LINKS = new Set(["protocolAutolink", "wwwAutolink"]);

function endsLink(code: Parameters<State>[0]): boolean {
  return code !== null && code > 0 && LINK_END.test(String.fromCharCode(code));
}

/**
 * Runs a bare link's tokenizer as if the text stopped at the first mark that ends a link. The rules
 * it tries along the way see the same stop, while micromark is always handed the real character.
 */
function endAtPunctuation(tokenize: Tokenizer): Tokenizer {
  return function (effects, ok, nok) {
    let current: Parameters<State>[0] = null;
    let finished = false;
    const real =
      (next: State): State =>
      () =>
        next(current);
    const finish =
      (next: State): State =>
      () => {
        finished = true;
        return next(current);
      };
    const within =
      (run: Effects["attempt"]): Effects["attempt"] =>
      (rule, matched, missed) => {
        const inner = rule as Construct;
        return run(
          {
            ...inner,
            tokenize(_, innerOk, innerNok) {
              return inner.tokenize.call(this, stopped, real(innerOk), real(innerNok));
            },
          },
          matched,
          missed,
        );
      };
    const stopped: Effects = {
      ...effects,
      attempt: within(effects.attempt),
      check: within(effects.check),
    };
    const step =
      (state: State): State =>
      (code) => {
        current = code;
        const next = state(endsLink(code) ? null : code);
        return finished || !next ? next : step(next);
      };
    // GFM starts a `www` link only after a space or a few ASCII marks: these marks count as a start.
    const context = endsLink(this.previous)
      ? Object.create(this, { previous: { value: null } })
      : this;
    return step(tokenize.call(context, stopped, finish(ok), finish(nok)));
  };
}

/** GFM, except that a bare link ends at CJK punctuation instead of running to the next space. */
export function chatGfm(this: Processor): void {
  remarkGfm.call(this);
  const text = this.data().micromarkExtensions?.at(-1)?.text ?? {};
  for (const [code, constructs] of Object.entries(text)) {
    text[Number(code)] = [constructs ?? []]
      .flat()
      .map((construct) =>
        construct.name && BARE_LINKS.has(construct.name)
          ? { ...construct, tokenize: endAtPunctuation(construct.tokenize) }
          : construct,
      );
  }
}
