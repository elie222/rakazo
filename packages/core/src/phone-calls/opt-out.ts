/**
 * Whole sentences in which the person on an outbound call plainly asks not to be called again.
 * A deterministic safety net beside the call agent's `record_do_not_call` tool: it matches only
 * a sentence that is nothing but the request, so a mention ("I'm not on a do-not-call list") or a
 * limit ("don't call me again until tomorrow") is left to the agent.
 */
const NUMBER = "(?:me|us|here|this (?:phone )?number|my (?:phone )?number)";
const OPT_OUT_SENTENCES: readonly RegExp[] = [
  new RegExp(`^(?:stop|quit|cease) calling(?: ${NUMBER})?$`),
  /^no more (?:phone )?calls$/,
  new RegExp(`^never call(?: ${NUMBER})?$`),
  new RegExp(`^(?:don't|do not)(?: ever)? call ${NUMBER}(?: back)?$`),
  new RegExp(
    `^(?:put|add|place) ${NUMBER} (?:on|to) (?:your |the )?(?:do not call|dnc) (?:list|registry)$`,
  ),
  new RegExp(
    `^(?:take|remove|delete) ${NUMBER} (?:off|from) (?:your |the )?(?:call(?:ing)? )?(?:list|system|database|records)$`,
  ),
  /^(?:opt (?:me|us) out|unsubscribe (?:me|us))(?: (?:of|from) (?:these |your |the )?(?:phone )?calls)?$/,
];
/** Words around a request that do not change it: "please", "seriously", "thank you", "again". */
const LEADING = /^(?:(?:please|just|look|listen|hey|okay|ok|seriously|no,|yes,|sir|ma'am)[\s,]+)+/;
const TRAILING =
  /(?:[\s,]+(?:please|thank you|thanks|right now|anymore|any more|ever again|again|ok|okay|goodbye|bye))+$/;

type CallOptOutMatch = { matched: true; phrase: string } | { matched: false };

/** Detects an explicit callee opt-out request in a spoken transcript line. */
export function detectCallOptOut(text: string): CallOptOutMatch {
  const normalized = text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[‐-―-]/g, " ")
    .replace(/\s+/g, " ");
  for (const sentence of normalized.split(/[.!?;]+/)) {
    const core = sentence.trim().replace(LEADING, "").replace(TRAILING, "").trim();
    if (core && OPT_OUT_SENTENCES.some((pattern) => pattern.test(core))) {
      return { matched: true, phrase: sentence.trim() };
    }
  }
  return { matched: false };
}
