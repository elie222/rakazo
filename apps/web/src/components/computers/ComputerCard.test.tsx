// @vitest-environment ctrl-dom

import { TAKEOVER_COMPUTER_DONE_STATE, TAKEOVER_COMPUTER_PENDING_STATE } from "@rakazo/core";
import { QueryClient } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { spaceQueries } from "../../lib/query/query";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { ComputerCard } from "./ComputerCard";

const block = {
  kind: "computer",
  state: TAKEOVER_COMPUTER_DONE_STATE,
  text: "Please **sign in** to [Example](https://example.com)",
} as Parameters<typeof ComputerCard>[0]["block"];

function mountCard() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() =>
    root.render(
      <ComputerCard
        block={block}
        botId="bot-1"
        onOpen={() => undefined}
        onRelease={async () => undefined}
      />,
    ),
  );
  const toggle = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="computer-card-toggle"]');
  return {
    container,
    toggle,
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
    expect(card.container.querySelector("strong")?.textContent).toBe("sign in");
    expect(card.container.querySelector("a")?.textContent).toBe("Example");
    card.unmount();
  });
});

describe("ComputerCard waiting on a person", () => {
  function mountPending(canRelease: boolean) {
    const container = document.createElement("div");
    document.body.append(container);
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const input = { botId: "bot-1", runId: "run-1" };
    client.setQueryData(spaceQueries(null, null).computer.preview.queryKey({ input }), {
      image: "data:image/png;base64,AA==",
    });
    const root = createQueryRoot(container, client);
    flushSync(() =>
      root.render(
        <ComputerCard
          block={{ ...block, state: TAKEOVER_COMPUTER_PENDING_STATE }}
          botId="bot-1"
          runId="run-1"
          canRelease={canRelease}
          onOpen={() => undefined}
          onRelease={async () => undefined}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="computer-card-preview"] img')).not.toBeNull();
    const labels = [...container.querySelectorAll("button:not([aria-hidden])")].map(
      (node) => node.textContent,
    );
    root.unmount();
    container.remove();
    return labels;
  }

  it("offers Skip and I'm done to the person the bot asked", () => {
    expect(mountPending(true)).toEqual(["Skip", "I’m done", "Take control"]);
  });

  it("leaves another member only Take control", () => {
    expect(mountPending(false)).toEqual(["Take control"]);
  });
});
