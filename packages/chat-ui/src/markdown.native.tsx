import type { ColorTokens, ResolvedAppearance } from "@rakazo/ui-tokens";
import { darkTokens } from "@rakazo/ui-tokens";
import { memo, useContext, useMemo } from "react";
import { View } from "react-native";
import type { ChatMarkdownProps } from "./markdown";
import { LinkFaviconsPausedContext } from "./markdown";
import { DiagramSurfaceContext } from "./native/code";
import { useNativeLinkConfirm } from "./native/links";
import type { MentionLink } from "./native/native-markdown";
import { NativeMarkdown } from "./native/native-markdown";
import { layout, markdownStyles } from "./native/styles";

export { markdownCodeBlocks } from "./native/markdown-blocks";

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
  const pauseFavicons = useContext(LinkFaviconsPausedContext) || streaming;
  const fenceStyles = useMemo(() => markdownStyles(palette), [palette]);
  const diagramSurface = useMemo(
    () => ({ streaming, palette, colorScheme }),
    [streaming, palette, colorScheme],
  );
  return (
    <View style={layout.wrap}>
      <LinkFaviconsPausedContext.Provider value={pauseFavicons}>
        <DiagramSurfaceContext.Provider value={diagramSurface}>
          <NativeMarkdown
            markdown={children}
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
  LinkFaviconsPausedContext,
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
