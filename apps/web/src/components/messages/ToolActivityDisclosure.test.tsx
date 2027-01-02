// @vitest-environment ctrl-dom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The macro compiles away in the app build; tests run the source, so expand the
// plural by hand to assert the singular vs plural English forms.

/** The words a reader sees, with each element's text as its own word. */
const visibleText = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

import {
  LIVE_TOOL_STEP_WINDOW,
  StandaloneToolActivity,
  ThinkingDisclosure,
  ToolActivityDisclosure,
  ToolOnlyNarration,
  ToolSteps,
} from "./ToolActivityDisclosure";

function markup(props: {
  live: boolean;
  stepCount: number;
  durationMs?: number;
  steps?: Array<{ label: string; count: number }>;
}) {
  return renderToStaticMarkup(
    <ToolActivityDisclosure
      live={props.live}
      stepCount={props.stepCount}
      durationMs={props.durationMs}
    >
      <ToolSteps steps={props.steps ?? [{ label: "Shell", count: props.stepCount }]} />
    </ToolActivityDisclosure>,
  );
}

function stepsOf(n: number) {
  return Array.from({ length: n }, (_, i) => ({ label: `step-${i}`, count: 1 }));
}

const OPEN_TRIGGER = /aria-expanded="true"/;

function mountCard() {
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (live: boolean, stepCount = 2) =>
    flushSync(() =>
      root.render(
        <ToolActivityDisclosure live={live} stepCount={stepCount}>
          <ToolSteps steps={stepsOf(stepCount)} />
        </ToolActivityDisclosure>,
      ),
    );
  const details = () => container.querySelector("button[aria-expanded]");
  const summary = () => container.querySelector<HTMLButtonElement>("button[aria-expanded]");
  return { render, details, summary, unmount: () => root.unmount() };
}

describe("ToolActivityDisclosure", () => {
  it("labels a finished card with the tool count and duration", () => {
    const html = markup({ live: false, stepCount: 2, durationMs: 12000 });
    expect(visibleText(html)).toContain("Done 2 tools 12s");
  });

  it("uses the singular for one tool", () => {
    expect(visibleText(markup({ live: false, stepCount: 1, durationMs: 850 }))).toContain(
      "Done 1 tool 850ms",
    );
    expect(visibleText(markup({ live: true, stepCount: 1 }))).toContain("Working… 1 tool");
  });

  it("omits the duration when it is not usable", () => {
    const html = markup({ live: false, stepCount: 3 });
    expect(visibleText(html)).toContain("Done 3 tools");
    expect(visibleText(html)).not.toMatch(/Done 3 tools \d/);
  });

  it("shows the live label while working", () => {
    const html = markup({ live: true, stepCount: 2 });
    expect(visibleText(html)).toContain("Working… 2 tools");
    expect(html).toContain('data-live="true"');
  });

  it("starts open while working", () => {
    expect(markup({ live: true, stepCount: 2 })).toMatch(OPEN_TRIGGER);
  });

  it("is collapsed once done and expands to the tool rows", () => {
    const html = markup({ live: false, stepCount: 2 });
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toMatch(OPEN_TRIGGER);
    expect(html).toContain("Shell ×2");
  });

  it("folds when the run finishes", () => {
    const card = mountCard();
    card.render(true);
    expect(card.details()?.getAttribute("aria-expanded")).toBe("true");

    card.render(false);
    expect(card.details()?.getAttribute("aria-expanded")).toBe("false");
    expect(card.summary()?.textContent).toContain("Done2 tools");
    card.unmount();
  });

  it("keeps a manual collapse while more tools arrive in the same run", () => {
    const card = mountCard();
    card.render(true, 2);
    flushSync(() => card.summary()?.click());
    expect(card.details()?.getAttribute("aria-expanded")).toBe("false");

    card.render(true, 3);
    expect(card.details()?.getAttribute("aria-expanded")).toBe("false");
    expect(card.summary()?.textContent).toContain("Working…3 tools");

    card.render(false, 3);
    expect(card.details()?.getAttribute("aria-expanded")).toBe("false");
    card.unmount();
  });

  it("can still be expanded by hand once done", () => {
    const card = mountCard();
    card.render(false);
    flushSync(() => card.summary()?.click());
    expect(card.details()?.getAttribute("aria-expanded")).toBe("true");

    card.render(false);
    expect(card.details()?.getAttribute("aria-expanded")).toBe("true");
    card.unmount();
  });
});

