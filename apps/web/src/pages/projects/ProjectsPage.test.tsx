// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type {
  Bot,
  DevProject,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceCapabilities,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  notifications: { subscribe: vi.fn() },
  bots: { list: vi.fn() },
  threads: {
    get: vi.fn(),
    head: vi.fn(),
    subscribe: vi.fn(),
    send: vi.fn(),
    stop: vi.fn(),
    answer: vi.fn(),
    stopHelper: vi.fn(),
  },
  devWorkspace: {
    capabilities: vi.fn(),
    projects: {
      list: vi.fn(),
      create: vi.fn(),
      promotePreference: vi.fn(),
      removePreference: vi.fn(),
    },
    tasks: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
    },
    plans: {
      save: vi.fn(),
      approve: vi.fn(),
    },
    workspace: {
      reconcile: vi.fn(),
      recover: vi.fn(),
    },
    candidates: {
      exportPatch: vi.fn(),
    },
    feedback: {
      submit: vi.fn(),
    },
    checks: {
      run: vi.fn(),
    },
  },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => "space-1",
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("../shell/app-rail", () => ({ useAppRail: () => true }));
vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children?: ReactNode }) => (
    <div data-testid="chat-markdown">{children}</div>
  ),
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    BotAvatar: () => <span data-testid="bot-avatar" />,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div data-testid="dialog">{children}</div> : null,
    DialogContent: Container,
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    OptionSelect: ({
      id,
      value,
      options,
      onValueChange,
      "aria-label": ariaLabel,
    }: {
      id?: string;
      value: string | null;
      options: readonly { value: string; label: string }[];
      onValueChange: (value: string) => void;
      "aria-label"?: string;
    }) => (
      <select
        id={id}
        aria-label={ariaLabel}
        value={value ?? ""}
        onChange={(event) => onValueChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
    Tabs: ({ defaultValue, children }: { defaultValue?: string; children?: ReactNode }) => (
      <div data-testid="tabs" data-default={defaultValue}>
        {children}
      </div>
    ),
    TabsList: Container,
    TabsTrigger: ({ children, value }: { children?: ReactNode; value: string }) => (
      <button type="button" data-tab-trigger={value}>
        {children}
      </button>
    ),
    TabsContent: ({ children, value }: { children?: ReactNode; value: string }) => (
      <div data-tab-content={value}>{children}</div>
    ),
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

import { ProjectsPage } from "./ProjectsPage";

const now = "2026-12-18T00:00:00.000Z";

const sampleBot: Bot = {
  id: "bot-1",
  name: "Engineer Bot",
  description: "Builds software",
  instructions: "Be careful",
  color: "#3b82f6",
  avatarSet: "rakazo",
  avatarUrl: null,
  modelProvider: "openai",
  modelId: "gpt-5",
  thinkingLevel: "medium",
  computerMode: "off",
  computerStatus: null,
  computerProvider: null,
  disabledBuiltinTools: [],
  fleetManagement: false,
  crossSpaceCommunication: false,
  briefUpdates: false,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
  ownerUserId: "user-1",
  ownerName: "Owner",
  canEdit: true,
  isOwner: true,
} as unknown as Bot;

const sampleProject: DevProject = {
  id: "proj-1",
  spaceId: "space-1",
  createdByUserId: "user-1",
  name: "sample-repo",
  repositoryKey: "root0:sample-repo",
  defaultBaseRef: "main",
  defaultBaseCommit: "1111111222222233333334444444555555566666",
  checkCommands: [{ name: "test", command: "node", args: ["--test"] }],
  preferences: [
    {
      id: "pref-1",
      label: "Formatting",
      value: "Use pure functions",
      promotedByUserId: "user-1",
      promotedAt: now,
    },
  ],
  taskCount: 1,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

const sampleTaskSummary: DevTaskSummary = {
  id: "task-1",
  spaceId: "space-1",
  projectId: "proj-1",
  projectName: "sample-repo",
  ownerUserId: "user-1",
  botId: "bot-1",
  bot: {
    id: "bot-1",
    name: "Engineer Bot",
    color: "#3b82f6",
    avatarSet: "rakazo",
    modelProvider: "openai",
    modelId: "gpt-5",
  },
  threadId: "thread-1",
  title: "Add petabyte support",
  status: "review",
  executorKind: "native",
  baseRef: "main",
  baseCommit: "1111111222222233333334444444555555566666",
  workspaceGeneration: 1,
  version: 2,
  activePlanVersion: 1,
  approvedPlanVersion: null,
  approvedWorkspaceGeneration: null,
  activeCandidateId: "cand-1",
  modelProvider: "anthropic",
  modelId: "claude-sonnet-4-6",
  thinkingLevel: "high",
  interruptionReason: null,
  hasPendingApproval: false,
  latestCheckStatus: "passed",
  changedFileCount: 1,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

const samplePatch = [
  "diff --git a/src/format.js b/src/format.js",
  "--- a/src/format.js",
  "+++ b/src/format.js",
  "@@ -1,2 +1,3 @@",
  " export function formatBytes(n) {",
  "+  if (n >= 1e15) return '1 PB';",
  "   return n + ' B';",
  " }",
].join("\n");

const sampleCandidate = {
  id: "cand-1",
  taskId: "task-1",
  sequence: 1,
  workspaceGeneration: 1,
  planVersion: 1,
  baseCommit: sampleTaskSummary.baseCommit,
  treeDigest: "digest-1",
  patchText: samplePatch,
  changedFiles: [
    {
      path: "src/format.js",
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      patch: samplePatch,
    },
  ],
  summary: "Add PB branch",
  operationKey: "op-1",
  artifactId: null,
  createdAt: now,
};

const sampleTaskDetail: DevTaskDetail = {
  ...sampleTaskSummary,
  project: sampleProject,
  taskPreferences: [],
  pinnedSkills: [],
  effectiveModel: {
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    source: "task_override",
  },
  plans: [
    {
      id: "plan-1",
      taskId: "task-1",
      version: 1,
      workspaceGeneration: 1,
      baseCommit: sampleTaskSummary.baseCommit,
      summary: "Add PB formatting branch and unit test",
      planSteps: [{ id: "step-1", title: "Update src/format.js" }],
      writeScope: ["src/format.js"],
      namedChecks: ["test"],
      status: "draft",
      createdByActor: "bot",
      approvedByUserId: null,
      approvedAt: null,
      createdAt: now,
    },
  ],
  grants: [],
  activeCandidate: sampleCandidate,
  candidates: [sampleCandidate],
  feedback: [],
  checks: [
    {
      id: "check-1",
      taskId: "task-1",
      candidateId: "cand-1",
      workspaceGeneration: 1,
      checkName: "test",
      commandSummary: "node --test",
      operationKey: "chk-1",
      status: "passed",
      exitCode: 0,
      output: "ok 1 - formatBytes PB",
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    },
  ],
  reconciliation: {
    workspaceExists: true,
    driftDetected: false,
    interrupted: false,
    currentTreeDigest: "digest-1",
    expectedTreeDigest: "digest-1",
    interruptionReason: null,
    reconciledAt: now,
  },
};

const sampleCapabilities: DevWorkspaceCapabilities = {
  enabled: true,
  spaceAllowed: true,
  workspaceConfigured: true,
  authorizedRepositories: [
    {
      repositoryKey: "root0:sample-repo",
      displayName: "sample-repo",
      defaultBaseRef: "main",
      defaultBaseCommit: sampleProject.defaultBaseCommit,
      detectedChecks: [{ name: "test", command: "node", args: ["--test"] }],
    },
  ],
};

const sampleSnapshot: ThreadSnapshot = {
  threadId: "thread-1",
  botId: "bot-1",
  groupId: null,
  messages: [
    {
      id: "msg-1",
      role: "assistant",
      createdAt: now,
      runId: "run-1",
      blocks: [{ kind: "text", text: "Drafted plan v1 for petabyte formatting." }],
    },
  ],
  activeRun: null,
  pendingApproval: null,
} as unknown as ThreadSnapshot;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await flush();
    });
  }
}

