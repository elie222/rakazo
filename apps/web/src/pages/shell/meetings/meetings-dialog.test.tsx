// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MeetingsDialog from "./meetings-dialog";

const { list, control } = vi.hoisted(() => ({ list: vi.fn(), control: vi.fn() }));
vi.mock("../../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    meetings: {
      list: {
        queryOptions: ({ input }: { input: { botId: string } }) => ({
          queryKey: ["offline-meetings", input.botId],
          queryFn: () => list(input),
        }),
      },
    },
  }),
  useSave: ({
    save,
  }: {
    save: (input: unknown, rpc: { meetings: { control: typeof control } }) => unknown;
  }) => ({
    pending: false,
    error: null,
    reset: vi.fn(),
    run: (input: unknown) => save(input, { meetings: { control } }),
  }),
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      size: _size,
      variant: _variant,
      ...props
    }: ComponentProps<"button"> & {
      size?: string;
      variant?: string;
    }) => <button {...props} />,
    Dialog: Container,
    DialogClose: Container,
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    DropdownMenu: Container,
    DropdownMenuContent: Container,
    DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
      <button type="button" role="menuitem" onClick={onClick}>
        {children}
      </button>
    ),
    DropdownMenuTrigger: ({
      children,
      "aria-label": ariaLabel,
    }: {
      children?: ReactNode;
      "aria-label"?: string;
    }) => (
      <button type="button" aria-label={ariaLabel}>
        {children}
      </button>
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
  };
});
vi.mock("./meeting-calendar", () => ({
  MeetingCalendar: () => null,
}));
vi.mock("./meeting-transcript", () => ({
  MeetingTranscript: ({ id }: { id: string }) => <output data-testid="transcript-id">{id}</output>,
}));

const firstTime = Date.parse("2026-11-18T12:00:00.000Z");
const secondTime = Date.parse("2026-11-19T18:00:00.000Z");
const meetings = [
  {
    id: "first",
    platform: "zoom",
    status: "ready",
    transcriptAvailable: true,
    createdAt: firstTime,
  },
  {
    id: "second",
    platform: "zoom",
    status: "ready",
    transcriptAvailable: true,
    createdAt: secondTime,
  },
  {
    id: "no-transcript",
    platform: "google_meet",
    status: "ended",
    transcriptAvailable: false,
    createdAt: secondTime,
  },
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  notifyManager.setScheduler((callback) => callback());
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  list.mockResolvedValue({ enabled: false, meetings });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  i18n.activate("en");
});

it.each(["en", "fr"])("names transcripts using their platform and %s row date", async (locale) => {
  i18n.load(locale, {});
  i18n.activate(locale);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MeetingsDialog botId="offline-bot" showCalendar={false} onClose={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);

  const rows = [...host.querySelectorAll("li")];
  const buttons = rows.map((row) => row.querySelector("button"));
  expect(rows).toHaveLength(3);
  expect(buttons.map((button) => button?.textContent ?? null)).toEqual([
    "View transcript",
    "View transcript",
    null,
  ]);
  const times = [firstTime, secondTime].map((ms) =>
    new Date(ms).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
  );
  expect(rows[0]?.textContent).toContain(times[0]);
  expect(rows[1]?.textContent).toContain(times[1]);
  expect(buttons.map((button) => button?.getAttribute("aria-label") ?? null)).toEqual([
    `View transcript: Zoom, ${times[0]}`,
    `View transcript: Zoom, ${times[1]}`,
    null,
  ]);

  await act(async () => buttons[1]?.click());
  expect(host.querySelector('[data-testid="transcript-id"]')?.textContent).toBe("second");
  expect(list).toHaveBeenCalledExactlyOnceWith({ botId: "offline-bot" });
});

it("shows Muted and per-row Grok meeting controls without Enable interactivity on live calls", async () => {
  control.mockResolvedValue({
    safety: {
      muted: true,
      cameraOff: false,
      awaitingTrustConfirmation: false,
      initiatedByRoutine: false,
    },
    requiresRejoin: false,
  });
  list.mockResolvedValue({
    enabled: true,
    meetings: [
      {
        id: "safe-call",
        platform: "google_meet",
        status: "joined",
        transcriptAvailable: false,
        createdAt: firstTime,
        safety: {
          muted: true,
          cameraOff: true,
          awaitingTrustConfirmation: true,
          initiatedByRoutine: false,
        },
      },
      {
        id: "live-call",
        platform: "zoom",
        status: "joined",
        transcriptAvailable: false,
        createdAt: secondTime,
        safety: {
          muted: false,
          cameraOff: false,
          awaitingTrustConfirmation: false,
          initiatedByRoutine: false,
        },
      },
    ],
  });

  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MeetingsDialog botId="bot-1" showCalendar={false} onClose={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);

  expect(host.textContent).toContain("Muted, Camera off, Trust check needed");
  expect(host.textContent).not.toContain("Enable interactivity");

  const items = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  await act(async () => items.find((b) => b.textContent === "Disable interactivity")?.click());
  expect(control).toHaveBeenCalledWith({ id: "live-call", action: "disableInteractivity" });
  await act(async () => items.find((b) => b.textContent === "Turn Off Camera")?.click());
  expect(control).toHaveBeenCalledWith({ id: "live-call", action: "turnOffCamera" });
  await act(async () => items.find((b) => b.textContent === "Trust meeting")?.click());
  expect(control).toHaveBeenCalledWith({ id: "safe-call", action: "confirmTrust" });
});
