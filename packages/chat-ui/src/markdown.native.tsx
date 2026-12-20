import { linkLabel } from "@rakazo/contracts";
import type { ColorTokens, ResolvedAppearance } from "@rakazo/ui-tokens";
import { darkTokens } from "@rakazo/ui-tokens";
import { createMarkdownIt } from "@ronradtke/react-native-markdown-display";
import { memo, useMemo } from "react";
import { View } from "react-native";
import type { ChatMarkdownProps } from "./markdown";
import { LinkFaviconsPausedContext, linkifyExplicitUrls } from "./markdown";
import { DiagramSurfaceContext } from "./native/code";
import { useNativeLinkConfirm } from "./native/links";
import type { MentionLink } from "./native/native-markdown";
import { NativeMarkdown } from "./native/native-markdown";
import { layout, markdownStyles } from "./native/styles";
import { containsRtlLetter, isRtlText, majorityDirection } from "./text-direction";

const markdownParser = linkifyExplicitUrls(createMarkdownIt());
// Every code block needs a fence, four spaces or a tab; every bot row asks, so most skip the parse.
const MAY_HOLD_CODE = /```|~~~| {4}|\t/;

/** The code of each fenced or indented block in a message, as its copy button copies it. */
export function markdownCodeBlocks(markdown: string): string[] {
  if (!MAY_HOLD_CODE.test(markdown)) return [];
  const tokens: { type: string; content: string }[] = markdownParser.parse(markdown, {});
  return tokens
    .filter((token) => token.type === "fence" || token.type === "code_block")
    .map((token) => token.content.replace(/\n$/, ""))
    .filter((code) => /\S/.test(code));
}

type MarkdownToken = {
  type: string;
  content: string;
  map: [number, number] | null;
  children: MarkdownToken[] | null;
  attrGet(name: string): string | null;
};

const DIRECTION_MARK = { ltr: "\u200E", rtl: "\u200F" } as const;
const TASK_BOX = /^\[[ xX]\]\s+/;

function blockText(children: MarkdownToken[]) {
  const prose: string[] = [];
  const visible: string[] = [];
  for (const [index, child] of children.entries()) {
    if (child.type === "code_inline") visible.push(child.content);
    if (child.type !== "text") continue;
    const previous = children[index - 1];
    const href =
      previous?.type === "link_open" && children[index + 1]?.type === "link_close"
        ? previous.attrGet("href")
        : null;
    const text = href ? linkLabel(child.content, href) : child.content;
    prose.push(text);
    visible.push(text);
  }
  return {
    words: prose.join(" ").replace(TASK_BOX, ""),
    visible: visible.join(" ").replace(TASK_BOX, ""),
  };
}

/**
 * Native text follows the first letter, including inline code. Match the web's majority
 * direction for visible text. For auto direction the browser ignores isolated inline code.
 */
function markBlockDirections(markdown: string): string {
  if (!containsRtlLetter(markdown)) return markdown;
  const source = markdown.replace(/\r\n?/g, "\n");
  const tokens: MarkdownToken[] = markdownParser.parse(source, {});
  const lines = source.split("\n");
  let marked = false;
  tokens.forEach((token, index) => {
    const opener = tokens[index - 1]?.type;
    if (token.type !== "inline" || !token.map) return;
    if (opener !== "paragraph_open" && opener !== "heading_open") return;
    const { words, visible } = blockText(token.children ?? []);
    if (!/\p{L}/u.test(words)) return;
    const rtl = isRtlText(words) || majorityDirection(visible) === "rtl";
    if (rtl === isRtlText(visible)) return;
    const direction = rtl ? "rtl" : "ltr";
    const line = lines[token.map[0]] ?? "";
    const firstLine = token.content.split("\n")[0] ?? "";
    const start = line.indexOf(firstLine);
    if (start < 0) return;
    const column = start + (TASK_BOX.exec(firstLine)?.[0].length ?? 0);
    lines[token.map[0]] = line.slice(0, column) + DIRECTION_MARK[direction] + line.slice(column);
    marked = true;
  });
  return marked ? lines.join("\n") : markdown;
}

export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  streaming = false,
  mentionLink,
  onOpenPage,
  palette = darkTokens,
  colorScheme = "dark",
}: Omit<ChatMarkdownProps, "renderMention"> & {
  /** How a mention link draws and opens; without it a mention reads as its plain name. */
  mentionLink?: (id: string) => MentionLink | undefined;
  palette?: ColorTokens;
  colorScheme?: ResolvedAppearance;
}) {
  const openLink = useNativeLinkConfirm();
  const markdown = useMemo(() => markBlockDirections(children), [children]);
  const fenceStyles = useMemo(() => markdownStyles(palette), [palette]);
  const diagramSurface = useMemo(
    () => ({ streaming, palette, colorScheme }),
    [streaming, palette, colorScheme],
  );
  return (
    <View style={layout.wrap}>
      <LinkFaviconsPausedContext.Provider value={streaming}>
        <DiagramSurfaceContext.Provider value={diagramSurface}>
          <NativeMarkdown
            markdown={markdown}
            streaming={streaming}
            palette={palette}
            colorScheme={colorScheme}
            fenceStyles={fenceStyles}
            mentionLink={mentionLink}
            onOpenPage={onOpenPage}
            onOpenLink={openLink}
          />
        </DiagramSurfaceContext.Provider>
      </LinkFaviconsPausedContext.Provider>
    </View>
  );
});

export type { ChatMarkdownProps, LinkFavicons } from "./markdown";
export {
  LinkFaviconsContext,
  markRemoteImageLoaded,
  plainTextLinkParts,
  RemoteImagesContext,
  remoteImageRenders,
  useLinkFavicon,
  withBlockMentions,
} from "./markdown";
export { MarkdownLinkPromptProvider } from "./markdown-link-prompt";
export { PageIcon } from "./native/chips";
export type { MermaidDiagramProps } from "./native/code";
export { CodeCopyButtonContext, MermaidDiagramContext } from "./native/code";
export { LinkifiedText } from "./native/linkified-text";
export { useNativeLinkConfirm } from "./native/links";
export type { MentionLink } from "./native/native-markdown";
export { MarkdownLongPressContext } from "./native/sideways-scroll";
