// @vitest-environment ctrl-dom

import type { Messages } from "@lingui/core";
import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { messages as frenchMessages } from "@rakazo/i18n/locales/fr/messages.po";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BotCreatePicker } from "./bot-picker";

vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    BotAvatar: () => null,
    Command: Container,
    CommandEmpty: Container,
    CommandGroup: Container,
    CommandList: Container,
    CommandSeparator: () => null,
    ListSearchInput: ({
      query,
      setQuery,
      label,
      placeholder,
    }: {
      query: string;
      setQuery: (value: string) => void;
      label: string;
      placeholder: string;
    }) => (
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label={label}
        placeholder={placeholder}
      />
    ),
    CommandItem: ({
      children,
      onSelect,
      "data-testid": testId,
    }: {
      children: ReactNode;
      onSelect: () => void;
      "data-testid": string;
    }) => (
      <div
        role="option"
        aria-selected={false}
        tabIndex={0}
        data-testid={testId}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSelect();
        }}
      >
        {children}
      </div>
    ),
  };
});

vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

it("matches the French New bot label without losing English aliases or bot search", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "fr", messages: frenchMessages as Messages });
  const bots = [{ id: "research", name: "Research helper", color: "blue" }] as Bot[];
  const onCreateBot = vi.fn();
  const onImportAgent = vi.fn();
  const onCreateSection = vi.fn();
  const onOpenBot = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <BotCreatePicker
          bots={bots}
          onCreateBot={onCreateBot}
          onImportAgent={onImportAgent}
          onOpenBot={onOpenBot}
          onCreateGroup={vi.fn()}
          onCreateSection={onCreateSection}
          onCreateSpace={vi.fn()}
        />,
      ),
    );

    const input = container.querySelector("input")!;
    const row = (testId: string) =>
      container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const search = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

    expect(row("create-new-bot")?.textContent).toBe("Nouveau bot");
    for (const query of ["Nouveau bot", "  NOUVEAU ", "bot nouveau", "new bot", "bot new"]) {
      await search(query);
      expect(row("create-new-bot")?.textContent).toBe("Nouveau bot");
    }
    await act(async () => row("create-new-bot")!.click());
    expect(onCreateBot).toHaveBeenCalledOnce();

    await act(async () => row("create-new-section")!.click());
    expect(onCreateSection).toHaveBeenCalledOnce();

    await search("import");
    expect(row("create-new-bot")).toBeNull();
    await act(async () => row("create-import-agent")!.click());
    expect(onImportAgent).toHaveBeenCalledOnce();

    await search("research");
    expect(row("create-new-bot")).toBeNull();
    expect(row("create-import-agent")).toBeNull();
    expect(row("picker-bot-research")?.textContent).toBe("Research helper");
    await act(async () => row("picker-bot-research")!.click());
    expect(onOpenBot).toHaveBeenCalledWith("research");

    await search("unrelated");
    expect(row("create-new-bot")).toBeNull();
    expect(row("picker-bot-research")).toBeNull();
    expect(row("create-new-group")).not.toBeNull();
    expect(row("create-new-space")).not.toBeNull();
    expect(onCreateBot).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    i18n.loadAndActivate({ locale: "en", messages: {} });
    vi.unstubAllGlobals();
  }
});