function neverEndingAsyncIterable() {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<never>>(() => {}),
        return: async () => ({ done: true as const, value: undefined }),
      };
    },
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18n.load("en", {});
  i18n.activate("en");
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  api.notifications.subscribe.mockResolvedValue(neverEndingAsyncIterable());
  api.threads.subscribe.mockResolvedValue(neverEndingAsyncIterable());
  api.bots.list.mockResolvedValue([sampleBot]);
  api.devWorkspace.capabilities.mockResolvedValue(sampleCapabilities);
  api.devWorkspace.projects.list.mockResolvedValue([sampleProject]);
  api.devWorkspace.tasks.list.mockResolvedValue([sampleTaskSummary]);
  api.devWorkspace.tasks.get.mockResolvedValue(sampleTaskDetail);
  api.threads.get.mockResolvedValue(sampleSnapshot);
  api.threads.head.mockResolvedValue({ cursor: "cursor-1" });
  api.threads.send.mockResolvedValue({ runId: "run-2", messageId: "msg-2" });
  api.devWorkspace.plans.approve.mockResolvedValue({
    plan: { ...sampleTaskDetail.plans[0], status: "approved" },
    grant: { id: "grant-1" },
  });
  api.devWorkspace.feedback.submit.mockResolvedValue({ id: "fb-1" });
  api.devWorkspace.checks.run.mockResolvedValue(sampleTaskDetail.checks[0]);
  api.devWorkspace.workspace.recover.mockResolvedValue(sampleTaskDetail);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  host.remove();
});

