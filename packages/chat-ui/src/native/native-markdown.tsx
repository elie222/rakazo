import { linkLabel } from "@rakazo/contracts";
import { marksAsLinks } from "@rakazo/core/page-links";
import type { ColorTokens, ResolvedAppearance } from "@rakazo/ui-tokens";
import { fontWeight, MAX_FONT_SCALE, typeScale } from "@rakazo/ui-tokens";
import type { ReactElement } from "react";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { I18nManager, Platform } from "react-native";
import type {
  EnrichedMarkdownTextProps,
  LinkPillContent,
  MarkdownCodeBlock,
  MarkdownImageBlock,
  MarkdownImageOccurrence,
  MarkdownLinkOccurrence,
  MarkdownStyle,
} from "react-native-enriched-markdown";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";
import {
  inlineMarkdownImageSrc,
  isProseFence,
  linkFaviconOrigin,
  markdownMentionId,
  markdownPageId,
  RemoteImagesContext,
  remoteImageRenders,
  remoteMarkdownImage,
  sanitizeMarkdownUrl,
  useLinkFavicons,
} from "../markdown";
import { isMermaidFence } from "../mermaid";
import { CodeFence, MermaidDiagramContext, MermaidFence, ProseFence } from "./code";
import { RemoteMarkdownImage } from "./images";
import { markBlockDirections } from "./markdown-blocks";
import { reorderRtlTables, separateTablesFromParagraphs } from "./rtl-tables";
import type { FenceStyles } from "./styles";

const MONO_FONT = Platform.select({ ios: "Menlo", default: "monospace" });
const BLOCK_GAP = 8;
const WEBSITE_LINK = "^[Hh][Tt][Tt][Pp][Ss]?://";
const MENTION_LINK = "^rakazo-mention:";
const PAGE_LINK = "^page:";
// The links a bot writes for the phone's own actions. Every other surface shows only their words.
const MARK_LINK =
  "^(?:phone:\\+?\\d{3,15}|address:\\S+|event:\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2})?(?:#\\S*)?)$";
const CONTACT_LINK = new RegExp(`${MARK_LINK}|^(?:tel|mailto):`, "i");
// Addresses the app will not open (any scheme but these) read as plain text, as they do on web.
const unopenableLink = (marksOpen: boolean) =>
  `^(?!${marksOpen ? `${MARK_LINK}|` : ""}[Hh][Tt][Tt][Pp][Ss]?:|[Mm][Aa][Ii][Ll][Tt][Oo]:|[Tt][Ee][Ll]:|rakazo-mention:|page:)`;

/** How a mention link draws and opens: its bot's color, or nothing for a bot that is gone. */
export type MentionLink = { color: string; open: () => void };

/** What a phone number, email, address or date offers; fewer than two actions need no menu. */
export type ContactLinkMenu = { title: string; actions: { text: string; onPress: () => void }[] };

/** The menus of a bot's phone numbers, emails, addresses and dates; without it a mark is plain. */
export const ContactLinkContext = createContext<
  { menu: (url: string) => ContactLinkMenu; open: (url: string) => void } | undefined
