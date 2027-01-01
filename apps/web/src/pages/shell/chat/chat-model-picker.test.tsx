// @vitest-environment ctrl-dom

import type { ChatModelChoice } from "@rakazo/core";
import type { PopoverContent } from "@rakazo/ui-web/components/ui/popover";
import type { ComponentProps } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatModelPicker } from "./chat-model-picker";

const { popoverProps } = vi.hoisted(() => ({ popoverProps: vi.fn() }));

vi.mock("@rakazo/ui-web/components/ui/popover", async (importOriginal) => {
  const actual = await importOriginal<{ PopoverContent: typeof PopoverContent }>();
  return {
    ...actual,
    PopoverContent: (props: ComponentProps<typeof PopoverContent>) => {
      popoverProps(props);
      return createElement(actual.PopoverContent, props);
    },
  };
});

/** Models of different families (`model-1a`, `model-2b`, ...), so none waits behind Show more. */
function choices(count: number): ChatModelChoice[] {
  const id = (index: number) => `model-${index + 1}${String.fromCharCode(97 + index)}`;
  return [
    { key: "", label: "Space default" },
    ...Array.from({ length: count }, (_, index) => ({
      key: `anthropic::${id(index)}`,
      label: `Model ${index + 1} (Anthropic)`,
      provider: "anthropic",
      providerLabel: "Anthropic",
      modelLabel: `Model ${index + 1}`,
      modelId: id(index),
    })),
  ];
}

