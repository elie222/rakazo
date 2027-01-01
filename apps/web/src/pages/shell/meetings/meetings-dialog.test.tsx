// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { useScopedSave } from "@rakazo/chat-ui/scoped-save";
import { flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MeetingsDialog from "./meetings-dialog";

const bot = {
  id: "offline-bot",
  name: "Notes",
  spaceId: "space",
  threadId: "current",
  conversationMode: "shared",
} as const;
const { list, join, leave } = vi.hoisted(() => ({ list: vi.fn(), join: vi.fn(), leave: vi.fn() }));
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
    onSaved,
  }: {
    save: (
      value: string,
      rpc: { meetings: { join: typeof join; leave: typeof leave } },
    ) => Promise<unknown>;
    onSaved?: () => void;
  }) =>
    useScopedSave({
      scopeNow: () => ({ key: "space" }),
      save: (value: string) => save(value, { meetings: { join, leave } }),
      onSaved,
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
    SectionHeading: Container,
    DialogClose: Container,
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  };
});
vi.mock("./meeting-calendar", () => ({
  MeetingCalendar: () => <div data-testid="calendar" />,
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

it.each(["provider", "space"])(
  "explains missing %s setup alongside local recording",
  async (setupRequired) => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("indexedDB", {});
    vi.stubGlobal("navigator", {
      locks: { request: vi.fn() },
      mediaDevices: { getUserMedia: vi.fn() },
    });
    list.mockResolvedValue({ enabled: false, setupRequired, meetings: [] });
    i18n.load("en", {});
    i18n.activate("en");
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MeetingsDialog
            bot={bot}
            showCalendar={false}
            onToggleCalendar={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    await act(flush);
    expect(host.textContent).toContain("Record in-person meeting");
    expect(host.textContent).toContain(
      setupRequired === "space" ? "enable this Space" : "Google Meet",
    );
    expect(host.querySelector("a")?.href).toContain("self-host-meetings/#configure-a-deployment");
    expect(host.querySelector('a[href$="#schedule-calendar-meetings"]')).not.toBeNull();
    expect(host.querySelector("#meeting-link")).toBeNull();
  },
);

it.each(["en", "fr"])("names transcripts using their platform and %s row date", async (locale) => {
  i18n.load(locale, {});
  i18n.activate(locale);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MeetingsDialog
          bot={bot}
          showCalendar={false}
          onToggleCalendar={vi.fn()}
          onClose={vi.fn()}
        />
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

async function enterLink() {
  i18n.load("en", {});
  i18n.activate("en");
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MeetingsDialog
          bot={bot}
          showCalendar={false}
          onToggleCalendar={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  const field = host.querySelector<HTMLInputElement>("#meeting-link")!;
  expect(field.hasAttribute("aria-describedby")).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "https://meet.google.com/abc-defg-hij",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("discloses transcript sharing when a link is entered", async () => {
  list.mockResolvedValue({ enabled: true, meetings: [] });
  const field = await enterLink();
  expect(field.getAttribute("aria-describedby")).toBe("meeting-capture-notice");
  expect(host.querySelector("#meeting-capture-notice")?.textContent).toContain("transcript");
});

it("shows a leave failure after a failed join and clears it on join retry", async () => {
  list.mockResolvedValue({
    enabled: true,
    meetings: [{ ...meetings[0], status: "joined", transcriptAvailable: false }],
  });
  join.mockRejectedValueOnce(new Error("Cannot join this meeting")).mockResolvedValueOnce({});
  leave.mockRejectedValueOnce(new Error("Cannot leave this meeting"));
  const field = await enterLink();
  const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const exit = host.querySelector<HTMLButtonElement>("li button")!;
  const alert = () => host.querySelector('[role="alert"]')?.textContent;
  await act(async () => submit.click());
  expect(alert()).toBe("Cannot join this meeting");
  await act(async () => exit.click());
  expect.soft(alert()).toBe("Cannot leave this meeting");
  await act(async () => submit.click());
  expect(field.value).toBe("");
  expect(alert()).toBeUndefined();
});