describe("ToolSteps", () => {
  it("lists only the last steps and counts the earlier ones when limited", () => {
    const steps = stepsOf(LIVE_TOOL_STEP_WINDOW + 3);
    const html = renderToStaticMarkup(
      <ToolSteps steps={steps} currentIndex={steps.length - 1} limit={LIVE_TOOL_STEP_WINDOW} />,
    );
    expect(html).toContain("+3 earlier steps");
    for (const hidden of ["step-0<", "step-1<", "step-2<"]) expect(html).not.toContain(hidden);
    for (let i = 3; i < steps.length; i++) expect(html).toContain(`step-${i}<`);
    // The pulsing marker stays on the latest step after the window shifts the indexes.
    expect(html).toMatch(/◷<\/span><span[^>]*>step-8</);
    expect(html.match(/◷/g)).toHaveLength(1);
  });

  it("uses the singular for one hidden step", () => {
    const html = renderToStaticMarkup(
      <ToolSteps steps={stepsOf(LIVE_TOOL_STEP_WINDOW + 1)} limit={LIVE_TOOL_STEP_WINDOW} />,
    );
    expect(html).toContain("+1 earlier step<");
  });

  it("exposes the full label as the title of a truncated step", () => {
    const label = "Read apps/web/src/components/messages/ToolActivityDisclosure.tsx";
    const html = renderToStaticMarkup(<ToolSteps steps={[{ label, count: 2 }]} />);
    expect(html).toContain(`title="${label}"`);
  });

  it("lists every step when not limited or when the list fits", () => {
    const all = renderToStaticMarkup(<ToolSteps steps={stepsOf(9)} />);
    const fits = renderToStaticMarkup(
      <ToolSteps steps={stepsOf(LIVE_TOOL_STEP_WINDOW)} limit={LIVE_TOOL_STEP_WINDOW} />,
    );
    expect(all).not.toContain("earlier");
    expect(fits).not.toContain("earlier");
    for (let i = 0; i < 9; i++) expect(all).toContain(`step-${i}<`);
  });

  it("shows what the bot wrote before a step above it", () => {
    const html = renderToStaticMarkup(
      <ToolSteps
        steps={[
          { label: "Read calendar", count: 1 },
          { label: "Save event", count: 1, note: "The meeting is with **Anna**." },
        ]}
      />,
    );
    expect(visibleText(html)).toBe("✓ Read calendar The meeting is with Anna . ✓ Save event");
    expect(html).toContain("<strong>Anna</strong>");
  });
});

describe("StandaloneToolActivity", () => {
  it("renders as a plain line, not a chat bubble", () => {
    const html = renderToStaticMarkup(
      <StandaloneToolActivity live={false} steps={stepsOf(2)} stepCount={2} durationMs={4000} />,
    );
    expect(html).toContain('data-testid="tool-activity-line"');
    expect(visibleText(html)).toContain("Done 2 tools 4s");
    expect(html).not.toContain("bg-muted");
    expect(html).not.toContain("rounded-[20px]");
  });

  it("is open with a windowed list while live, and lists every step once done", () => {
    const steps = stepsOf(9);
    const live = renderToStaticMarkup(<StandaloneToolActivity live steps={steps} stepCount={9} />);
    expect(live).toMatch(OPEN_TRIGGER);
    expect(live).toContain("+3 earlier steps");

    const done = renderToStaticMarkup(
      <StandaloneToolActivity live={false} steps={steps} stepCount={9} />,
    );
    expect(done).not.toMatch(OPEN_TRIGGER);
    expect(done).not.toContain("earlier");
    for (let i = 0; i < 9; i++) expect(done).toContain(`step-${i}<`);
  });
});