describe("ChatModelPicker", () => {
  let root: Root;
  let container: HTMLDivElement;
  const onChange = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = () => undefined;
    onChange.mockReset();
    popoverProps.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = (list: ChatModelChoice[], value: string) =>
    act(() =>
      root.render(<ChatModelPicker id="model" choices={list} value={value} onChange={onChange} />),
    );
  const options = () => [...document.querySelectorAll('[role="option"]')];
  const search = (text: string) =>
    act(() => {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("accepts keyboard selection when there is no search field", async () => {
    const list = choices(2).slice(1);
    render(list, list[0]!.key);
    await act(async () => container.querySelector<HTMLButtonElement>("button#model")!.click());
    await vi.waitFor(() => expect(document.activeElement?.closest("[cmdk-root]")).toBeTruthy());
    const last = options().at(-1)!.getAttribute("aria-label");
    for (const key of ["End", "Enter"]) {
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    }
    expect(onChange).toHaveBeenCalledWith(list.find((choice) => choice.label === last)!.key);
  });

  it("leaves Enter on Add provider to the button", () => {
    act(() =>
      root.render(
        <ChatModelPicker
          compact
          open
          onOpenChange={vi.fn()}
          choices={choices(2)}
          value=""
          onChange={onChange}
          onConnect={vi.fn()}
          connectLabel="Add provider"
        />,
      ),
    );
    const button = [...document.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Add provider",
    )!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      button.dispatchEvent(enter);
    });
    expect(onChange).not.toHaveBeenCalled();
    // A prevented Enter would not click the button.
    expect(enter.defaultPrevented).toBe(false);
  });

  it("lists a short list in the popover without a search box", () => {
    render(choices(9), "");
    expect(container.querySelector("select")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>("button#model")!;
    expect(trigger.textContent).toBe("ModelSpace default");
    act(() => trigger.click());
    // Space default + top 4 models + Show more.
    expect(options()).toHaveLength(6);
    expect(document.querySelector('input[aria-label="Search models"]')).toBeNull();
  });

  it("marks text-only rows and the selected model in a long list", () => {
    const list = choices(11).map((choice) =>
      choice.modelId === "model-3c" ? { ...choice, images: false } : choice,
    );
    render(list, "anthropic::model-3c");
    const trigger = container.querySelector<HTMLButtonElement>("button#model")!;
    expect(trigger.querySelector('[title="Can\'t read images"]')).not.toBeNull();
    act(() => trigger.click());
    const marked = options().filter((option) =>
      option.querySelector('[title="Can\'t read images"]'),
    );
    expect(marked.map((option) => option.textContent)).toEqual(["Model 3"]);
    expect(marked[0]?.getAttribute("aria-describedby")).toBe(
      trigger.getAttribute("aria-describedby"),
    );
  });

  it("moves from the space default to a model with the keyboard", () => {
    const list = choices(11);
    render(list, "");
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    const next = options()[1]!.getAttribute("aria-label");
    for (const key of ["ArrowDown", "Enter"]) {
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    }
    expect(onChange).toHaveBeenCalledWith(list.find((choice) => choice.label === next)!.key);
  });

  it("searches a long list by name or id and picks from it", () => {
    render(choices(11), "anthropic::model-2b");
    expect(container.querySelector("select")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>("button#model")!;
    expect(trigger.textContent).toBe("ModelModel 2 (Anthropic)");

    act(() => trigger.click());
    // Space default + 4 models (including selected Model 2) + Show more.
    expect(options()).toHaveLength(6);
    expect(document.querySelector("[cmdk-group-heading]")?.textContent).toBe("Anthropic");
    const checked = options().filter((option) => option.getAttribute("data-checked") === "true");
    expect(checked.map((option) => option.textContent)).toEqual(["Model 2"]);

    search("MODEL 1");
    expect(options().map((option) => option.textContent)).toEqual([
      "Model 1",
      "Model 10",
      "Model 11",
    ]);
    search("model-7");
    expect(options().map((option) => option.textContent)).toEqual(["Model 7"]);

    act(() => (options()[0] as HTMLElement).click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("anthropic::model-7g");
    expect(options()).toHaveLength(0);
  });

  it("keeps keyboard focus when a refresh shortens a filtered list", () => {
    const list = choices(11).slice(1);
    render(list, list[0]!.key);
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    act(() => input.focus());
    search("model-7");
    render(list.slice(0, 3), list[0]!.key);
    search("");
    expect(document.activeElement?.closest("[cmdk-root]")).toBeTruthy();
    expect(options()).toHaveLength(3);
  });

  it("starts unfiltered after its owner closes and reopens it", () => {
    const show = (open: boolean) =>
      act(() =>
        root.render(
          <ChatModelPicker
            compact
            choices={choices(11)}
            value=""
            onChange={onChange}
            open={open}
            onOpenChange={vi.fn()}
          />,
        ),
      );
    show(true);
    search("model-7");
    expect(options()).toHaveLength(1);
    show(false);
    show(true);
    expect(options()).toHaveLength(6);
  });

  it("names its keys on the compact button's tooltip, and hides it while the list is open", async () => {
    act(() =>
      root.render(
        <ChatModelPicker
          compact
          choices={choices(2)}
          value=""
          onChange={onChange}
          hint="Model ⌘⇧M"
          keyShortcuts="Meta+Shift+M"
        />,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Model"]')!;
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+M");
    const tooltip = () => document.querySelector('[data-slot="tooltip-content"]');
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    await vi.waitFor(() => expect(tooltip()?.textContent).toContain("Model ⌘⇧M"));
    act(() => trigger.click());
    expect(options().length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(tooltip()).toBeNull());
  });

  it("shows each model's newest version until Show more lists the older ones", () => {
    const versions = ["4.5", "5.5", "5"].map((version) => ({
      key: `anthropic::model-${version}`,
      label: `Model ${version} (Anthropic)`,
      provider: "anthropic",
      providerLabel: "Anthropic",
      modelLabel: `Model ${version}`,
      modelId: `model-${version}`,
    }));
    render(versions, "");
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());
    expect(options().map((option) => option.textContent)).toEqual(["Model 5.5", "Show more"]);
    act(() => (options()[1] as HTMLElement).click());
    expect(options().map((option) => option.textContent)).toEqual([
      "Model 5.5",
      "Model 5",
      "Model 4.5",
    ]);
  });

  it("drills into model routers (OpenRouter, Concentrate AI) by vendor and flattens on search", () => {
    const list: ChatModelChoice[] = [
      {
        key: "anthropic::claude-sonnet-4.5",
        label: "Claude Sonnet 4.5 (Anthropic)",
        provider: "anthropic",
        providerLabel: "Anthropic",
        modelLabel: "Claude Sonnet 4.5",
        modelId: "claude-sonnet-4.5",
      },
      {
        key: "openrouter::anthropic/claude-opus-5.5",
        label: "Anthropic: Claude Opus 5.5 (OpenRouter)",
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelLabel: "Anthropic: Claude Opus 5.5",
        modelId: "anthropic/claude-opus-5.5",
      },
      {
        key: "openrouter::deepseek/deepseek-v4.1-flash",
        label: "DeepSeek: DeepSeek V4.1 Flash (OpenRouter)",
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelLabel: "DeepSeek: DeepSeek V4.1 Flash",
        modelId: "deepseek/deepseek-v4.1-flash",
      },
      {
        key: "openai-compatible::openai/gpt-5",
        label: "openai/gpt-5 (Concentrate AI)",
        provider: "openai-compatible",
        providerLabel: "Concentrate AI",
        modelLabel: "openai/gpt-5",
        modelId: "openai/gpt-5",
        modelRouter: true,
      },
      {
        key: "openai-compatible::google/gemini-4-neon",
        label: "google/gemini-4-neon (Concentrate AI)",
        provider: "openai-compatible",
        providerLabel: "Concentrate AI",
        modelLabel: "google/gemini-4-neon",
        modelId: "google/gemini-4-neon",
        modelRouter: true,
      },
      // Add enough rows to show the search input.
      ...Array.from({ length: 8 }, (_, index) => ({
        key: `openrouter::vendor-${index}/model-${index}`,
        label: `Vendor ${index}: Model ${index} (OpenRouter)`,
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelLabel: `Vendor ${index}: Model ${index}`,
        modelId: `vendor-${index}/model-${index}`,
      })),
    ];
    render(list, "openrouter::anthropic/claude-opus-5.5");
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());

    // Top level shows direct Anthropic model + collapsed router rows, not OpenRouter/Concentrate models.
    expect(options().map((option) => option.getAttribute("aria-label"))).toEqual([
      "Claude Sonnet 4.5 (Anthropic)",
      "OpenRouter, Claude Opus 5.5",
      "Concentrate AI",
    ]);

    // Search at root immediately finds router models without drilling in.
    search("deepseek");
    expect(options().map((option) => option.textContent)).toEqual(["DeepSeek V4.1 Flash"]);
    search("");

    // Clicking OpenRouter drills into its vendors.
    act(() =>
      (
        options().find((o) => o.getAttribute("aria-label")?.startsWith("OpenRouter")) as HTMLElement
      ).click(),
    );
    expect(options().map((option) => option.getAttribute("aria-label"))).toContain(
      "Anthropic, Claude Opus 5.5",
    );
    expect(options().map((option) => option.getAttribute("aria-label"))).toContain("DeepSeek");

    // Clicking Anthropic drills into Anthropic's OpenRouter models and lets the user pick one.
    act(() =>
      (
        options().find((o) => o.getAttribute("aria-label")?.startsWith("Anthropic")) as HTMLElement
      ).click(),
    );
    expect(options().map((option) => option.textContent)).toEqual(["Claude Opus 5.5"]);

    // Back button steps up to OpenRouter, then root.
    act(() =>
      document.querySelector<HTMLButtonElement>("button:has(svg.lucide-chevron-left)")!.click(),
    );
    expect(options().map((option) => option.getAttribute("aria-label"))).toContain("DeepSeek");
    act(() =>
      document.querySelector<HTMLButtonElement>("button:has(svg.lucide-chevron-left)")!.click(),
    );
    expect(options().map((option) => option.getAttribute("aria-label"))).toContain(
      "Concentrate AI",
    );

    // Drilling into Concentrate AI shows its vendors (OpenAI, Google).
    act(() =>
      (
        options().find((o) => o.getAttribute("aria-label") === "Concentrate AI") as HTMLElement
      ).click(),
    );
    expect(options().map((option) => option.getAttribute("aria-label"))).toEqual([
      "OpenAI",
      "Google",
    ]);
    act(() =>
      (options().find((o) => o.getAttribute("aria-label") === "Google") as HTMLElement).click(),
    );
    expect(options().map((option) => option.textContent)).toEqual(["gemini-4-neon"]);
    act(() => (options()[0] as HTMLElement).click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("openai-compatible::google/gemini-4-neon");
  });

  it("says when nothing matches", () => {
    render(choices(11), "");
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());
    search("no such model");
    expect(options()).toHaveLength(0);
    expect(document.querySelector("[cmdk-group-heading]")).toBeNull();
    expect(document.body.textContent).toContain("No matching models");
  });

  it("lets the popup flip vertically without switching axes", () => {
    render(choices(11), "");
    act(() => container.querySelector<HTMLButtonElement>("button#model")!.click());
    expect(popoverProps.mock.lastCall?.[0]).toMatchObject({
      side: "bottom",
      align: "start",
      collisionAvoidance: { side: "flip", align: "shift", fallbackAxisSide: "none" },
    });
  });
});
