// @vitest-environment ctrl-dom

import type { TaughtSkill } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { SkillDraftCard } from "./SkillDraftCard";
import { TeachCaptureOverlay } from "./TeachCaptureOverlay";
import { TeachComputerOverlayControl } from "./TeachComputerOverlay";
import { TeachRecordingChrome } from "./TeachRecordingChrome";

/** Each request as `[procedure, the Space its header names]`. */
let sent: Array<[string, string | null]>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Another tab has moved to Space Y since this one opened a chat in Space X.
  localStorage.setItem("rakazo:space-id", "space-y");
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request, init?: RequestInit) => {
      const procedure = new URL(request.url).pathname.slice("/rpc/".length);
      sent.push([
        procedure,
        new Headers(init?.headers ?? request.headers).get("x-rakazo-space-id"),
      ]);
      return Response.json({ json: procedure === "skills/list" ? [] : { ok: true } });
    }),
  );
});

afterEach(() => {
  localStorage.clear();
});

/** Renders in the Space X that this tab's chat is open in. */
async function mount(node: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<SpaceRpcProvider spaceId="space-x">{node}</SpaceRpcProvider>));
  return {
    host,
    async cleanup() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function buttonNamed(host: HTMLElement, label: string) {
  const found = [...host.querySelectorAll("button")].find((button) => button.textContent === label);
  if (!found) throw new Error(`no button named ${label}`);
  return found;
}

const draft = {
  kind: "skill_draft" as const,
  skillId: "skill-1",
  name: "Triage inbox",
  goal: "Sort the inbox",
  playbook: {
    whenToUse: "When new mail arrives",
    inputs: ["mail"],
    steps: ["Open the inbox", "Read new mail"],
    howToCheck: "Count the sorted mail",
    whatToReturn: "A summary",
    approvalBoundaries: "Ask before sending",
    failureHandling: "Stop and report",
  },
  status: "draft" as const,
};

const recording = {
  id: "skill-1",
  botId: "bot",
  name: "Export",
  goal: "Export weekly CRM list",
  status: "recording",
  recording: { events: [], snapshots: [] },
  startedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:10:00.000Z",
} as unknown as TaughtSkill;

it.each([
  { button: "Save skill", request: "skills/save" },
  { button: "Try it", request: "skills/testRun" },
])("sends $button for a skill draft in the Space of its chat", async ({ button, request }) => {
  const view = await mount(
    <SkillDraftCard
      block={draft}
      onRefresh={async () => undefined}
      onAddRoutine={() => undefined}
    />,
  );
  try {
    await act(async () => buttonNamed(view.host, button).click());
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual([
      ["skills/updateDraft", "space-x"],
      [request, "space-x"],
    ]);
  } finally {
    await view.cleanup();
  }
});

it("checks for a running recording in the Space of its chat", async () => {
  const view = await mount(
    <TeachComputerOverlayControl botId="bot" computer={null} onRefresh={async () => undefined} />,
  );
  try {
    await vi.waitFor(() => expect(sent).toEqual([["skills/list", "space-x"]]));
  } finally {
    await view.cleanup();
  }
});

it("records the keys of a demonstration in the Space of its chat", async () => {
  const view = await mount(<TeachCaptureOverlay botId="bot" skill={recording} enabled />);
  try {
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => expect(sent).toEqual([["computer/input", "space-x"]]));
  } finally {
    await view.cleanup();
  }
});

it("sends protected input in the Space of its chat", async () => {
  const view = await mount(
    <TeachRecordingChrome recording={recording} botId="bot" onStop={() => undefined} />,
  );
  try {
    const field = view.host.querySelector<HTMLInputElement>(
      '[data-testid="teach-protected-input"] input',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "pw-fixture",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // The hidden field brings its own show-password button, so name the one that submits.
    await act(async () =>
      view.host
        .querySelector<HTMLButtonElement>(
          '[data-testid="teach-protected-input"] button[type="submit"]',
        )!
        .click(),
    );
    await vi.waitFor(() => expect(sent).toEqual([["computer/input", "space-x"]]));
  } finally {
    await view.cleanup();
  }
});