async function renderPage(initialEntry = "/app/projects/proj-1/tasks/task-1") {
  await act(async () => {
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/app/projects" element={<ProjectsPage />} />
              <Route path="/app/projects/:projectId" element={<ProjectsPage />} />
              <Route path="/app/projects/:projectId/tasks/:taskId" element={<ProjectsPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  await settle();
}

async function clickButton(label: string) {
  const button = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => button.click());
  await settle();
}

async function enterText(selector: string, text: string) {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!field) throw new Error(`Missing field ${selector}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

describe("Task navigation", () => {
  it("keeps the title and initial instructions while creating a task", async () => {
    api.devWorkspace.tasks.create.mockResolvedValue(sampleTaskDetail);
    await renderPage();
    await clickButton("New task");
    const title = await enterText("#dev-task-title", "Format counts");
    const prompt = await enterText("#dev-task-prompt", "Inspect the count formatter");
    expect(title.value).toBe("Format counts");
    expect(prompt.value).toBe("Inspect the count formatter");
    await clickButton("Create task");
    expect(api.devWorkspace.tasks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Format counts",
        initialPrompt: "Inspect the count formatter",
        botId: sampleBot.id,
        projectId: sampleProject.id,
      }),
    );
  });

  it("keeps unsent drafts with the original task across cached task switches", async () => {
    const second = {
      ...sampleTaskDetail,
      id: "task-2",
      threadId: "thread-2",
      title: "Format counts",
    };
    api.devWorkspace.tasks.list.mockResolvedValue([sampleTaskSummary, second]);
    api.devWorkspace.tasks.get.mockImplementation(({ taskId }) =>
      Promise.resolve(taskId === second.id ? second : sampleTaskDetail),
    );
    await renderPage();
    await clickButton(second.title);
    await clickButton(sampleTaskSummary.title);
    await enterText("textarea[aria-label^='Message for']", "Only for petabytes");
    await clickButton(second.title);
    const composer = () =>
      host.querySelector<HTMLTextAreaElement>("textarea[aria-label^='Message for']");
    expect(composer()?.getAttribute("aria-label")).toContain(second.title);
    expect(composer()?.value).toBe("");
    await clickButton(sampleTaskSummary.title);
    expect(composer()?.value).toBe("Only for petabytes");
  });

  it("does not show a different task when opening a stale link", async () => {
    await renderPage("/app/projects/proj-1/tasks/archived-task");
    expect(api.threads.get).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Task unavailable");
  });
});

describe("ProjectsPage", () => {
  it("renders task thread, plan approval, diff line feedback, and named check execution", async () => {
    await renderPage();

    expect(host.textContent).toContain("Add petabyte support");
    expect(host.textContent).toContain("Drafted plan v1 for petabyte formatting.");
    expect(host.textContent).toContain("Add PB formatting branch and unit test");
    expect(host.textContent).toContain("src/format.js");
    expect(host.textContent).toContain("ok 1 - formatBytes PB");

    const approveButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Approve plan"),
    )!;
    expect(approveButton).toBeTruthy();
    await act(async () => approveButton.click());
    await settle();
    expect(api.devWorkspace.plans.approve).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
      }),
    );

    const addedLineButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("if (n >= 1e15) return '1 PB';"),
    )!;
    expect(addedLineButton).toBeTruthy();
    await act(async () => addedLineButton.click());
    await settle();
    const feedbackInput = host.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder*="Request a change on this line"]',
    )!;
    expect(feedbackInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(feedbackInput, "Use exact binary divisor 1024 ** 5.");
      feedbackInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendFeedbackButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Send feedback"),
    )!;
    await act(async () => sendFeedbackButton.click());
    await settle();
    expect(api.devWorkspace.feedback.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        candidateId: "cand-1",
        path: "src/format.js",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        comment: "Use exact binary divisor 1024 ** 5.",
        sendToThread: true,
      }),
    );

    const runCheckButton = [...host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Run",
    )!;
    await act(async () => runCheckButton.click());
    await settle();
    expect(api.devWorkspace.checks.run).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        candidateId: "cand-1",
        checkName: "test",
      }),
    );
  });

  it("shows drift recovery controls and invokes capture_drift when workspace diverges", async () => {
    api.devWorkspace.tasks.get.mockResolvedValue({
      ...sampleTaskDetail,
      status: "drifted",
      reconciliation: {
        workspaceExists: true,
        driftDetected: true,
        interrupted: false,
        currentTreeDigest: "digest-external",
        expectedTreeDigest: "digest-1",
        interruptionReason: null,
        reconciledAt: now,
      },
    });

    await renderPage();

    expect(host.textContent).toContain("Workspace files diverged from the saved candidate");
    const captureButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Capture drift as candidate"),
    )!;
    expect(captureButton).toBeTruthy();
    await act(async () => captureButton.click());
    await settle();
    expect(api.devWorkspace.workspace.recover).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        action: "capture_drift",
      }),
    );
  });

  it("opens an authorized repository project via OpenProjectDialog", async () => {
    api.devWorkspace.projects.list.mockResolvedValue([]);
    api.devWorkspace.tasks.list.mockResolvedValue([]);
    api.devWorkspace.projects.create.mockResolvedValue(sampleProject);

    await renderPage("/app/projects");
    expect(host.textContent).toContain("Open an authorized project");

    const openButtons = [...host.querySelectorAll("button")].filter((button) =>
      button.textContent?.includes("Open project"),
    );
    await act(async () => openButtons[0]!.click());
    await settle();

    const dialog = host.querySelector('[data-testid="dialog"]')!;
    expect(dialog).toBeTruthy();
    const submitButton = [...dialog.querySelectorAll("button")].find(
      (button) => button.getAttribute("type") === "submit",
    )!;
    await act(async () => submitButton.click());
    await settle();
    expect(api.devWorkspace.projects.create).toHaveBeenCalledWith({
      name: "sample-repo",
      repositoryKey: "root0:sample-repo",
      defaultBaseRef: "main",
    });
  });
});
