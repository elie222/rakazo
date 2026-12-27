// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Routine } from "@rakazo/contracts";
import { ONCE_ROUTINE_CRON } from "@rakazo/core";
import { QueryClient } from "@tanstack/react-query";
import { act, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spaceQueries } from "../../lib/query/query";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import type { RoutineDraftState } from "../../lib/routines/routine-draft";
import {
  draftStateFromRoutine,
  emptyRoutineDraftState,
  watchFromDraft,
} from "../../lib/routines/routine-draft";
import { RoutineEditor } from "./RoutineEditor";

// The test alias for the macro package has no Trans, so it renders its children as the web build does.
vi.mock("./routine-editor/model-settings", () => ({ RoutineModelSettings: () => null }));
vi.mock("./RoutineRunHistory", () => ({ RoutineRunHistory: () => null }));
vi.mock("../../lib/query/rpc", () => {
  const rpc = new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(async () => null) }) });
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

const routine = {
  id: "routine-1",
  botId: "bot-1",
  name: "Daily",
  prompt: "Summarize",
  crons: ["0 9 * * *"],
  timezone: "UTC",
  active: true,
  notify: true,
  inChat: false,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  eventFilters: {},
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  watch: null,
  watchState: null,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  editable: true,
} as unknown as Routine;

const onBack = vi.fn();
const onClose = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let latestDraft: RoutineDraftState;

function Harness({ editing }: { editing: Routine | null }) {
  const [draft, setDraft] = useState(
    editing ? draftStateFromRoutine(editing) : emptyRoutineDraftState(),
  );
  latestDraft = draft;
  const noop = vi.fn();
  return (
    <RoutineEditor
      bot={{ id: "bot-1", name: "Bot" }}
      draft={draft}
      onChange={setDraft}
      editing={editing}
      timezone="UTC"
      webhook={{ path: "/hook", secret: null, configured: false }}
      githubPath="/github"
      messageProviders={[]}
      saving={false}
      running={false}
      error={null}
      onBack={onBack}
      onClose={onClose}
      onSave={noop}
      onSetActive={noop}
      onCopy={noop}
      onTestRun={noop}
      onDelete={noop}
      onEnsureWebhook={async () => {}}
      onRotateWebhook={async () => {}}
      onRevealWebhook={async () => {}}
      onHideWebhook={noop}
    />
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function render(editing: Routine | null) {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <Harness editing={editing} />
      </I18nProvider>,
    ),
  );
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  ) as HTMLButtonElement;