>(undefined);

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nativeMarkdownStyle(
  palette: ColorTokens,
  mentionColors: ReadonlyMap<string, string>,
  pagesOpen: boolean,
  marksOpen: boolean,
): MarkdownStyle {
  const block = { marginTop: 0, marginBottom: BLOCK_GAP };
  const text = { ...block, color: palette.foreground, fontSize: typeScale.body.fontSize };
  const minorHeading = {
    ...block,
    color: palette.foreground,
    fontSize: typeScale.secondary.fontSize,
    fontWeight: String(fontWeight.semibold),
  };
  // The first pattern that matches an address decides its style, so each bot's own color comes
  // before the plain mention style.
  const linkVariants: MarkdownStyle["linkVariants"] = {};
  for (const [href, color] of mentionColors) {
    linkVariants[`^${escapeRegExp(href)}$`] = { color, underline: false };
  }
  Object.assign(linkVariants, {
    [unopenableLink(marksOpen)]: { color: palette.foreground, underline: false },
    [WEBSITE_LINK]: {
      color: palette.foreground,
      underline: true,
      pill: {
        paddingHorizontal: 0,
        paddingVertical: 0,
        borderWidth: 0,
        borderRadius: 4,
      },
    },
    [MENTION_LINK]: { color: palette.foreground, underline: false },
    [PAGE_LINK]: { color: palette.foreground, underline: pagesOpen },
  });
  return {
    paragraph: { ...text, lineHeight: typeScale.body.lineHeight },
    h1: {
      ...block,
      color: palette.foreground,
      fontSize: typeScale.title.fontSize,
      fontWeight: "700",
    },
    h2: {
      ...block,
      color: palette.foreground,
      fontSize: typeScale.headline.fontSize,
      fontWeight: String(fontWeight.semibold),
    },
    h3: { ...text, fontWeight: String(fontWeight.semibold) },
    h4: minorHeading,
    h5: minorHeading,
    h6: minorHeading,
    strong: { color: palette.foreground },
    strikethrough: { color: palette.foreground },
    link: { color: palette.link, underline: true },
    linkVariants,
    // Inline code is set in the monospaced font alone, without a chip around it.
    code: {
      color: palette.foreground,
      fontFamily: MONO_FONT,
      backgroundColor: "transparent",
      borderColor: "transparent",
    },
    codeBlock: {
      ...block,
      color: palette.foreground,
      backgroundColor: palette.secondary,
      borderRadius: 10,
      borderWidth: 0,
      padding: 10,
      fontFamily: MONO_FONT,
      fontSize: typeScale.caption.fontSize,
    },
    blockquote: {
      ...text,
      color: palette.mutedForeground,
      borderColor: palette.faintForeground,
      borderWidth: 3,
      backgroundColor: "transparent",
    },
    list: { ...text, bulletColor: palette.faintForeground, markerColor: palette.faintForeground },
    table: {
      ...block,
      fontSize: typeScale.secondary.fontSize,
      cellPaddingHorizontal: 6,
      cellPaddingVertical: 8,
      color: palette.foreground,
      headerTextColor: palette.foreground,
      headerBackgroundColor: "transparent",
      rowEvenBackgroundColor: "transparent",
      rowOddBackgroundColor: "transparent",
      borderColor: palette.border,
      borderWidth: 1,
      borderRadius: 0,
    },
    taskList: {
      checkedColor: palette.foreground,
      borderColor: palette.faintForeground,
      checkmarkColor: palette.background,
      checkedTextColor: palette.mutedForeground,
    },
    thematicBreak: { color: palette.border },
  };
}

