import type { CompileContext, Extension as MarkdownExtension } from "mdast-util-from-markdown";
import type { Code, Construct, Extension, State, Token, Tokenizer } from "micromark-util-types";
import remarkMath from "remark-math";
import type { PluggableList, Plugin } from "unified";
import type { HastNode } from "./table-utils";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    chatInlineMath: "chatInlineMath";
    chatDisplayMath: "chatDisplayMath";
    chatBracketMathFlow: "chatBracketMathFlow";
    chatMathLineEnding: "chatMathLineEnding";
    chatMathData: "chatMathData";
  }
}

const dollar = 36;
const backslash = 92;
const openParen = 40;
const closeParen = 41;
const openBracket = 91;
const closeBracket = 93;
const closeBrace = 125;

function space(code: Code) {
  return code === null || code < 0 || code === 32;
}

function inlineSpace(code: Code) {
  return code === 32 || code === -2 || code === -1;
}

function lineBoundary(code: Code) {
  // Micromark uses -5 through -3 for line endings, and -2 and -1 for tabs and padding.
  return code === null || code < -2;
}

function digit(code: Code) {
  return code !== null && code >= 48 && code <= 57;
}

function asciiLetter(code: Code) {
  return code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122));
}

function wordCharacter(code: Code) {
  return digit(code) || asciiLetter(code) || code === 95;
}

const MATH_SIGNAL_CHARS = "^_=<>+*±×÷";
const TRAILING_PUNCT_CHARS = ".,;:!?)。，；：！？）";

function isMathSignalChar(code: Code) {
  if (code === null) return false;
  return (
    (code >= 0x0391 && code <= 0x03c9) ||
    (code >= 0x2200 && code <= 0x22ff) ||
    MATH_SIGNAL_CHARS.includes(String.fromCharCode(code))
  );
}

function isTrailingPunctuation(code: Code) {
  return code !== null && TRAILING_PUNCT_CHARS.includes(String.fromCharCode(code));
}

const nonLazyContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return (code) => {
      if (code === null) return ok(code);
      effects.enter("chatMathLineEnding");
      effects.consume(code);
      effects.exit("chatMathLineEnding");
      return (next) => (this.parser.lazy[this.now().line] ? nok(next) : ok(next));
    };
  },
};

const tokenizeBracketMathFlow: Tokenizer = function (effects, ok, nok) {
  const self = this;
  let hasContent = false;

  const inlineClose: Construct = {
    partial: true,
    tokenize(closeEffects, closeOk, closeNok) {
      let punct = false;
      return (code) => {
        if (code !== closeBracket || !hasContent) return closeNok(code);
        closeEffects.consume(code);
        return afterClose;
      };
      function afterClose(code: Code): State | undefined {
        if (lineBoundary(code)) return closeOk(code);
        if (inlineSpace(code)) {
          closeEffects.consume(code);
          return afterClose;
        }
        if (!punct && isTrailingPunctuation(code)) {
          punct = true;
          closeEffects.consume(code);
          return afterClose;
        }
        return closeNok(code);
      }
    },
  };

  return (code) => {
    effects.enter("chatBracketMathFlow");
    effects.enter("chatMathData");
    effects.consume(code);
    return (next) => {
      if (next !== openBracket) return nok(next);
      effects.consume(next);
      return openLineSpace;
    };
  };

  function openLineSpace(code: Code): State | undefined {
    if (inlineSpace(code)) {
      effects.consume(code);
      return openLineSpace;
    }
    if (!lineBoundary(code)) return nok(code);
    effects.exit("chatMathData");
    if (self.interrupt || code === null) return after(code);
    return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
  }

  function beforeLine(code: Code): State | undefined {
    if (code === null) return after(code);
    if (lineBoundary(code)) return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
    effects.enter("chatMathData");
    return contentChunk(code);
  }

  function contentChunk(code: Code): State | undefined {
    if (code === null || lineBoundary(code)) {
      effects.exit("chatMathData");
      if (code === null) return after(code);
      return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
    }
    effects.consume(code);
    if (code === backslash) return contentEscaped;
    if (!space(code)) hasContent = true;
    return contentChunk;
  }

  function contentEscaped(code: Code): State | undefined {
    if (code === closeBracket && hasContent) {
      return effects.attempt(
        inlineClose,
        (next) => {
          effects.exit("chatMathData");
          return after(next);
        },
        (next) => {
          effects.consume(next);
          return contentChunk;
        },
      )(code);
    }
    if (code === null || lineBoundary(code)) return contentChunk(code);
    hasContent = true;
    effects.consume(code);
    return contentChunk;
  }

  function after(code: Code): State | undefined {
    effects.exit("chatBracketMathFlow");
    return ok(code);
  }
};

