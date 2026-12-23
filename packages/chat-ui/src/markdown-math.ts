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
    chatBracketMathOpen: "chatBracketMathOpen";
    chatBracketMathValue: "chatBracketMathValue";
    chatBracketMathClose: "chatBracketMathClose";
    chatBracketMathTrailing: "chatBracketMathTrailing";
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

function isMathSignalChar(code: Code) {
  if (code === null) return false;
  return (
    code === 94 || // ^
    code === 95 || // _
    code === 61 || // =
    code === 60 || // <
    code === 62 || // >
    code === 43 || // +
    code === 42 || // *
    code === 0x00b1 || // ±
    code === 0x00d7 || // ×
    code === 0x00f7 || // ÷
    (code >= 0x0391 && code <= 0x03c9) || // Greek letters
    (code >= 0x2200 && code <= 0x22ff) // Mathematical Operators
  );
}

function isTrailingPunctuation(code: Code) {
  return (
    code === 46 || // .
    code === 44 || // ,
    code === 59 || // ;
    code === 58 || // :
    code === 33 || // !
    code === 63 || // ?
    code === 41 || // )
    code === 0x3002 || // 。
    code === 0xff0c || // ，
    code === 0xff1b || // ；
    code === 0xff1a || // ：
    code === 0xff01 || // ！
    code === 0xff1f || // ？
    code === 0xff09 // ）
  );
}

const nonLazyContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return (code) => {
      if (code === null) return ok(code);
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return (next) => (this.parser.lazy[this.now().line] ? nok(next) : ok(next));
    };
  },
};

const tokenizeBracketMathFlow: Tokenizer = function (effects, ok, nok) {
  const self = this;
  let hasContent = false;
  let hasTrailingPunct = false;

  const closingLine: Construct = {
    partial: true,
    tokenize(closeEffects, closeOk, closeNok) {
      let indent = 0;
      let punct = false;

      return leadingSpaceStart;

      function leadingSpaceStart(code: Code): State | undefined {
        if (inlineSpace(code)) {
          closeEffects.enter("linePrefix");
          return leadingSpace(code);
        }
        return beforeClose(code);
      }

      function leadingSpace(code: Code): State | undefined {
        if (inlineSpace(code) && indent < 3) {
          indent++;
          closeEffects.consume(code);
          return leadingSpace;
        }
        closeEffects.exit("linePrefix");
        return beforeClose(code);
      }

      function beforeClose(code: Code): State | undefined {
        if (code !== backslash) return closeNok(code);
        closeEffects.enter("chatBracketMathClose");
        closeEffects.consume(code);
        return expectCloseBracket;
      }

      function expectCloseBracket(code: Code): State | undefined {
        if (code !== closeBracket || !hasContent) return closeNok(code);
        closeEffects.consume(code);
        closeEffects.exit("chatBracketMathClose");
        return afterClose;
      }

      function afterClose(code: Code): State | undefined {
        if (lineBoundary(code)) return closeOk(code);
        if (inlineSpace(code)) {
          closeEffects.enter("whitespace");
          return trailingSpace(code);
        }
        if (!punct && isTrailingPunctuation(code)) {
          punct = true;
          hasTrailingPunct = true;
          closeEffects.enter("chatBracketMathTrailing");
          closeEffects.consume(code);
          closeEffects.exit("chatBracketMathTrailing");
          return afterClose;
        }
        return closeNok(code);
      }

      function trailingSpace(code: Code): State | undefined {
        if (inlineSpace(code)) {
          closeEffects.consume(code);
          return trailingSpace;
        }
        closeEffects.exit("whitespace");
        return lineBoundary(code) ? closeOk(code) : closeNok(code);
      }
    },
  };

  return start;

  function start(code: Code): State | undefined {
    effects.enter("chatBracketMathFlow");
    effects.enter("chatBracketMathOpen");
    effects.consume(code);
    return expectOpenBracket;
  }

  function expectOpenBracket(code: Code): State | undefined {
    if (code !== openBracket) return nok(code);
    effects.consume(code);
    return openLineSpace;
  }

  function openLineSpace(code: Code): State | undefined {
    if (inlineSpace(code)) {
      effects.consume(code);
      return openLineSpace;
    }
    // Only take ownership of standalone `\[` opening lines; single-line `\[...\]` stays in text.
    if (!lineBoundary(code)) return nok(code);
    effects.exit("chatBracketMathOpen");
    if (self.interrupt || code === null) return after(code);
    return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
  }

  function beforeLine(code: Code): State | undefined {
    if (code === null) return after(code);
    if (lineBoundary(code)) {
      return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
    }
    return effects.attempt(closingLine, after, contentStart)(code);
  }

  function contentStart(code: Code): State | undefined {
    effects.enter("chatBracketMathValue");
    return contentChunk(code);
  }

  function contentChunk(code: Code): State | undefined {
    if (code === null || lineBoundary(code)) {
      effects.exit("chatBracketMathValue");
      if (code === null) return after(code);
      return effects.attempt(nonLazyContinuation, beforeLine, after)(code);
    }
    if (!space(code)) hasContent = true;
    effects.consume(code);
    return contentChunk;
  }

  function after(code: Code): State | undefined {
    void hasTrailingPunct;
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

type BracketFlowState = {
  lines: string[];
  closed: boolean;
  trailing: string;
};

const bracketFlowStates = new WeakMap<object, BracketFlowState>();

const fromMarkdown: MarkdownExtension = {
  enter: {
    chatBracketMathFlow(token) {
      this.enter({ type: "paragraph", children: [] }, token);
      const node = this.stack.at(-1);
      if (node) bracketFlowStates.set(node, { lines: [], closed: false, trailing: "" });
    },
  },
  exit: {
    chatInlineMath: writeMath,
    chatDisplayMath: writeMath,
    chatBracketMathValue(token) {
      const node = this.stack.at(-1);
      const state = node ? bracketFlowStates.get(node) : undefined;
      if (state) state.lines.push(this.sliceSerialize(token));
    },
    chatBracketMathClose() {
      const node = this.stack.at(-1);
      const state = node ? bracketFlowStates.get(node) : undefined;
      if (state) state.closed = true;
    },
    chatBracketMathTrailing(token) {
      const node = this.stack.at(-1);
      const state = node ? bracketFlowStates.get(node) : undefined;
      if (state) state.trailing += this.sliceSerialize(token);
    },
    chatBracketMathFlow(token) {
      const node = this.stack.at(-1);
      const state = node ? bracketFlowStates.get(node) : undefined;
      this.exit(token);
      if (node?.type !== "paragraph") return;

      const raw = this.sliceSerialize(token);
      if (!state?.closed) {
        node.children = [{ type: "text", value: raw }];
        return;
      }

      const trimmed = raw.trimEnd();
      const source =
        state.trailing && trimmed.endsWith(state.trailing)
          ? trimmed.slice(0, -state.trailing.length).trimEnd()
          : trimmed;
      const value = state.lines.join("\n");
      const mathPosition = node.position
        ? {
            start: node.position.start,
            end:
              node.position.end.offset !== undefined && state.trailing
                ? {
                    ...node.position.end,
                    offset: node.position.end.offset - state.trailing.length,
                  }
                : node.position.end,
          }
        : undefined;

      node.children = [
        {
          type: "inlineCode",
          value,
          position: mathPosition,
          data: {
            hName: "span",
            hProperties: {
              "data-math": "block",
              "data-math-source": source,
            },
          },
        },
        ...(state.trailing ? [{ type: "text" as const, value: state.trailing }] : []),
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