/** Bot Markdown drawn as native text, with the app's own views for code, diagrams and images. */
export function NativeMarkdown({
  markdown,
  streaming,
  palette,
  colorScheme,
  fenceStyles,
  mentionLink,
  onOpenPage,
  onOpenLink,
}: {
  markdown: string;
  streaming: boolean;
  palette: ColorTokens;
  colorScheme: ResolvedAppearance;
  fenceStyles: FenceStyles;
  mentionLink?: (id: string) => MentionLink | undefined;
  onOpenPage?: (pageId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [links, setLinks] = useState<readonly MarkdownLinkOccurrence[]>([]);
  const websiteLinks = useMemo(
    () => links.filter((link) => linkFaviconOrigin(link.url) !== undefined),
    [links],
  );
  const websiteHrefs = useMemo(() => websiteLinks.map((link) => link.url), [websiteLinks]);
  const favicons = useLinkFavicons(websiteHrefs);
  // The bubble hands a new lookup each render; the colors it gives decide the style.
  const mentionColorList = JSON.stringify(
    links.flatMap((link) => {
      const id = markdownMentionId(link.url);
      const color = id ? mentionLink?.(id)?.color : undefined;
      return color ? [[link.url, color]] : [];
    }),
  );
  const mentionColors = useMemo(
    () => new Map<string, string>(JSON.parse(mentionColorList)),
    [mentionColorList],
  );
  const contacts = useContext(ContactLinkContext);
  // iOS opens these itself, above or below the text; elsewhere `open` shows them.
  const contactMenus = useMemo(() => {
    const menus: NonNullable<EnrichedMarkdownTextProps["linkContextMenuItems"]> = {};
    if (!contacts) return menus;
    for (const url of new Set(links.map((link) => link.url))) {
      if (!CONTACT_LINK.test(url)) continue;
      const { title, actions } = contacts.menu(url);
      if (actions.length > 1) menus[`^${escapeRegExp(url)}$`] = { title, items: actions };
    }
    return menus;
  }, [links, contacts]);
  const style = useMemo(
    () => nativeMarkdownStyle(palette, mentionColors, Boolean(onOpenPage), Boolean(contacts)),
    [palette, mentionColors, onOpenPage, contacts],
  );
  // A pill label applies to every occurrence of its URL. Preserve the original text
  // everywhere if even one occurrence has a label of its own.
  const labels = useMemo(() => {
    const shortened = new Map<string, string>();
    const authored = new Set<string>();
    for (const { url, label } of websiteLinks) {
      const display = linkLabel(label, url);
      if (display === label) authored.add(url);
      else shortened.set(url, display);
    }
    for (const url of authored) shortened.delete(url);
    return shortened;
  }, [websiteLinks]);
  const pillContent = useMemo(() => {
    const content: Record<string, LinkPillContent> = {};
    for (const { url } of websiteLinks) {
      const icon = favicons.get(url);
      const label = labels.get(url);
      content[url] = {
        ...(label ? { label } : {}),
        ...(icon ? { iconUri: icon } : {}),
      };
    }
    return content;
  }, [websiteLinks, labels, favicons]);

  const loadRemote = useContext(RemoteImagesContext);
  const Diagram = useContext(MermaidDiagramContext);
  const renderers = useMemo(
    () => ({
      // Code stays native; only a diagram the app can draw and a plain-text fence, which wraps in
      // the body font, are drawn by the app.
      code: ({ code, language }: MarkdownCodeBlock): ReactElement | undefined => {
        if (isProseFence(language, code)) {
          return <ProseFence code={code} language={language} styles={fenceStyles} />;
        }
        if (!Diagram || streaming || !isMermaidFence(language) || !code.trim()) return undefined;
        return (
          <MermaidFence
            source={code}
            fallback={
              <CodeFence
                code={code}
                language={language}
                colorScheme={colorScheme}
                styles={fenceStyles}
              />
            }
          />
        );
      },
      image: ({ url, altText, title }: MarkdownImageBlock): ReactElement | undefined => {
        if (inlineMarkdownImageSrc(url)) return undefined;
        const remote = remoteMarkdownImage(url);
        if (!remote) return undefined;
        return (
          <RemoteMarkdownImage
            image={remote}
            alt={altText || undefined}
            title={title || undefined}
            styles={fenceStyles}
          />
        );
      },
    }),
    [Diagram, streaming, colorScheme, fenceStyles],
  );
  // Images inside text, lists, tables and links load only when the reader allowed remote
  // images; until then they keep their placeholder and the address is never requested.
  const resolveImageSource = useCallback(
    (image: MarkdownImageOccurrence) => {
      if (inlineMarkdownImageSrc(image.url)) return undefined;
      const remote = remoteMarkdownImage(image.url);
      if (remote && remoteImageRenders(remote.href, loadRemote, false)) return { uri: remote.href };
      return Promise.reject(new Error("Remote image not allowed"));
    },
    [loadRemote],
  );

  const onLinkPress = useCallback(
    ({ url }: { url: string }) => {
      const mentionId = markdownMentionId(url);
      if (mentionId) {
        mentionLink?.(mentionId)?.open();
        return;
      }
      const pageId = markdownPageId(url);
      if (pageId) {
        onOpenPage?.(pageId);
        return;
      }
      if (contacts && CONTACT_LINK.test(url)) contacts.open(url);
      else if (sanitizeMarkdownUrl(url)) onOpenLink(url);
    },
    [mentionLink, onOpenPage, contacts, onOpenLink],
  );
  const onLinkLongPress = useCallback(
    ({ url }: { url: string }) => {
      if (CONTACT_LINK.test(url)) contacts?.open(url);
    },
    [contacts],
  );

  // iOS lays table columns out left-to-right regardless of app direction; Android follows isRTL.
  const nativeLayoutRtl = Platform.OS !== "ios" && I18nManager.isRTL;
  const renderedMarkdown = useMemo(
    () =>
      reorderRtlTables(
        markBlockDirections(separateTablesFromParagraphs(marksAsLinks(markdown)), labels),
        nativeLayoutRtl,
      ),
    [markdown, labels, nativeLayoutRtl],
  );

  return (
    <EnrichedMarkdownText
      // A new resolver only applies to a fresh view, so allowing remote images remounts it.
      key={loadRemote ? "remote" : "local"}
      flavor="github"
      md4cFlags={{ hardSoftBreaks: true }}
      markdown={renderedMarkdown}
      markdownStyle={style}
      linkPillContent={pillContent}
      onLinksChange={setLinks}
      onLinkPress={onLinkPress}
      onLinkLongPress={onLinkLongPress}
      linkContextMenuItems={contactMenus}
      renderers={renderers}
      resolveImageSource={resolveImageSource}
      streamingAnimation={streaming}
      dir="auto"
      maxFontSizeMultiplier={MAX_FONT_SCALE}
      selectable={false}
      enableLinkPreview={false}
      enableCodeBlockWrapToggle={false}
    />
  );
}