const tokenizer: Extension = {
  disable: { null: ["mathText"] },
  flow: {
    [backslash]: {
      name: "chatBracketMathFlow",
      concrete: true,
      tokenize: tokenizeBracketMathFlow,
    },
  },
  text: {
    [dollar]: {
      tokenize(effects, ok, nok) {
        let opener: Token;
        let previous: Code;
        return (code) => {
          if (this.previous === dollar || digit(this.previous)) return nok(code);
          opener = effects.enter("chatInlineMath");
          effects.consume(code);
          return opening;
        };

        function opening(code: Code): State | undefined {
          if (code === dollar) {
            opener.type = "chatDisplayMath";
            effects.consume(code);
            return first;
          }
          return first(code);
        }

        // Tight delimiters leave spaced and parenthesized price tiers as prose.
        function first(code: Code): State | undefined {
          if (space(code) || code === dollar) return nok(code);
          if (
            opener.type === "chatDisplayMath" &&
            (code === closeParen || code === closeBracket || code === closeBrace)
          )
            return nok(code);
          return body(code);
        }

        function body(code: Code): State | undefined {
          if (code === null || code < 0) return nok(code);
          if (code === dollar) {
            if (space(previous)) return nok(code);
            effects.consume(code);
            return opener.type === "chatDisplayMath" ? closeDisplay : after;
          }
          previous = code;
          effects.consume(code);
          return code === backslash ? escaped : body;
        }

        function escaped(code: Code): State | undefined {
          if (code !== dollar && code !== backslash) return body(code);
          previous = code;
          effects.consume(code);
          return body;
        }

        function closeDisplay(code: Code) {
          if (code !== dollar) return nok(code);
          effects.consume(code);
          return after;
        }

        function after(code: Code) {
          if (code === dollar || wordCharacter(code)) return nok(code);
          effects.exit(opener.type);
          return ok(code);
        }
      },
    },
    [backslash]: {
      tokenize(effects, ok, nok) {
        let open: number;
        let close: number;
        let token: "chatInlineMath" | "chatDisplayMath";
        let hasContent = false;
        let hasMathSignal = false;
        let sawTrailingSpace = false;
        const atLineStart =
          lineBoundary(this.previous) || this.events.at(-1)?.[1].type === "linePrefix";
        return (code) => {
          // Include the backslash in the token so the raw text can be recovered.
          const opener = effects.enter("chatInlineMath");
          effects.consume(code);
          return (code) => {
            if (code !== openParen && code !== openBracket) return nok(code);
            open = code;
            close = code === openParen ? closeParen : closeBracket;
            token = code === openParen ? "chatInlineMath" : "chatDisplayMath";
            opener.type = token;
            effects.consume(code);
            return body;
          };
        };

        function body(code: Code) {
          if (code === null) return nok(code);
          if (lineBoundary(code)) {
            effects.enter("chatMathLineEnding");
            effects.consume(code);
            effects.exit("chatMathLineEnding");
            return body;
          }
          effects.enter("chatMathData");
          return data(code);
        }

        function data(code: Code): State | undefined {
          if (lineBoundary(code)) {
            effects.exit("chatMathData");
            return body(code);
          }
          effects.consume(code);
          if (code === backslash) return escaped;
          if (!space(code)) {
            hasContent = true;
            if (isMathSignalChar(code)) hasMathSignal = true;
          }
          return data;
        }

        function escaped(code: Code): State | undefined {
          if (code === close) {
            if (open === openBracket && !hasContent) return nok(code);
            effects.consume(code);
            if (open === openBracket) return afterDisplay;
            effects.exit("chatMathData");
            effects.exit(token);
            return ok;
          }
          hasContent = true;
          if (asciiLetter(code)) hasMathSignal = true;
          // A new opener of the same kind supersedes an unmatched one.
          if (code === open) return nok(code);
          if (code !== backslash) return data(code);
          effects.consume(code);
          return data;
        }

        function afterDisplay(code: Code): State | undefined {
          if (code === closeBracket) return nok(code);
          if (!atLineStart) {
            if (!hasMathSignal || wordCharacter(code)) return nok(code);
            effects.exit("chatMathData");
            effects.exit(token);
            return ok(code);
          }
          if (lineBoundary(code)) {
            effects.exit("chatMathData");
            effects.exit(token);
            return ok(code);
          }
          if (!sawTrailingSpace && isTrailingPunctuation(code)) {
            effects.exit("chatMathData");
            effects.exit(token);
            return ok(code);
          }
          if (inlineSpace(code)) {
            sawTrailingSpace = true;
            effects.consume(code);
            return afterDisplay;
          }
          if (hasMathSignal && !wordCharacter(code)) {
            effects.exit("chatMathData");
            effects.exit(token);
            return ok(code);
          }
          return nok(code);
        }
      },
    },
  },
};

