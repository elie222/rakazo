import { i18n } from "@lingui/core";
import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MobileMe } from "../api/mobile-types";
import { useScreenQuery } from "../query/screen-query";
import { composerModelChip, useComposerModel } from "./composer-model";

vi.mock("../query/query", () => ({ rpcQuery: vi.fn() }));
vi.mock("../query/screen-query", () => ({ useScreenQuery: vi.fn() }));

const me = { defaultProvider: "acme", defaultModel: "fast" } as MobileMe;
const catalog = [
  { provider: "acme", id: "fast", label: "Fast", providerName: "Acme" },
  {
    provider: "acme",
    id: "smart",
    label: "Smart",
    providerName: "Acme",
    thinkingLevels: ["low", "high"],
  },
] as unknown as ModelCatalogEntry[];
const credentials = [{ provider: "acme", label: "Acme" }] as unknown as ModelCredential[];

// The shared level labels read the active catalog.
i18n.load("en", {});
i18n.activate("en");

describe("composerModelChip", () => {
  it("names the Space default's model without its connection", () => {
    expect(composerModelChip({}, me, catalog, credentials)).toEqual({ label: "Fast" });
  });

  it("names the bot's own model and its thinking", () => {
    expect(
      composerModelChip(
        { modelProvider: "acme", modelId: "smart", thinkingLevel: "high" },
        me,
        catalog,
        credentials,
      ),
    ).toEqual({ label: "Smart", thinking: "High" });
  });

  it("still names the Space default's model with nothing connected", () => {
    expect(composerModelChip({}, me, catalog, [])).toEqual({ label: "Fast" });
  });
});

it("waits for the Space model setting before offering a model change", () => {
  const profile = { ...me, chatPreferences: { composerModelPicker: true } } as MobileMe;
  function Chip() {
    return useComposerModel("bot", profile)?.label ?? null;
  }
  function renderWithPolicy(policy: unknown) {
    for (const data of [{}, catalog, credentials, policy]) {
      vi.mocked(useScreenQuery).mockReturnValueOnce({ data } as ReturnType<typeof useScreenQuery>);
    }
    return renderToStaticMarkup(createElement(Chip));
  }

  expect(renderWithPolicy(undefined)).toBe("");
  expect(renderWithPolicy({ model: { provider: "acme", modelId: "smart" } })).toBe("");
  expect(renderWithPolicy({ model: null })).toBe("Fast");
});