describe("ToolOnlyNarration", () => {
  it("renders a live tools-only message as an open slim line, not a bubble", () => {
    const html = renderToStaticMarkup(
      <ToolOnlyNarration live blocks={[{ kind: "steps", steps: stepsOf(2) }]} />,
    );
    expect(html).toContain('data-testid="tool-activity-line"');
    expect(visibleText(html)).toContain("Working… 2 tools");
    expect(html).toMatch(OPEN_TRIGGER);
    expect(html).not.toContain("bg-muted");
  });

  it("folds each card once the run is done", () => {
    const html = renderToStaticMarkup(
      <ToolOnlyNarration
        live={false}
        blocks={[
          { kind: "steps", steps: stepsOf(3), durationMs: 12_000 },
          { kind: "steps", steps: stepsOf(1) },
        ]}
      />,
    );
    expect(html.match(/data-testid="tool-activity-line"/g)).toHaveLength(2);
    expect(visibleText(html)).toContain("Done 3 tools 12s");
    expect(html).not.toMatch(OPEN_TRIGGER);
  });

  it("renders live thinking rows collapsed alongside tool steps", () => {
    const html = renderToStaticMarkup(
      <ToolOnlyNarration
        live
        blocks={[
          { kind: "thinking", text: "First check the guides." },
          { kind: "steps", steps: stepsOf(1) },
          { kind: "thinking", text: "Now comparing drafts." },
        ]}
      />,
    );
    expect(html.match(/data-testid="thinking-activity-line"/g)).toHaveLength(2);
    expect(visibleText(html)).toContain("Thought");
    expect(visibleText(html)).toContain("Thinking…");
  });
});

describe("ThinkingDisclosure", () => {
  it("starts collapsed even while live and reveals reasoning when expanded", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    flushSync(() => root.render(<ThinkingDisclosure live text="Comparing the two **guides**." />));
    const trigger = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.textContent).toBe("Thinking…");
    expect(container.querySelector('[data-testid="thinking-content"]')).toBeNull();

    flushSync(() => trigger?.click());
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-testid="thinking-content"]')?.innerHTML).toContain(
      "<strong>guides</strong>",
    );

    flushSync(() =>
      root.render(<ThinkingDisclosure live={false} text="Comparing the two **guides**." />),
    );
    expect(trigger?.textContent).toBe("Thought");
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    root.unmount();
  });
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../../lib/query/space-rpc", () => ({
  useSpaceRpc: () => ({ threads: { codeModeActivity: read } }),
}));

it("fetches the run only when expanded and displays source as inert text", async () => {
  read.mockResolvedValue([
    {
      source: 'return "<img src=x>"',
      outcome: "returned",
      durationMs: 30,
      replay: false,
      inputBytes: 4000,
      outputBytes: 24,
      calls: [{ name: "read_file", status: "completed" }],
    },
  ]);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  try {
    flushSync(() =>
      root.render(
        <ToolSteps
          message={{ id: "row", threadId: "thread" }}
          steps={[{ label: "Read", count: 1, viaCodeMode: true }]}
        />,
      ),
    );
    expect(read).not.toHaveBeenCalled();
    el.querySelector("button")!.click();
    await vi.waitFor(() => expect(el.textContent).toContain("Generated"));
    expect(read).toHaveBeenCalledWith({ threadId: "thread", messageId: "row" });
    el.querySelectorAll("button")[1]!.click();
    await vi.waitFor(() =>
      expect(el.querySelector("code")?.textContent).toBe('return "<img src=x>"'),
    );
    expect(el.querySelector("img")).toBeNull();
  } finally {
    root.unmount();
    el.remove();
    read.mockRestore();
  }
});
