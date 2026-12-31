// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { onDesktopOAuthCallback } from "../platform/desktop";
import { useModelOAuthSignIn } from "./use-model-oauth-signin";

const models = vi.hoisted(() => ({
  beginOAuth: vi.fn(),
  cancelOAuth: vi.fn(),
  submitOAuthCode: vi.fn(),
  finishOAuth: vi.fn(),
}));
const analytics = vi.hoisted(() => ({ modelSignInStep: vi.fn() }));
const desktop = vi.hoisted(() => ({ bridge: undefined as unknown }));
vi.mock("../query/space-rpc", () => ({ useSpaceRpc: () => ({ models, analytics }) }));
vi.mock("../platform/desktop", () => ({
  analyticsSurface: () => "web",
  desktopBridge: () => desktop.bridge,
  oauthStateOf: () => undefined,
  onDesktopOAuthCallback: vi.fn(),
}));
const waitForModelOAuth = vi.hoisted(() =>
  vi.fn(
    (_login: unknown, signal: AbortSignal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
  ),
);
vi.mock("./model-auth", () => ({ waitForModelOAuth }));

const verificationUri = "https://example.test/device";
let latest: ReturnType<typeof useModelOAuthSignIn>;
let root: Root;
let container: HTMLDivElement;
const onError = vi.fn();
function Harness() {
  latest = useModelOAuthSignIn({ onFinished: vi.fn(), onError });
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  models.beginOAuth.mockResolvedValue({
    mode: "device-code",
    loginId: "login",
    verificationUri,
    userCode: "ABCD-1234",
    expiresInSeconds: 300,
  });
  models.cancelOAuth.mockResolvedValue(undefined);
  analytics.modelSignInStep.mockResolvedValue({ ok: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  desktop.bridge = undefined;
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("leaves a link sign-in's page to the person's click, since a tab opened later is blocked", async () => {
  models.beginOAuth.mockResolvedValue({
    mode: "auth-url",
    loginId: "login",
    verificationUri,
    expiresInSeconds: 300,
  });
  const open = vi.spyOn(window, "open");
  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  expect(open).not.toHaveBeenCalled();
  expect(latest.oauth).toMatchObject({ mode: "auth-url", verificationUri });
  expect(onError).not.toHaveBeenCalled();
  expect(models.beginOAuth.mock.calls[0]?.[0]).toMatchObject({ surface: "web", codePage: true });
  expect(analytics.modelSignInStep).not.toHaveBeenCalled();
});

it("asks for a code page on a desktop that cannot open the browser itself", async () => {
  desktop.bridge = { oauth: { onCallback: () => () => undefined } };
  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  expect(models.beginOAuth.mock.calls[0]?.[0]).toMatchObject({ codePage: true });
});

it("shows a device code before its page opens, leaving the opening to the person", async () => {
  const open = vi.spyOn(window, "open");
  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  expect(open).not.toHaveBeenCalled();
  expect(latest.oauth).toMatchObject({ userCode: "ABCD-1234", verificationUri });
  expect(onError).not.toHaveBeenCalled();
  expect(analytics.modelSignInStep).not.toHaveBeenCalled();

  // The person opens the link and copies the code themselves; each is told once.
  act(() => {
    latest.reportSignInStep("page_opened");
    latest.reportSignInStep("code_copied");
    latest.reportSignInStep("code_copied");
  });
  expect(analytics.modelSignInStep.mock.calls).toEqual([
    [{ loginId: "login", step: "page_opened" }],
    [{ loginId: "login", step: "code_copied" }],
  ]);
});

it("ends a code waiting to be pasted when it expires, and says so", async () => {
  vi.useFakeTimers();
  try {
    models.beginOAuth.mockResolvedValue({
      mode: "auth-url",
      loginId: "login",
      verificationUri,
      expiresInSeconds: 300,
    });
    vi.spyOn(window, "open").mockReturnValue(null);
    await act(async () => {
      void latest.startSubscriptionSignIn({ provider: "subscription" });
    });
    expect(latest.oauth).toMatchObject({ mode: "auth-url" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(299_999);
    });
    expect(onError).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith("This code expired. Start again.");
    expect(latest.oauth).toBeNull();
    expect(models.cancelOAuth).toHaveBeenCalledExactlyOnceWith({
      loginId: "login",
      reason: "interrupted",
    });
  } finally {
    vi.useRealTimers();
  }
});

it("tells the server why a sign-in stopped: Cancel, a newer choice, or leaving", async () => {
  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  act(() => latest.cancelOAuthAttempt());
  expect(latest.oauth).toBeNull();

  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  act(() => latest.cancelOAuthAttempt("replaced"));

  await act(async () => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  act(() => root.unmount());
  root = createRoot(container);

  expect(models.cancelOAuth.mock.calls).toEqual([
    [{ loginId: "login", reason: "cancelled" }],
    [{ loginId: "login", reason: "replaced" }],
    [{ loginId: "login", reason: "left" }],
  ]);
});

it("tells the server a sign-in the app gave up on was interrupted, not cancelled", async () => {
  waitForModelOAuth.mockRejectedValueOnce(new Error("Sign-in timed out"));
  await act(async () => {
    await latest.startSubscriptionSignIn({ provider: "subscription" });
  });

  expect(onError).toHaveBeenCalledWith("Sign-in timed out");
  expect(models.cancelOAuth.mock.calls).toEqual([[{ loginId: "login", reason: "interrupted" }]]);
});

it("keeps a repeated start in flight and aborts it for a different choice", async () => {
  const first = deferred<{ mode: "auth-url"; loginId: string; verificationUri: string }>();
  const second = deferred<{ mode: "auth-url"; loginId: string; verificationUri: string }>();
  models.beginOAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

  act(() => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  const firstSignal = models.beginOAuth.mock.calls[0]?.[1]?.signal as AbortSignal | undefined;
  expect(firstSignal?.aborted).toBe(false);

  act(() => {
    void latest.startSubscriptionSignIn({ provider: "subscription" });
  });
  expect(models.beginOAuth).toHaveBeenCalledTimes(1);
  expect(firstSignal?.aborted).toBe(false);
  act(() => {
    void latest.startSubscriptionSignIn({ provider: "another" });
  });
  expect(firstSignal?.aborted).toBe(true);
});

it("ignores a captured code arriving after another sign-in took over", async () => {
  for (const loginId of ["first", "second"]) {
    models.beginOAuth.mockResolvedValueOnce({
      mode: "auth-url",
      loginId,
      verificationUri,
      expiresInSeconds: 300,
    });
    await act(async () =>
      latest.startSubscriptionSignIn({ provider: "subscription", credentialId: loginId }),
    );
  }
  const callbacks = vi.mocked(onDesktopOAuthCallback).mock.calls;
  await act(async () => {
    callbacks[0]![0]("stale");
    callbacks[1]![0]("current");
  });
  expect(models.submitOAuthCode).toHaveBeenCalledExactlyOnceWith(
    { loginId: "second", code: "current" },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it("keeps pasteCode visible and submittingCode true while exchanging a submitted code", async () => {
  models.beginOAuth.mockResolvedValueOnce({
    mode: "auth-url",
    loginId: "login-submit",
    verificationUri,
    expiresInSeconds: 300,
  });
  const finish = deferred<{ id: string }>();
  models.submitOAuthCode.mockResolvedValueOnce({ ok: true });
  waitForModelOAuth.mockResolvedValueOnce(undefined);
  models.finishOAuth.mockReturnValueOnce(finish.promise);

  await act(async () => latest.startSubscriptionSignIn({ provider: "anthropic" }));
  act(() => latest.setPasteCode("syn_code#state"));
  expect(latest.submittingCode).toBe(false);

  let submitting!: Promise<void>;
  act(() => {
    submitting = latest.submitOAuthCode();
  });
  await act(async () => Promise.resolve());
  expect(latest.submittingCode).toBe(true);
  expect(latest.pasteCode).toBe("syn_code#state");

  finish.resolve({ id: "cred-1" });
  await act(async () => submitting);
  expect(latest.submittingCode).toBe(false);
  expect(latest.pasteCode).toBe("");
});
