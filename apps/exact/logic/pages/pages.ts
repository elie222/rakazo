import type { PageDetail, PageSummary, PageVisibility } from "@rakazo/contracts";
import { PAGE_LIST_MAX_LIMIT } from "@rakazo/contracts";
import { uniquePages } from "@rakazo/core/page-links";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, reply, rpc } from "../api/client.ts";

type Item = Result<"pageList">["items"][number];

/** Whether a read failed because the page is gone or was never this person's to see. */
export function isGone(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "NOT_FOUND" || error.code === "FORBIDDEN");
}

/** What a list says about who can view a page, as the other clients word it. */
export function sharingLabel(visibility: PageVisibility): string {
  if (visibility === "people") return "Specific people";
  if (visibility === "link") return "Shared";
  return "";
}

function item(page: PageSummary): Item {
  return {
    id: page.id,
    title: page.title,
    sharing: sharingLabel(page.visibility),
    at: Date.parse(page.updatedAt),
    pinned: page.pinned,
    linked: page.visibility === "link",
  };
}

const VISIBILITIES: readonly string[] = ["private", "people", "link"];

export const pagesSources: Pick<
  Sources,
  | "pageList"
  | "pinPage"
  | "renamePage"
  | "removePage"
  | "pageLink"
  | "pageAccess"
  | "setPageVisibility"
  | "grantPage"
  | "revokePage"
  | "sharedPages"
> = {
  // Pinned first, then the most recently changed, as many as the list has shown so far.
  pageList: async ([kind, id, count], store) => {
    const owner = kind === "group" ? { groupId: id } : { botId: id };
    const limit = Math.min(Math.max(count, 1), PAGE_LIST_MAX_LIMIT);
    const listed = await rpc(store, "pages/list", { ...owner, limit });
    return { items: uniquePages(listed.items).map(item), more: listed.nextCursor !== null };
  },

  pinPage: ([pageId, pinned], store) =>
    reply(async () => {
      await rpc(store, "pages/pin", { pageId, pinned });
    }),

  renamePage: ([pageId, title], store) =>
    reply(async () => {
      await rpc(store, "pages/rename", { pageId, title });
    }),

  // A page another device deleted first is the outcome asked for.
  removePage: ([pageId], store) =>
    reply(async () => {
      try {
        await rpc(store, "pages/remove", { pageId });
      } catch (error) {
        if (!isGone(error)) throw error;
      }
    }),

  // The live link of the page a menu is open for, read then, since sharing off and on issues a new one.
  pageLink: async ([pageId, linked], store) => {
    if (!pageId || !linked) return { url: "" };
    const page = await rpc(store, "pages/get", { pageId, link: true });
    return { url: page.visibility === "link" ? (page.shareUrl ?? "") : "" };
  },

  pageAccess: async ([pageId], store) => {
    let page: PageDetail;
    try {
      page = await rpc(store, "pages/get", { pageId, link: true });
    } catch (error) {
      if (!isGone(error)) throw error;
      return {
        read: true,
        gone: true,
        owner: "",
        visibility: "",
        url: "",
        printUrl: "",
        appUrl: "",
        people: [],
        peopleError: "",
      };
    }
    let people: { id: string; email: string }[] = [];
    let peopleError = "";
    if (page.visibility === "people") {
      try {
        people = await rpc(store, "pageReviews/grants", { pageId });
      } catch {
        peopleError = "Can’t load who has access.";
      }
    }
    return {
      read: true,
      gone: false,
      owner: page.owner.name || "You",
      visibility: page.visibility,
      url: page.shareUrl ?? "",
      printUrl: page.printUrl ?? "",
      appUrl: page.appUrl ?? "",
      people: people.map(({ id, email }) => ({ id, email })),
      peopleError,
    };
  },

  setPageVisibility: ([pageId, visibility], store) =>
    reply(async () => {
      if (!VISIBILITIES.includes(visibility)) return;
      await rpc(store, "pages/setVisibility", {
        pageId,
        visibility: visibility as PageVisibility,
      });
    }),

  grantPage: ([pageId, email], store) =>
    reply(async () => {
      await rpc(store, "pageReviews/grant", { pageId, email: email.trim() });
    }),

  revokePage: ([pageId, grantId], store) =>
    reply(async () => {
      await rpc(store, "pageReviews/revoke", { pageId, grantId });
    }),

  sharedPages: async ([signedIn, cursor], store) => {
    if (!signedIn) return { items: [], next: "" };
    const listed = await rpc(store, "pageReviews/list", cursor ? { cursor } : {});
    return {
      items: listed.items.map(({ id, title }) => ({ id, title })),
      next: listed.nextCursor ?? "",
    };
  },
};
