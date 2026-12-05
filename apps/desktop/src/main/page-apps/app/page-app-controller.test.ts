import type { PageAppView } from "@rakazo/contracts";
import { pageAskAnswer } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PageAppApi } from "../page-app-api.js";
import { PageAppRequestError } from "../page-app-api.js";
import type { PageAppHost } from "./page-app-controller.js";
import { createPageAppController } from "./page-app-controller.js";

vi.mock("../../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));

const view = {
  appId: "app_1",
  approved: ["ask"],
  page: { version: 1, code: "", images: {}, abilities: ["ask"], readerState: {} },
} as unknown as PageAppView;

/** Shows the page, then asks it one question that the server refuses with `status`. */
async function askRefused(status: number) {
  const api = {
    view: async () => view,
    runtime: async () => "",
    ask: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new PageAppRequestError(status)),
      }),
    }),
  } as unknown as PageAppApi;
  const host = {
    name: "Deals",
    theme: () => "light" as const,
    surface: () => "#ffffff",
    show: vi.fn(),
    confirmAbility: vi.fn(),
    notify: vi.fn(),
    openLink: vi.fn(),
    copy: vi.fn(),
    removed: vi.fn(),
    viewed: vi.fn(),
  } satisfies PageAppHost;
  const controller = createPageAppController(api, host);
  controller.refresh();
  await vi.waitFor(() => expect(host.show).toHaveBeenCalled());
  const shown = controller.screen() as { frame: string; gestureKey: string };
  const answer = await controller.message(
    { type: "rakazo-page:ask", id: "q1", text: "How many?", gesture: `${shown.gestureKey}:1` },
    shown.frame,
  );
  return { answer, shown, controller, host };
}

describe("a page app's question", () => {
  it("keeps the page when the server refuses it, as for an archived bot", async () => {
    const { answer, shown, controller, host } = await askRefused(404);
    expect(answer).toEqual(pageAskAnswer("q1", null));
    expect(controller.screen()).toBe(shown);
    expect(host.removed).not.toHaveBeenCalled();
  });

  it("removes the app when its token no longer works", async () => {
    const { host } = await askRefused(401);
    expect(host.removed).toHaveBeenCalled();
  });
});