const CLOSED_BRACKET_FLOW = /^\\\[[ \t]*\n([\s\S]*?)\\\]([.,;:!?)。，；：！？）]?)[ \t]*$/;
const flowChunks = new WeakMap<CompileContext, string[]>();

const fromMarkdown: MarkdownExtension = {
  enter: {
    chatBracketMathFlow(token) {
      this.enter({ type: "paragraph", children: [] }, token);
      flowChunks.set(this, []);
    },
  },
  exit: {
    chatInlineMath: writeMath,
    chatDisplayMath: writeMath,
    chatMathData(token) {
      flowChunks.get(this)?.push(this.sliceSerialize(token));
    },
    chatMathLineEnding() {
      flowChunks.get(this)?.push("\n");
    },
    chatBracketMathFlow(token) {
      const chunks = flowChunks.get(this);
      flowChunks.delete(this);
      const node = this.stack.at(-1);
      this.exit(token);
      if (node?.type !== "paragraph") return;

      const raw = chunks ? chunks.join("") : this.sliceSerialize(token).replace(/\r\n?/g, "\n");
      const closeMatch = CLOSED_BRACKET_FLOW.exec(raw);
      const body = closeMatch?.[1] ?? "";
      if (!closeMatch || !body.trim()) {
        node.children = [{ type: "text", value: raw }];
        return;
      }

      const trailing = closeMatch[2] ?? "";
      const trimmed = raw.trimEnd();
      const source = trailing ? trimmed.slice(0, -trailing.length).trimEnd() : trimmed;
      const mathPosition = node.position
        ? {
            start: node.position.start,
            end:
              node.position.end.offset !== undefined && trailing
                ? { ...node.position.end, offset: node.position.end.offset - trailing.length }
                : node.position.end,
          }
        : undefined;

      node.children = [
        {
          type: "inlineCode",
          value: body,
          position: mathPosition,
          data: {
            hName: "span",
            hProperties: {
              "data-math": "block",
              "data-math-source": source,
            },
          },
        },
        ...(trailing ? [{ type: "text" as const, value: trailing }] : []),
      ];
    },
  },
};

function writeMath(this: CompileContext, token: Token) {
  const source = this.sliceSerialize(token).trimEnd();
  const delimiterLength = source.startsWith("$") && token.type === "chatInlineMath" ? 1 : 2;
  const value = source.slice(delimiterLength, -delimiterLength);
  this.enter(
    {
      type: "inlineCode",
      value,
      data: {
        hName: "span",
        hProperties: {
          "data-math": token.type === "chatDisplayMath" ? "block" : "inline",
          "data-math-source": source,
        },
      },
    },
    token,
  );
  this.exit(token);
}

const remarkChatMath: Plugin = function () {
  const data = this.data();
  data.micromarkExtensions ??= [];
  data.fromMarkdownExtensions ??= [];
  data.micromarkExtensions.push(tokenizer);
  data.fromMarkdownExtensions.push(fromMarkdown);
};

export const chatMathSyntax: PluggableList = [remarkMath, remarkChatMath];

// remark-math handles double-dollar fences, including ones in lists and quotes.
// A fence ending at EOF can be incomplete, which should stay visible as source.
export function rehypeDisplayMath() {
  return (tree: HastNode, file: { value: unknown }) => {
    const source = String(file.value);
    function walk(node: HastNode) {
      const code = node.tagName === "pre" ? node.children?.[0] : node;
      const classes = code?.properties?.className;
      if (Array.isArray(classes) && classes.includes("math-display")) {
        const start = node.position?.start?.offset;
        const end = node.position?.end?.offset;
        let raw = start === undefined || end === undefined ? "" : source.slice(start, end);
        if (node.tagName === "pre") {
          const openingLine = raw.match(/^[^\r\n]*/)?.[0] ?? "";
          const opening = openingLine.match(/^\$+/)?.[0].length ?? 0;
          const closing = raw.match(/[\r\n][\t >]*(\$+)[\t ]*$/)?.[1] ?? "";
          const complete = opening > 0 && closing.length >= opening;
          const body = code?.children?.[0]?.value?.replace(/\n$/, "");
          raw = [openingLine, body, complete ? closing : undefined].filter(Boolean).join("\n");
          if (!complete) {
            Object.assign(node, { type: "text", value: raw });
            return;
          }
        }
        node.tagName = "span";
        node.properties = { "data-math": "block", "data-math-source": raw };
        node.children = code?.children;
        return;
      }
      node.children?.forEach(walk);
    }
    walk(tree);
  };
}
