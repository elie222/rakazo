// @vitest-environment jsdom

import { TAKEOVER_COMPUTER_DONE_STATE, TAKEOVER_COMPUTER_PENDING_STATE } from "@rakazo/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: string }) => <p>{children}</p>,
}));
vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    computer: {
      preview: {
        queryOptions: (input: { input: { botId: string; runId?: string } }) => ({
          queryKey: ["computer-preview", input.input],
          queryFn: async () => ({ image: null }),
        }),
      },
    },
  }),
}));

import { ComputerCard } from "./ComputerCard";

const block = {
  kind: "computer",
  state: TAKEOVER_COMPUTER_DONE_STATE,
  text: "Please **sign in** to [Example](https://example.com)",
} as Parameters<typeof ComputerCard>[0]["block"];

const pendingBlock = {
  kind: "computer",
  state: TAKEOVER_COMPUTER_PENDING_STATE,
  text: "Please sign in to Example",
} as Parameters<typeof ComputerCard>[0]["block"];

function mountCard(
  overrides: Partial<Parameters<typeof ComputerCard>[0]> = {},
  pending = false,
): {
  container: HTMLDivElement;
  toggle: () => HTMLButtonElement | null;
  button: (label: string) => HTMLButtonElement | null;
  click: () => void;
  unmount: () => void;
} {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ComputerCard
          block={pending ? pendingBlock : block}
          botId="bot-1"
          canAnswer={true}
          onOpen={() => undefined}
          onRelease={async () => undefined}
          {...overrides}
        />
      </QueryClientProvider>,
    ),
  );
  const toggle = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="computer-card-toggle"]');
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === label,
    ) ?? null;
  return {
    container,
    toggle,
    button,
    click: () => flushSync(() => toggle()?.click()),
    unmount: () => {
      root.unmount();
      container.remove();
    },
  };
}

describe("ComputerCard", () => {
  it("folds a settled request to its plain text, not the markdown source", () => {
    const card = mountCard();
    expect(card.toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(card.toggle()?.textContent).toContain("Done · Please sign in to Example");
    expect(card.toggle()?.textContent).not.toContain("**");
    expect(card.toggle()?.textContent).not.toContain("https://example.com");
    card.unmount();
  });

  it("opens to the full markdown request", () => {
    const card = mountCard();
    card.click();
    expect(card.toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(card.container.querySelector("p")?.textContent).toBe(block.text);
    card.unmount();
  });
});

describe("PendingComputerCard", () => {
  it("hides Skip and I'm done from a member the bot is not waiting on, keeping Take control", () => {
    const onOpen = vi.fn();
    const onRelease = vi.fn(async () => undefined);
    const card = mountCard({ runId: "run-1", canAnswer: false, onOpen, onRelease }, true);
    expect(card.container.textContent).toContain("Needs you");
    expect(card.button("Skip")).toBeNull();
    expect(card.button("I’m done")).toBeNull();
    const takeControl = card.button("Take control");
    expect(takeControl).not.toBeNull();
    expect(takeControl?.disabled).toBe(false);
    // Taking the screen stays open to every member; answering the request does not.
    card.button("Take control")?.click();
    expect(onOpen).toHaveBeenCalledWith("bot-1", true);
    expect(onRelease).not.toHaveBeenCalled();
    card.unmount();
  });

  it("keeps Skip and I'm done active for the member the run waits on", async () => {
    // One answer per mount: an answer that went through stays busy until the card settles.
    const skipRelease = vi.fn(async () => undefined);
    const skipCard = mountCard({ runId: "run-1", canAnswer: true, onRelease: skipRelease }, true);
    expect(skipCard.button("I’m done")).not.toBeNull();
    skipCard.button("Skip")?.click();
    await vi.waitFor(() =>
      expect(skipRelease).toHaveBeenCalledExactlyOnceWith("bot-1", "run-1", "skipped"),
    );
    skipCard.unmount();

    const doneRelease = vi.fn(async () => undefined);
    const doneCard = mountCard({ runId: "run-1", canAnswer: true, onRelease: doneRelease }, true);
    doneCard.button("I’m done")?.click();
    await vi.waitFor(() =>
      expect(doneRelease).toHaveBeenCalledExactlyOnceWith("bot-1", "run-1", "done"),
    );
    doneCard.unmount();
  });

  it("shows only Take control on a pending card without a run, as before", () => {
    const card = mountCard({ canAnswer: true }, true);
    expect(card.button("Skip")).toBeNull();
    expect(card.button("I’m done")).toBeNull();
    expect(card.button("Take control")).not.toBeNull();
    card.unmount();
  });
});
