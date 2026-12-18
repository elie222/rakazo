// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type {
  Bot,
  DevProject,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceCapabilities,
  ModelCatalogEntry,
  ModelCredential,
  SpacePolicyView,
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
  bots: { list: vi.fn(), update: vi.fn() },
  models: { credentials: vi.fn(), list: vi.fn() },
  spacePolicy: { get: vi.fn() },
  threads: {
    get: vi.fn(),
    head: vi.fn(),
    subscribe: vi.fn(),
    send: vi.fn(),
    stop: vi.fn(),
    retry: vi.fn(),
    answer: vi.fn(),
    answerToolQuestion: vi.fn(),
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
  ChatMarkdown: ({ children, streaming }: { children?: ReactNode; streaming?: boolean }) => (
    <div data-testid={streaming ? "chat-markdown-streaming" : "chat-markdown"}>{children}</div>
  ),
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    BotAvatar: () => <span data-testid="bot-avatar" />,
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
      disabled,
      onValueChange,
      "aria-label": ariaLabel,
    }: {
      id?: string;
      value: string | null;
      options: readonly { value: string; label: string }[];
      disabled?: boolean;
      onValueChange: (value: string) => void;
      "aria-label"?: string;
    }) => (
      <select
        id={id}
        aria-label={ariaLabel}
        disabled={disabled}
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
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

import { writeComposerDraft } from "../../lib/composer/composer-draft";
import { ProjectsPage } from "./ProjectsPage";

const now = "2026-12-18T00:00:00.000Z";

const sampleCatalog: ModelCatalogEntry[] = [
  {
    provider: "openai",
    providerName: "OpenAI",
    id: "gpt-5",
    label: "GPT-5",
    thinking: true,
    thinkingLevels: ["low", "medium", "high"],
  } as unknown as ModelCatalogEntry,
  {
    provider: "anthropic",
    providerName: "Anthropic",
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    thinking: true,
    thinkingLevels: ["low", "medium", "high"],
  } as unknown as ModelCatalogEntry,
];

const sampleCredentials: ModelCredential[] = [
  {
    id: "cred-openai",
    provider: "openai",
    authType: "api_key",
    label: "OpenAI",
  } as unknown as ModelCredential,
  {
    id: "cred-anthropic",
    provider: "anthropic",
    authType: "api_key",
    label: "Anthropic",
  } as unknown as ModelCredential,
];

const openSpacePolicy: SpacePolicyView = {
  model: null,
  membersCreateBots: true,
  allowedTools: null,
  canEdit: true,
};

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

const secondFilePatch = [
  "diff --git a/src/units.js b/src/units.js",
  "--- a/src/units.js",
  "+++ b/src/units.js",
  "@@ -1,2 +1,3 @@",
  " export const UNITS = [",
  "+  'PB',",
  " ];",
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
  cursor: 1,
  olderCursor: null,
  botId: "bot-1",
  messages: [
    {
      id: "msg-1",
      threadId: "thread-1",
      seq: 1,
      role: "assistant",
      createdAt: now,
      runId: "run-1",
      blocks: [{ kind: "text", text: "Drafted plan v1 for petabyte formatting." }],
    },
  ],
  run: null,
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
  writeComposerDraft("devTask:space-1:user-1:thread-1", "");
  writeComposerDraft("devTask:space-1:user-1:thread-2", "");
  writeComposerDraft("devTask:space-1:user-1:thread-fresh", "");
  writeComposerDraft("devTask:space-1:user-1:thread-model", "");
  api.notifications.subscribe.mockResolvedValue(neverEndingAsyncIterable());
  api.threads.subscribe.mockResolvedValue(neverEndingAsyncIterable());
  api.bots.list.mockResolvedValue([sampleBot]);
  api.models.credentials.mockResolvedValue(sampleCredentials);
  api.models.list.mockResolvedValue(sampleCatalog);
  api.spacePolicy.get.mockResolvedValue(openSpacePolicy);
  api.devWorkspace.capabilities.mockResolvedValue(sampleCapabilities);
  api.devWorkspace.projects.list.mockResolvedValue([sampleProject]);
  api.devWorkspace.tasks.list.mockResolvedValue([sampleTaskSummary]);
  api.devWorkspace.tasks.get.mockResolvedValue(sampleTaskDetail);
  api.threads.get.mockResolvedValue(sampleSnapshot);
  api.threads.head.mockResolvedValue({ threadId: "thread-1", cursor: 1 });
  api.threads.send.mockResolvedValue({ runId: "run-2", messageId: "msg-2" });
  api.threads.retry.mockResolvedValue({ runId: "run-retry" });
  api.threads.answer.mockResolvedValue({ ok: true });
  api.threads.answerToolQuestion.mockResolvedValue({ ok: true });
  api.threads.stopHelper.mockResolvedValue({ ok: true });
  let state = sampleTaskDetail;
  api.devWorkspace.plans.approve.mockImplementation(async (input) => {
    const plan = { ...state.plans[0]!, status: "approved" as const };
    const grant = {
      ...input,
      id: `grant-${input.operation}`,
      planRevisionId: plan.id,
      status: "granted" as const,
      grantedAt: now,
      consumedAt: null,
      invalidatedAt: null,
      invalidationReason: null,
    };
    state = {
      ...state,
      plans: [plan],
      grants: [grant, ...state.grants],
      approvedPlanVersion: plan.version,
      approvedWorkspaceGeneration: plan.workspaceGeneration,
    };
    api.devWorkspace.tasks.get.mockResolvedValue(state);
    return { plan, grant };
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
              <Route path="/app" element={<div data-testid="chats-home">Chats home</div>} />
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

async function clickTab(label: string) {
  const tab = [...host.querySelectorAll('[role="tab"]')].find((item) =>
    item.textContent?.includes(label),
  ) as HTMLElement | undefined;
  if (!tab) throw new Error(`Missing tab ${label}`);
  await act(async () => tab.click());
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

async function selectOption(selector: string, value: string) {
  const select = host.querySelector<HTMLSelectElement>(selector);
  if (!select) throw new Error(`Missing select ${selector}`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  return select;
}

describe("Task navigation", () => {
  it("keeps the title and initial instructions while creating a task", async () => {
    api.devWorkspace.tasks.create
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(sampleTaskDetail);
    await renderPage();
    await clickButton("New task");
    const title = await enterText("#dev-task-title", "Format counts");
    const prompt = await enterText("#dev-task-prompt", "Inspect the count formatter");
    expect(title.value).toBe("Format counts");
    expect(prompt.value).toBe("Inspect the count formatter");
    await clickButton("Create task");
    const nonce = api.devWorkspace.tasks.create.mock.calls[0]?.[0].clientNonce;
    expect(nonce).toMatch(/^task:/);
    await clickButton("Create task");
    expect(api.devWorkspace.tasks.create).toHaveBeenNthCalledWith(2, {
      clientNonce: nonce,
      title: "Format counts",
      initialPrompt: "Inspect the count formatter",
      botId: sampleBot.id,
      projectId: sampleProject.id,
    });
    expect(api.bots.update).not.toHaveBeenCalled();
  });

  it("allows an explicit per-task model choice without mutating the bot and respects Space policy", async () => {
    const createdTask: DevTaskDetail = {
      ...sampleTaskDetail,
      id: "task-model",
      threadId: "thread-model",
      title: "Use Claude for refactor",
      modelProvider: "anthropic",
      modelId: "claude-sonnet-4-6",
      effectiveModel: {
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        source: "task_override",
      },
    };
    api.devWorkspace.tasks.create.mockImplementation(async () => {
      api.devWorkspace.tasks.list.mockResolvedValue([createdTask, sampleTaskSummary]);
      api.devWorkspace.tasks.get.mockImplementation(({ taskId }) =>
        Promise.resolve(taskId === createdTask.id ? createdTask : sampleTaskDetail),
      );
      return createdTask;
    });

    await renderPage();
    expect(host.textContent).toContain("Claude Sonnet 4.6");
    expect(host.textContent).not.toContain("anthropic/claude-sonnet-4-6");

    await clickButton("New task");
    const modelSelect = host.querySelector<HTMLSelectElement>("#dev-task-model")!;
    expect(modelSelect.value).toBe("");
    expect(modelSelect.options[0]?.textContent).toContain("Bot default (GPT-5)");
    const claudeOption = [...modelSelect.options].find((option) =>
      option.textContent?.includes("Claude Sonnet 4.6"),
    )!;
    expect(claudeOption).toBeTruthy();

    await selectOption("#dev-task-model", claudeOption.value);
    await enterText("#dev-task-title", "Use Claude for refactor");
    await clickButton("Create task");

    expect(api.devWorkspace.tasks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: sampleProject.id,
        botId: sampleBot.id,
        title: "Use Claude for refactor",
        modelProvider: "anthropic",
        modelId: "claude-sonnet-4-6",
      }),
    );
    expect(api.bots.update).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Task unavailable");

    api.spacePolicy.get.mockResolvedValue({
      ...openSpacePolicy,
      model: { provider: "openai", modelId: "gpt-5" },
    });
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    await clickButton("New task");
    const lockedSelect = host.querySelector<HTMLSelectElement>("#dev-task-model")!;
    expect(lockedSelect.disabled).toBe(true);
    expect(host.textContent).toContain("Locked by Space policy");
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

  it("keeps selected task stable through list reordering and switches narrow panes cleanly", async () => {
    const secondSummary: DevTaskSummary = {
      ...sampleTaskSummary,
      id: "task-2",
      threadId: "thread-2",
      title: "Format counts",
    };
    const secondDetail: DevTaskDetail = {
      ...sampleTaskDetail,
      ...secondSummary,
    };
    let listResult = [sampleTaskSummary, secondSummary];
    api.devWorkspace.tasks.list.mockImplementation(() => Promise.resolve(listResult));
    api.devWorkspace.tasks.get.mockImplementation(({ taskId }) =>
      Promise.resolve(taskId === secondDetail.id ? secondDetail : sampleTaskDetail),
    );

    await renderPage("/app/projects");
    expect(
      host.querySelector("textarea[aria-label^='Message for']")?.getAttribute("aria-label"),
    ).toContain(sampleTaskSummary.title);

    listResult = [secondSummary, sampleTaskSummary];
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    expect(
      host.querySelector("textarea[aria-label^='Message for']")?.getAttribute("aria-label"),
    ).toContain(sampleTaskSummary.title);

    const navigation = host.querySelector('nav[aria-label="Projects navigation"]')!;
    expect(navigation).toBeTruthy();
    const reviewToggle = [...navigation.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Review"),
    )!;
    await act(async () => reviewToggle.click());
    await settle();
    expect(reviewToggle.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-pane="review"]')?.getAttribute("data-pane-active")).toBe(
      "true",
    );
    expect(host.querySelector('[data-pane="chat"]')?.getAttribute("data-pane-active")).toBe(
      "false",
    );

    const backLink = navigation.querySelector<HTMLAnchorElement>('a[aria-label="Back to chats"]')!;
    expect(backLink.getAttribute("href")).toBe("/app");
    await act(async () => backLink.click());
    await settle();
    expect(host.querySelector('[data-testid="chats-home"]')).toBeTruthy();
  });

  it("isolates preferences and tasks across project switches without stale content crossing projects", async () => {
    const secondProject: DevProject = {
      ...sampleProject,
      id: "proj-2",
      name: "second-repo",
      repositoryKey: "root0:second-repo",
      preferences: [],
    };
    const secondProjectTask: DevTaskDetail = {
      ...sampleTaskDetail,
      id: "task-proj-2",
      projectId: "proj-2",
      projectName: "second-repo",
      threadId: "thread-proj-2",
      title: "Second project task",
      project: secondProject,
    };
    api.devWorkspace.projects.list.mockResolvedValue([sampleProject, secondProject]);
    api.devWorkspace.tasks.list.mockImplementation(({ projectId }) =>
      Promise.resolve(projectId === "proj-2" ? [secondProjectTask] : [sampleTaskSummary]),
    );
    api.devWorkspace.tasks.get.mockImplementation(({ taskId }) =>
      Promise.resolve(taskId === secondProjectTask.id ? secondProjectTask : sampleTaskDetail),
    );

    await renderPage("/app/projects/proj-1/tasks/task-1");
    await clickButton("Preferences (1)");
    await enterText('input[aria-label="Preference name"]', "Unsaved rule");

    await selectOption("#active-project-select", "proj-2");
    expect(host.textContent).toContain("Second project task");
    expect(host.textContent).not.toContain("Add petabyte support");
    expect(host.querySelector('input[aria-label="Preference name"]')).toBeNull();
    await clickButton("Preferences");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Preference name"]')?.value).toBe(
      "",
    );
  });

  it("does not show a different task when opening a stale link", async () => {
    await renderPage("/app/projects/proj-1/tasks/archived-task");
    expect(api.threads.get).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Task unavailable");
  });
});

describe("ProjectsPage", () => {
  it("renders task thread, plan approval, diff line feedback, and named check execution across real tabs", async () => {
    await renderPage();

    expect(host.textContent).toContain("Add petabyte support");
    expect(host.textContent).toContain("In review");
    expect(host.textContent).toContain("1 file");
    expect(host.textContent).toContain("Drafted plan v1 for petabyte formatting.");
    expect(host.textContent).toContain("Add PB formatting branch and unit test");

    await clickButton("Approve plan");
    expect(api.devWorkspace.plans.approve).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.write",
        operationKey: "approve:v1:g1:write",
      }),
    );

    await clickButton("Approve checks");
    await clickTab("Changes");
    expect(host.textContent).toContain("src/format.js");
    const addedLineButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("if (n >= 1e15) return '1 PB';"),
    )!;
    expect(addedLineButton).toBeTruthy();
    await act(async () => addedLineButton.click());
    await settle();
    expect(host.textContent).toContain("Added");
    await enterText(
      'textarea[placeholder*="Request a change on this line"]',
      "Use exact binary divisor 1024 ** 5.",
    );
    await clickButton("Send feedback");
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
        clientNonce: expect.stringMatching(/^feedback:/),
      }),
    );

    await clickTab("Checks");
    expect(host.textContent).toContain("ok 1 - formatBytes PB");
    expect(host.textContent).toContain("Passed");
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

  it("handles switching from a saved plan to a fresh task, first plan save, check approval, and continue implementing", async () => {
    const freshTask: DevTaskDetail = {
      ...sampleTaskDetail,
      id: "task-fresh",
      threadId: "thread-fresh",
      title: "Fresh task",
      status: "planning",
      activePlanVersion: 0,
      approvedPlanVersion: null,
      approvedWorkspaceGeneration: null,
      plans: [],
      grants: [],
      activeCandidateId: null,
      activeCandidate: null,
      candidates: [],
      changedFileCount: 0,
      checks: [],
    };
    const savedPlan = {
      id: "plan-fresh-1",
      taskId: freshTask.id,
      version: 1,
      workspaceGeneration: 1,
      baseCommit: freshTask.baseCommit,
      summary: "Implement parser changes",
      planSteps: [{ id: "step-1", title: "Add parser rule" }],
      writeScope: ["src/parser.ts"],
      namedChecks: ["test"],
      status: "draft" as const,
      createdByActor: "user" as const,
      approvedByUserId: null,
      approvedAt: null,
      createdAt: now,
    };
    let freshState = freshTask;
    api.devWorkspace.tasks.list.mockResolvedValue([sampleTaskSummary, freshTask]);
    api.devWorkspace.tasks.get.mockImplementation(({ taskId }) =>
      Promise.resolve(taskId === freshTask.id ? freshState : sampleTaskDetail),
    );
    api.devWorkspace.plans.save.mockImplementation(async () => {
      freshState = {
        ...freshState,
        activePlanVersion: 1,
        plans: [savedPlan],
      };
      return savedPlan;
    });
    api.devWorkspace.plans.approve.mockImplementation(async (input) => {
      const approvedPlan = { ...savedPlan, status: "approved" as const };
      const grant = {
        id: `grant-${input.operation}`,
        taskId: freshTask.id,
        planRevisionId: approvedPlan.id,
        planVersion: 1,
        workspaceGeneration: 1,
        operation: input.operation,
        operationKey: input.operationKey,
        status: "granted" as const,
        grantedAt: now,
        consumedAt: null,
        invalidatedAt: null,
        invalidationReason: null,
      };
      freshState = {
        ...freshState,
        status: "ready",
        approvedPlanVersion: 1,
        approvedWorkspaceGeneration: 1,
        plans: [approvedPlan],
        grants: [grant, ...freshState.grants],
      };
      return { plan: approvedPlan, grant };
    });

    await renderPage();
    expect(host.textContent).toContain("Plan v1");

    await clickButton("Fresh task");
    expect(host.querySelector<HTMLTextAreaElement>("#plan-summary")?.value).toBe("");
    await enterText("#plan-summary", "Implement parser changes");
    await enterText("#plan-steps", "Add parser rule");
    await enterText("#plan-scope", "src/parser.ts");
    await clickButton("Save plan");

    expect(api.devWorkspace.plans.save).toHaveBeenCalledWith({
      taskId: "task-fresh",
      summary: "Implement parser changes",
      planSteps: [{ id: "step-1", title: "Add parser rule" }],
      writeScope: ["src/parser.ts"],
      namedChecks: ["test"],
    });
    expect(host.textContent).toContain("Implement parser changes");

    await clickButton("Approve plan v1");
    await clickButton("Approve checks");
    expect(api.devWorkspace.plans.approve).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-fresh",
        planVersion: 1,
        workspaceGeneration: 1,
        operation: "workspace.check",
        operationKey: "approve:v1:g1:check",
      }),
    );

    api.threads.send.mockRejectedValueOnce(new Error("network drop"));
    await clickButton("Continue implementing");
    const firstSendCall = api.threads.send.mock.calls[0]?.[0];
    expect(firstSendCall).toMatchObject({
      devTaskId: "task-fresh",
      expectedThreadId: "thread-fresh",
    });

    api.threads.send.mockResolvedValueOnce({ runId: "run-impl", messageId: "msg-impl" });
    await clickButton("Continue implementing");
    const retrySendCall = api.threads.send.mock.calls[1]?.[0];
    expect(retrySendCall.clientNonce).toBe(firstSendCall.clientNonce);
  });

  it("keeps operation keys stable over network retries and issues fresh keys for real reruns", async () => {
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
    api.devWorkspace.workspace.recover
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(sampleTaskDetail);

    await renderPage();
    await clickButton("Capture drift as candidate");
    await clickButton("Capture drift as candidate");
    const firstRecoverKey = api.devWorkspace.workspace.recover.mock.calls[0]?.[0].operationKey;
    const retriedRecoverKey = api.devWorkspace.workspace.recover.mock.calls[1]?.[0].operationKey;
    expect(firstRecoverKey).toBeTruthy();
    expect(retriedRecoverKey).toBe(firstRecoverKey);

    await clickButton("Approve plan");
    await clickButton("Approve checks");
    await clickTab("Checks");
    api.devWorkspace.checks.run
      .mockRejectedValueOnce(new Error("network blip"))
      .mockResolvedValueOnce(sampleTaskDetail.checks[0])
      .mockResolvedValueOnce(sampleTaskDetail.checks[0]);

    const clickRun = async () => {
      const runButton = [...host.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Run",
      )!;
      await act(async () => runButton.click());
      await settle();
    };

    await clickRun();
    await clickRun();
    await clickRun();
    const firstCheckKey = api.devWorkspace.checks.run.mock.calls[0]?.[0].operationKey;
    const retriedCheckKey = api.devWorkspace.checks.run.mock.calls[1]?.[0].operationKey;
    const rerunCheckKey = api.devWorkspace.checks.run.mock.calls[2]?.[0].operationKey;
    expect(retriedCheckKey).toBe(firstCheckKey);
    expect(rerunCheckKey).not.toBe(retriedCheckKey);

    await clickTab("Changes");
    const addedLine = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("if (n >= 1e15) return '1 PB';"),
    )!;
    await act(async () => addedLine.click());
    await settle();
    await enterText('textarea[aria-label="Line feedback comment"]', "Check binary divisor");
    api.devWorkspace.feedback.submit
      .mockRejectedValueOnce(new Error("network drop"))
      .mockResolvedValueOnce({ id: "fb-1" });
    await clickButton("Send feedback");
    await clickButton("Send feedback");
    const firstFeedbackNonce = api.devWorkspace.feedback.submit.mock.calls[0]?.[0].clientNonce;
    const retriedFeedbackNonce = api.devWorkspace.feedback.submit.mock.calls[1]?.[0].clientNonce;
    expect(firstFeedbackNonce).toBeTruthy();
    expect(retriedFeedbackNonce).toBe(firstFeedbackNonce);
  });

  it("resets feedback draft text and target when switching files or candidates", async () => {
    const multiFileCandidate = {
      ...sampleCandidate,
      changedFiles: [
        sampleCandidate.changedFiles[0]!,
        {
          path: "src/units.js",
          status: "modified" as const,
          additions: 1,
          deletions: 0,
          patch: secondFilePatch,
        },
      ],
    };
    let currentDetail: DevTaskDetail = {
      ...sampleTaskDetail,
      changedFileCount: 2,
      activeCandidate: multiFileCandidate,
      candidates: [multiFileCandidate],
    };
    api.devWorkspace.tasks.get.mockImplementation(() => Promise.resolve(currentDetail));

    await renderPage();
    await clickTab("Changes");

    const formatLine = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("if (n >= 1e15) return '1 PB';"),
    )!;
    await act(async () => formatLine.click());
    await settle();
    await enterText('textarea[aria-label="Line feedback comment"]', "Only about format.js");

    await clickButton("src/units.js");
    expect(host.querySelector('textarea[aria-label="Line feedback comment"]')).toBeNull();
    const unitsLine = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("'PB',"),
    )!;
    await act(async () => unitsLine.click());
    await settle();
    expect(
      host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Line feedback comment"]')
        ?.value,
    ).toBe("");
    await enterText('textarea[aria-label="Line feedback comment"]', "Only about cand-1");

    currentDetail = {
      ...currentDetail,
      activeCandidateId: "cand-2",
      activeCandidate: { ...multiFileCandidate, id: "cand-2", sequence: 2 },
    };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    expect(host.querySelector('textarea[aria-label="Line feedback comment"]')).toBeNull();
  });

  it("renders run failure with retry, pending tool question, helper progress, and streaming updates", async () => {
    const failedSnapshot = {
      ...sampleSnapshot,
      cursor: 5,
      run: {
        id: "run-failed-1",
        status: "failed",
        trigger: "user",
        userId: "user-1",
        retryable: true,
        error: "Temporary provider timeout",
      },
      messages: [
        ...sampleSnapshot.messages,
        {
          id: "msg-helper",
          threadId: "thread-1",
          seq: 2,
          role: "assistant",
          createdAt: now,
          runId: "run-failed-1",
          blocks: [
            {
              kind: "progress",
              text: "Streaming live output...",
            },
            {
              kind: "subagent",
              agentId: "helper-1",
              name: "Scan tests",
              status: "running",
              progress: "Checking 3 files",
            },
            {
              kind: "tool_question",
              status: "pending",
              question: {
                source: "workspace",
                message: "Proceed with test run?",
                fields: [],
              },
            },
          ],
        },
      ],
    } as unknown as ThreadSnapshot;
    api.threads.get.mockResolvedValue(failedSnapshot);

    await renderPage();

    expect(host.textContent).toContain("Streaming live output...");
    expect(host.textContent).toContain("Scan tests");
    expect(host.textContent).toContain("Proceed with test run?");
    expect(host.querySelector('[data-testid="task-run-error"]')).toBeTruthy();

    await clickButton("Try again");
    expect(api.threads.retry).toHaveBeenCalledWith({
      devTaskId: "task-1",
      runId: "run-failed-1",
    });

    await clickButton("Accept");
    expect(api.threads.answerToolQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        devTaskId: "task-1",
        messageId: "msg-helper",
        action: "accept",
      }),
    );

    const stopHelperButton = host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!;
    expect(stopHelperButton).toBeTruthy();
    await act(async () => stopHelperButton.click());
    await settle();
    expect(api.threads.stopHelper).toHaveBeenCalledWith({
      devTaskId: "task-1",
      messageId: "msg-helper",
    });
  });

  it("preserves live stream updates and composer send retry nonces on a fresh thread", async () => {
    const emptySnapshot = {
      ...sampleSnapshot,
      cursor: -1,
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;
    api.threads.get.mockResolvedValue(emptySnapshot);
    api.threads.head.mockResolvedValue({ threadId: "thread-1", cursor: -1 });
    api.threads.subscribe.mockImplementation(async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: "evt-1",
          seq: 1,
          threadId: "thread-1",
          runId: "run-live",
          type: "run.started",
          createdAt: now,
          payload: { trigger: "user", userId: "user-1" },
        };
        yield {
          id: "evt-2",
          seq: 2,
          threadId: "thread-1",
          runId: "run-live",
          type: "thread.progress",
          createdAt: now,
          payload: { text: "Live stream chunk" },
        };
        await new Promise<void>(() => {});
      },
    }));

    await renderPage();
    expect(host.textContent).toContain("Live stream chunk");

    await enterText("textarea[aria-label^='Message for']", "Check retry nonce");
    api.threads.send
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ runId: "run-sent", messageId: "msg-sent" });

    const submitSend = async () => {
      const sendButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message"]',
      )!;
      await act(async () => sendButton.click());
      await settle();
    };
    await submitSend();
    await submitSend();

    expect(api.threads.send).toHaveBeenCalledTimes(2);
    const firstNonce = api.threads.send.mock.calls[0]?.[0].clientNonce;
    const secondNonce = api.threads.send.mock.calls[1]?.[0].clientNonce;
    expect(firstNonce).toBeTruthy();
    expect(secondNonce).toBe(firstNonce);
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
    api.devWorkspace.projects.create.mockImplementation(async () => {
      api.devWorkspace.projects.list.mockResolvedValue([sampleProject]);
      return sampleProject;
    });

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
    expect(host.textContent).not.toContain("Project unavailable");
  });
});
