import type { MessageBlock } from "@rakazo/contracts";
import {
  chatAppAskText,
  chatAppCardText,
  chatAppConnectText,
  chatAppTakeoverText,
  pageLinksAsTitles,
  productTextLines,
} from "@rakazo/core";

export type PageLinker = (page: { id: string; title: string }) => string;

/**
 * The text other channels get. A page card cannot travel, so a page the reply does not name goes
 * as its title. With `asks`, for a 1:1 chat, a pending question or takeover request goes as text
 * too, so the person learns the bot is waiting on them. With `appCards`, also for a 1:1 chat, a
 * connected app's card or a pending connect request goes as a line pointing to it in the app.
 */
export function extractText(
  blocks: unknown,
  linkedPages: ReadonlySet<string>,
  options: {
    asks?: boolean;
    appCards?: boolean;
    appUrl?: string | undefined;
    pageLink?: PageLinker | undefined;
  } = {},
): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .flatMap(
      (
        block: {
          kind?: unknown;
          text?: unknown;
          pageId?: unknown;
          title?: unknown;
          status?: unknown;
        } | null,
      ) => {
        if (block?.kind === "text" && typeof block.text === "string")
          return [pageLinksAsTitles(block.text, options.pageLink)];
        if (block?.kind === "products") return productTextLines(block);
        if (options.asks && block?.kind === "ask") {
          const ask = chatAppAskText(block as MessageBlock, options.appUrl);
          return ask ? [ask] : [];
        }
        if (options.appCards && block?.kind === "app") return [chatAppCardText(options.appUrl)];
        if (
          options.appCards &&
          (block?.kind === "app_connect" || block?.kind === "mcp_approval") &&
          block.status === "pending"
        )
          return [chatAppConnectText(options.appUrl)];
        if (options.asks && block?.kind === "computer") {
          const takeover = chatAppTakeoverText(block as Parameters<typeof chatAppTakeoverText>[0]);
          return takeover ? [takeover] : [];
        }
        if (
          block?.kind === "page" &&
          typeof block.title === "string" &&
          typeof block.pageId === "string" &&
          !linkedPages.has(block.pageId)
        )
          return [options.pageLink?.({ id: block.pageId, title: block.title }) ?? block.title];
        return [];
      },
    )
    .join("\n")
    .trim();
}
