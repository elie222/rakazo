// @vitest-environment jsdom

import type { Bot } from "@autobots/contracts";
import { BOT_COLORS } from "@autobots/contracts";
import type * as UiWeb from "@autobots/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const writeText = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@autobots/ui-web", async (importOriginal) => {
  const { useCopyText } = await importOriginal<typeof UiWeb>();
  const Plain = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    useCopyText,
    BotAvatar: () => null,
    Input: (props: Record<string, unknown>) => <input {...props} />,
    GroupAvatar: () => null,
    Button: ({
      variant: _v,
      size: _s,
      ...props
    }: ComponentProps<"button"> & Record<string, unknown>) => <button type="button" {...props} />,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: Plain,
    DialogHeader: Plain,
    DialogTitle: Plain,
  };
});
vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { ChatHeader } from "./chat-header";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  writeText.mockClear();
  delete window.autobotsDesktop;
  vi.unstubAllGlobals();
});

function renderHeader({ inGroup = false } = {}) {
  act(() =>
    root.render(
      <ChatHeader
        inGroup={inGroup}
        active={
          inGroup ? undefined : ({ id: "bot-1", name: "Helper", color: BOT_COLORS[0] } as Bot)
        }
        activeGroup={undefined}
        activeSnapshot={null}
        phoneCallsEnabled={false}
        voiceReady={false}
        inCall={false}
        panelOpen={false}
        onOpenNavigation={() => undefined}
        onTogglePanel={() => undefined}
        onCall={() => undefined}
      />,
    ),
  );
}

const _gift = () => container.querySelector<HTMLButtonElement>('[aria-label="Invite a friend"]');

it("clears the macOS traffic lights beside Open navigation on a narrow desktop window", () => {
  window.autobotsDesktop = { platform: "darwin" } as never;
  renderHeader();
  expect(container.querySelector('[aria-label="Open navigation"]')!.className).toContain(
    "md:hidden",
  );
  const spacer = container.querySelector<HTMLElement>('[aria-hidden="true"].app-drag');
  expect(spacer?.className).toContain("md:hidden");
  expect(spacer?.style.width).toBe("72px");

  delete window.autobotsDesktop;
  renderHeader();
  expect(container.querySelector(".app-drag")).toBeNull();
});
