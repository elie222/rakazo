// @vitest-environment jsdom

import type * as CoreModule from "@autobots/core";
import { flush } from "@autobots/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  voiceStatus: vi.fn(),
  endCall: vi.fn(),
}));

vi.mock("@autobots/ui-web", () => ({
  BotAvatar: () => null,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  defaultBotAvatarValue: () => "",
  Button: ({ children, ...props }: { children: ReactNode }) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@autobots/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreModule>()),
  runThreadSubscription: vi.fn(async () => undefined),
}));
vi.mock("./lib/calls/call-pickup.js", () => ({ pickUp: () => new Promise(() => undefined) }));
vi.mock("./lib/calls/dictation.js", () => ({
  dictation: { listen: vi.fn(), stop: vi.fn(), subscribe: () => () => undefined },
  usesServerDictation: () => false,
}));
vi.mock("./lib/calls/tts.js", () => ({
  speaker: {
    speak: vi.fn(),
    stop: vi.fn(),
    unlock: vi.fn(),
    isSpeaking: () => false,
    subscribe: () => () => {},
  },
}));
vi.mock("./lib/auth/auth", () => ({
  authClient: {
    useSession: () => ({
      isPending: false,
      data: { user: { id: "user-1" } },
      error: null,
      refetch: vi.fn(),
    }),
  },
}));
vi.mock("./lib/bootstrap", () => ({
  getLabs: () => [],
  subscribeLabs: () => () => {},
}));
vi.mock("./lib/query/rpc", () => {
  const client = {
    me: mocks.me,
    voice: { status: mocks.voiceStatus },
  };
  return {
    clearSpaceSelection: vi.fn(),
    createSpaceRpc: () => client,
    recheckSessionOnUnauthorized: vi.fn(),
    rpc: {
      ...client,
      analytics: { screen: vi.fn(async () => ({ ok: true })) },
      threads: { endCall: mocks.endCall },
    },
    rpcForSpace: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("./lib/platform/performance", () => ({ markOnce: () => {}, markAfterPaint: () => {} }));
vi.mock("./components/messages/markdown-link-prompt", () => ({
  MarkdownLinkPrompt: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./pages/Shell", () => ({
  ShellPage: () => <Link to="/app/artifacts">Artifacts</Link>,
}));
vi.mock("./pages/space/Artifacts", () => ({ ArtifactsPage: () => <div>Artifacts page</div> }));

import { App } from "./App";
import { endCall, startCall } from "./lib/calls/call-session";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function find(selector: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(selector);
}

function button(name: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
}

async function settle() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await act(async () => {
      await flush();
    });
  }
}

async function render(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.clearAllMocks();
  mocks.me.mockImplementation(async () => ({ phoneCallsEnabled: true, spaceId: "space-1" }));
  mocks.voiceStatus.mockImplementation(async () => ({ ready: true, transcribe: false }));
  mocks.endCall.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  endCall();
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps an ongoing call in reach after leaving the shell", async () => {
  startCall({ botId: "bot-1", botName: "Test bot" });
  await render("/app/bot-1");
  await act(async () => find('a[href="/app/artifacts"]')?.click());
  await settle();
  expect(container.textContent).toContain("Artifacts page");
  expect(find('[data-testid="call-view"]')).not.toBeNull();
  expect(button("Mute")).not.toBeNull();

  await act(async () => button("Minimize call")?.click());
  expect(find('[data-testid="call-view"]')).toBeNull();
  await act(async () => find('[data-testid="call-return-bar"]')?.click());
  expect(find('[data-testid="call-view"]')).not.toBeNull();

  await act(async () => button("Hang up")?.click());
  await settle();
  expect(find('[data-testid="call-view"]')).toBeNull();
  expect(mocks.endCall).toHaveBeenCalledOnce();
});
