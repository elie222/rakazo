// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { ProductChangelogEntry } from "@rakazo/core";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { ProductChangelogCard } from "./ProductChangelogCard";

const ENTRIES: ProductChangelogEntry[] = [
  {
    id: "2026-12-avatars",
    publishedAt: "2026-12-15T00:00:00Z",
    title: "Bot avatar styles",
    summary: "Pick a default avatar style in General settings.",
    actionLabel: "Customize avatars",
    action: { kind: "settings", section: "general" },
    preview: "live-voice-chat",
  },
  {
    id: "2026-12-integrations",
    publishedAt: "2026-12-14T00:00:00Z",
    title: "New integrations",
    summary: "Connect more tools directly from your workspace.",
    actionLabel: "Browse integrations",
    action: { kind: "integrations" },
  },
];

let root: ReturnType<typeof createQueryRoot>;
let container: HTMLDivElement;

beforeAll(() => {
  i18n.load("en", {});
  i18n.activate("en");
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createQueryRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function renderCard(overrides?: {
  dismissedChangelogIds?: string[];
  accountCreatedAt?: string;
}) {
  const update = vi.fn().mockResolvedValue({
    accountCreatedAt: overrides?.accountCreatedAt ?? "2026-01-01T00:00:00Z",
    dismissedChangelogIds: ["2026-12-avatars"],
  });
  const changelog = vi.fn().mockResolvedValue({ ok: true });
  const onOpenSettings = vi.fn();
  const onOpenIntegrations = vi.fn();
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <ProductChangelogCard
          me={{
            accountCreatedAt: overrides?.accountCreatedAt ?? "2026-01-01T00:00:00Z",
            dismissedChangelogIds: overrides?.dismissedChangelogIds ?? [],
          }}
          rpc={{ preferences: { update } as never, analytics: { changelog } }}
          onOpenSettings={onOpenSettings}
          onOpenIntegrations={onOpenIntegrations}
          onOpenSkills={vi.fn()}
          onOpenTemplates={vi.fn()}
          onCreateBot={vi.fn()}
          onOpenRoutines={vi.fn()}
          entries={ENTRIES}
        />
      </I18nProvider>,
    ),
  );
  return { update, changelog, onOpenSettings, onOpenIntegrations };
}

function buttonByLabel(label: string) {
  return [...container.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
  );
}

describe("ProductChangelogCard", () => {
  it("steps through unread updates, opens the deep link without jumping, and persists dismissal on dismiss", async () => {
    const { update, changelog, onOpenIntegrations } = await renderCard();

    expect(container.textContent).toContain("Bot avatar styles");
    expect(container.textContent).toContain("1/2");
    expect(changelog).toHaveBeenCalledWith({
      entryId: "2026-12-avatars",
      action: "viewed",
      surface: "web",
    });

    await act(async () => {
      buttonByLabel("Next update")?.click();
    });

    expect(container.textContent).toContain("New integrations");
    expect(container.textContent).toContain("2/2");

    await act(async () => {
      buttonByLabel("Browse integrations")?.click();
    });

    expect(onOpenIntegrations).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(changelog).toHaveBeenCalledWith({
      entryId: "2026-12-integrations",
      action: "cta_clicked",
      surface: "web",
    });
    expect(container.textContent).toContain("New integrations");
    expect(container.textContent).toContain("2/2");

    await act(async () => {
      buttonByLabel("Dismiss")?.click();
    });

    expect(update).toHaveBeenCalledWith({
      dismissChangelogIds: ["2026-12-avatars", "2026-12-integrations"],
    });
    expect(changelog).toHaveBeenCalledWith({
      entryId: "2026-12-integrations",
      action: "dismissed",
      surface: "web",
    });
    expect(container.querySelector('[data-testid="product-changelog-card"]')).toBeNull();
  });

  it("hides itself for accounts created after the latest update", async () => {
    await renderCard({ accountCreatedAt: "2026-12-20T00:00:00Z" });
    expect(container.querySelector('[data-testid="product-changelog-card"]')).toBeNull();
  });
});
