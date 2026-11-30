import type { CompileContext, Extension as MarkdownExtension } from "mdast-util-from-markdown";
import type { Code, Extension, State, Token } from "micromark-util-types";
import remarkMath from "remark-math";
import type { PluggableList, Plugin } from "unified";
import type { HastNode } from "./table-utils";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    chatInlineMath: "chatInlineMath";
    chatDisplayMath: "chatDisplayMath";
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

function lineBoundary(code: Code) {
  // Micromark uses -5 through -3 for line endings, and -2 and -1 for tabs and padding.
  return code === null || code < -2;
}

function digit(code: Code) {
  return code !== null && code >= 48 && code <= 57;
}

function wordCharacter(code: Code) {
  return (
    digit(code) ||
    (code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95))
  );
}

const tokenizer: Extension = {
  disable: { null: ["mathText"] },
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

        // Parenthesized price tiers close immediately after their dollar signs.
        function first(code: Code): State | undefined {
          if (code === dollar) return nok(code);
          if (opener.type === "chatDisplayMath") {
            if (code === 32) {
              effects.consume(code);
              return first;
            }
            if (code === closeParen || code === closeBracket || code === closeBrace)
              return nok(code);
          } else if (space(code)) return nok(code);
          return body(code);
        }

        function body(code: Code): State | undefined {
          if (code === null || code < 0) return nok(code);
          if (code === dollar) {
            if (opener.type === "chatInlineMath" && space(previous)) return nok(code);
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
        const atLineStart =
          lineBoundary(this.previous) || this.events.at(-1)?.[1].type === "linePrefix";
        return (code) => {
          // Include the backslash in the token so the raw text can be recovered.
          const opener = effects.enter("chatInlineMath");
          effects.consume(code);
          return (code) => {
            if (code !== openParen && (code !== openBracket || !atLineStart)) return nok(code);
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
          if (!space(code)) hasContent = true;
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
          // A new opener of the same kind supersedes an unmatched one.
          if (code === open) return nok(code);
          if (code !== backslash) return data(code);
          effects.consume(code);
          return data;
        }

        function afterDisplay(code: Code): State | undefined {
          if (lineBoundary(code)) {
            effects.exit("chatMathData");
            effects.exit(token);
            return ok(code);
          }
          if (!space(code)) return nok(code);
          effects.consume(code);
          return afterDisplay;
        }
      },
    },
  },
};

const fromMarkdown: MarkdownExtension = {
  exit: {
    chatInlineMath: writeMath,
    chatDisplayMath: writeMath,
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
