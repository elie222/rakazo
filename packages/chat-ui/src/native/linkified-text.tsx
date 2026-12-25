import { linkLabel } from "@rakazo/contracts";
import type { ColorTokens } from "@rakazo/ui-tokens";
import { typeScale } from "@rakazo/ui-tokens";
import { Fragment, memo } from "react";
import type { TextStyle } from "react-native";
import { Text, View } from "react-native";
import { linkFaviconOrigin, plainTextLinkParts } from "../markdown";
import type { LinkifiedTextProps, UserPart } from "../user-markdown";
import { MarkdownPageChip } from "./chips";
import { contraryDirection } from "./direction";
import { ISOLATE, LinkFavicon, POP_ISOLATE, useNativeLinkConfirm, WORD_JOINER } from "./links";
import { layout, MONO_FONT } from "./styles";

const BLOCK_LENGTH = 1000;

/**
 * Long text in pieces of about BLOCK_LENGTH characters, cut only at line breaks, so a pasted
 * page is laid out and drawn as many small paragraphs instead of one huge one. Joined with
 * "\n" the pieces are the text again; a cut never leaves a piece ending in a blank line.
 */
export function textBlocks(text: string): string[] {
  if (text.length <= BLOCK_LENGTH) return [text];
  const blocks: string[] = [];
  let lines: string[] = [];
  let length = 0;
  for (const line of text.split("\n")) {
    lines.push(line);
    length += line.length + 1;
    if (length >= BLOCK_LENGTH && line !== "") {
      blocks.push(lines.join("\n"));
      lines = [];
      length = 0;
    }
  }
  if (lines.length === 0) return blocks;
  const last = blocks.length - 1;
  if (last >= 0 && lines.every((line) => line === "")) {
    blocks[last] += "\n".repeat(lines.length);
  } else {
    blocks.push(lines.join("\n"));
  }
  return blocks;
}

export const LinkifiedText = memo(function LinkifiedText({
  children,
  parts,
  color,
  linkColor,
  palette,
  renderText,
  onOpenPage,
}: LinkifiedTextProps & { color: string; linkColor: string; palette: ColorTokens }) {
  const openLink = useNativeLinkConfirm();
  const paragraph = (text: string, key?: number) => (
    <Text
      key={key}
      style={[
        { color, ...typeScale.body },
        contraryDirection(text, children) && layout.farSideText,
      ]}
    >
      {(parts ?? plainTextLinkParts(text)).map((part: UserPart, index) => {
        if (part.type === "text") {
          if (part.literal) return part.value;
          if (part.code || part.bold || part.italic || part.strike) {
            return (
              <Text
                key={index}
                style={{
                  fontFamily: part.code ? MONO_FONT : undefined,
                  fontWeight: part.bold ? "600" : undefined,
                  fontStyle: part.italic ? "italic" : undefined,
                  textDecorationLine: part.strike ? "line-through" : undefined,
                }}
              >
                {part.code || !renderText ? part.value : renderText(part.value)}
              </Text>
            );
          }
          return renderText ? (
            <Fragment key={index}>{renderText(part.value)}</Fragment>
          ) : (
            part.value
          );
        }
        // Keep the underline for tap targets even when a sender strikes out the link.
        const labelStyle = {
          fontWeight: part.bold ? "600" : undefined,
          fontStyle: part.italic ? "italic" : undefined,
          textDecorationLine: part.strike ? "underline line-through" : "underline",
          textDecorationColor: linkColor,
        } satisfies TextStyle;
        if (part.type === "page") {
          return (
            <MarkdownPageChip
              key={index}
              pageId={part.pageId}
              titleStyle={labelStyle}
              onOpenPage={onOpenPage}
            >
              {part.value}
            </MarkdownPageChip>
          );
        }
        const open = () => {
          openLink(part.href);
        };
        if (!linkFaviconOrigin(part.href)) {
          return (
            <Text
              accessibilityRole="link"
              key={index}
              style={{ color: linkColor, ...labelStyle }}
              onPress={open}
            >
              {part.value}
            </Text>
          );
        }
        const label = linkLabel(part.value, part.href);
        return (
          <Text
            accessibilityRole="link"
            accessibilityLabel={label}
            key={index}
            style={{ color, fontWeight: part.bold ? "600" : "500" }}
            onPress={open}
          >
            <LinkFavicon
              href={part.href}
              plate={{ backgroundColor: palette.faviconPlate, padding: 2 }}
            />
            {WORD_JOINER}
            {ISOLATE}
            <Text style={labelStyle}>{label}</Text>
            {POP_ISOLATE}
          </Text>
        );
      })}
    </Text>
  );
  if (parts) return paragraph(children);
  const blocks = textBlocks(children);
  if (blocks.length === 1) return paragraph(children);
  return <View>{blocks.map((block, index) => paragraph(block, index))}</View>;
});