async function typeName(value: string) {
  const input = host.querySelector("input[type=text], input:not([type])") as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("asks before closing a draft with typed work and keeps it on Cancel", async () => {
  await render(null);
  await typeName("Morning digest");
  await act(async () => button("Close").click());
  expect(onClose).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Discard unsaved changes?");

  await act(async () => button("Cancel").click());
  expect(onClose).not.toHaveBeenCalled();
  expect(latestDraft.name).toBe("Morning digest");
});

it("goes back after Discard is confirmed", async () => {
  await render(null);
  await typeName("Morning digest");
  await act(async () => button("Back").click());
  expect(onBack).not.toHaveBeenCalled();
  await act(async () => button("Discard").click());
  expect(onBack).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it("closes at once when nothing was changed", async () => {
  await render(null);
  await act(async () => button("Close").click());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("Discard unsaved changes?");
});

it("treats edits to a saved routine as unsaved until they match it again", async () => {
  await render(routine);
  await act(async () => button("Back").click());
  expect(onBack).toHaveBeenCalledTimes(1);

  await typeName("Weekly");
  await act(async () => button("Close").click());
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => button("Cancel").click());

  await typeName("Daily");
  await act(async () => button("Close").click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("counts an edited run time of a one-time routine as unsaved", async () => {
  const oneShot = {
    ...routine,
    crons: [ONCE_ROUTINE_CRON],
    nextRunAt: null,
    lastRunAt: null,
  } as Routine;
  await render(oneShot);
  expect(latestDraft.runAtLocal).not.toBe("");
  await act(async () => button("Back").click());
  expect(onBack).toHaveBeenCalledTimes(1);

  const input = host.querySelector("input[type=datetime-local]") as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "2031-05-06T07:08");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Close").click());
  expect(onClose).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Discard unsaved changes?");
});

it("keeps a run time edited while saving a one-time routine as unsaved", async () => {
  const oneShot = { ...routine, crons: [ONCE_ROUTINE_CRON] } as Routine;
  await render(oneShot);
  const input = host.querySelector("input[type=datetime-local]") as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "2031-05-06T07:08");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The save finishes and arms the routine, keeping the edit made while it was in flight.
  await render({ ...oneShot, nextRunAt: "2031-01-01T00:00:00.000Z" } as Routine);
  await act(async () => button("Close").click());
  expect(onClose).not.toHaveBeenCalled();
});

it("offers an end date only on a repeating routine and removes it with its button", async () => {
  await render({ ...routine, endsAt: "2031-11-30T23:59:59.999Z" } as Routine);
  const input = host.querySelector("input[type=date]") as HTMLInputElement;
  expect(input.value).toBe("2031-11-30");
  await act(async () => button("Remove end date").click());
  expect(latestDraft.endsOn).toBe("");

  await act(async () => root.unmount());
  root = createRoot(host, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  await render({ ...routine, crons: [ONCE_ROUTINE_CRON] } as Routine);
  expect(host.querySelector("input[type=date]")).toBeNull();
});

it("offers no end date on a routine a webhook starts", async () => {
  await render({ ...routine, webhookEnabled: true } as Routine);
  expect(host.querySelector("input[type=date]")).toBeNull();
});

it("lets the owner clear arguments saved for an MCP event that stopped accepting them", async () => {
  const botId = routine.botId;
  const serverId = "server-1";
  const name = "build.completed";
  const queries = spaceQueries(null, null).routines;
  root.queryClient.setDefaultOptions({ queries: { staleTime: Infinity, retry: false } });
  root.queryClient.setQueryData(queries.mcpEventServers.queryKey({ input: { botId } }), [
    { id: serverId, name: "Build events" },
  ]);
  root.queryClient.setQueryData(queries.mcpEventTypes.queryKey({ input: { botId, serverId } }), [
    { name, acceptsArguments: false, argumentNames: [], requiredArguments: [] },
  ]);
  await render({
    ...routine,
    watch: {
      kind: "mcp",
      everyMinutes: 5,
      loud: false,
      mcpEvent: { serverId, name, arguments: { project: "example" } },
    },
  });
  await act(async () => button("Edit").click());
  await act(async () => button("Advanced").click());
  const args = host.querySelector<HTMLTextAreaElement>('textarea[id$="-args"]');
  expect(args?.value).toBe('{"project":"example"}');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setValue?.call(args, "");
    args?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(watchFromDraft(latestDraft.watch!)).toHaveProperty("watch.mcpEvent", {
    serverId,
    name,
    arguments: {},
  });
});

it("shows each trigger's words in its own card", async () => {
  await render({
    ...routine,
    messageProvider: "slack",
    webhookEnabled: true,
    eventFilters: { chat: { contains: ["invoice"] } },
  } as Routine);
  const fields = [...document.querySelectorAll<HTMLInputElement>("input[placeholder]")].filter(
    (input) => input.id.endsWith("-contains"),
  );
  expect(fields.map((input) => [input.id.split("-").at(-2), input.value])).toEqual([
    ["webhook", ""],
    ["chat", "invoice"],
  ]);
});

it("lists a trigger's field conditions in its card and removes one", async () => {
  await render({
    ...routine,
    webhookEnabled: true,
    eventFilters: { webhook: { where: { "data.status": ["past_due"] } } },
  } as Routine);
  expect(document.body.textContent).toContain('data.status has "past_due"');
  await act(async () => button(`Remove the condition data.status has "past_due"`).click());
  expect(latestDraft.eventWhere).toEqual({ webhook: {} });
});

it("edits a restock watch's page and variant and shows what its last check saw", async () => {
  await render({
    ...routine,
    watch: {
      kind: "restock",
      url: "https://shop.example.com/item",
      variant: "Blue / M",
      everyMinutes: 15,
      loud: false,
    },
    watchState: {
      checkedAt: "2026-03-01T12:00:00.000Z",
      outcome: "unchanged",
      fingerprint: "f",
      detail: null,
      restock: { availability: "unavailable", lastKnownAvailability: "unavailable", price: "$199" },
    },
  });
  const status = host.querySelector('[data-testid="routine-watch-status"]')?.textContent;
  expect(status).toMatch(/^Last check .+: Out of stock, \$199$/);
  expect(host.textContent).toContain("Variant (optional)");
  expect(host.textContent).not.toContain("Fields to compare");
  expect(watchFromDraft(latestDraft.watch!)).toHaveProperty("watch.variant", "Blue / M");
});

it("selects only other joined groups and requires consent before sending a routine outside its chat", async () => {
  const joined = {
    members: [
      { botId: routine.botId, name: "Bot", color: "#000" },
      { botId: "second", name: "Other", color: "#000" },
    ],
  };
  root.queryClient.setDefaultOptions({ queries: { staleTime: Infinity, retry: false } });
  root.queryClient.setQueryData(
    spaceQueries(null, null).routines.deliveryGroups.queryKey({ input: { botId: routine.botId } }),
    [
      { ...joined, id: "source", threadId: "origin", name: "Source team" },
      { ...joined, id: "other", threadId: "other-chat", name: "Project" },
    ],
  );
  await render({ ...routine, originalThreadId: "origin" });
  const checkboxes = () => [...host.querySelectorAll<HTMLElement>("[role=checkbox]")];
  expect(host.textContent).not.toContain("Source team");
  expect(checkboxes()).toHaveLength(2);
  expect(checkboxes()[0]?.getAttribute("aria-checked")).toBe("true");
  await act(async () => checkboxes()[1]?.click());
  await act(async () => checkboxes()[0]?.click());
  expect(button("Save").disabled).toBe(true);
  expect(button("Run now").disabled).toBe(true);
  expect(latestDraft.resultDelivery).toEqual({ originalChat: false, groupIds: ["other"] });
  await act(async () => checkboxes()[2]?.click());
  expect(button("Save").disabled).toBe(false);
  expect(latestDraft.prompt).toBe(routine.prompt);
});
