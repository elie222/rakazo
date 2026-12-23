import { MODEL_REQUIRED_SEND_ERROR } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { router } from "expo-router";
import { Alert } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadVerifiedScope, snapshotSessionToken } from "../../api/session";
import { hasSavedUnsentSends } from "./outbox-disk";
import type { SendAttempt } from "./thread-feedback";
import {
  configureUnsentSends,
  hasUnsentSends,
  restoreUnsentSends,
  sendWaitingMessages,
  unsentSendsReadable,
} from "./thread-feedback";
import { prepareUnsentSends, startUnsentSends, unsentSendsRestored } from "./unsent-sends";

const session = vi.hoisted(() => ({ generation: 1, ready: 1, listener: () => {} }));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("../../api/api", () => ({
  currentApiBase: () => "https://api.example.test",
  isServerReachable: vi.fn(),
  passwordChangeInFlight: () => false,
  selectedSpaceId: () => "space-a",
  subscribeServerReachable: () => () => {},
}));
vi.mock("../../artifacts/artifact-cache-session", () => ({
  artifactCacheSession: async () => "ns-a",
}));
vi.mock("../../api/verified-scope", () => ({}));
vi.mock("./outbox-disk", () => ({ outboxDisk: {}, hasSavedUnsentSends: vi.fn(() => false) }));
vi.mock("../../api/session", () => ({
  currentReadySessionGeneration: () => session.ready,
  currentSessionGeneration: () => session.generation,
  loadSessionToken: async () => "fake-token",
  loadVerifiedScope: vi.fn(async () => ({
    apiBase: "https://api.example.test",
    userId: "user-a",
    spaceId: "space-a",
    selectionId: "space-a",
  })),
  snapshotSessionToken: vi.fn(async () => ({ ok: true, value: "fake-token" })),
  subscribeSessionGeneration: (listener: () => void) => {
    session.listener = listener;
    return () => {};
  },
}));
vi.mock("./thread-feedback", () => ({
  configureUnsentSends: vi.fn(),
  hasUnsentSends: vi.fn(),
  restoreUnsentSends: vi.fn(),
  sendWaitingMessages: vi.fn(async () => undefined),
  unsentSendsReadable: vi.fn(() => true),
}));

const { notDelivered, scope: currentOutboxScope } =
  vi.mocked(configureUnsentSends).mock.calls[0]![0];
function attempt(error: string): SendAttempt {
  return { error } as SendAttempt;
}
beforeEach(() => vi.clearAllMocks());
describe("notDelivered", () => {
  it("leaves image confirmation to the contextual choices without a generic modal", () => {
    notDelivered({
      ...attempt("Image input is not configured for this model."),
      imageConfirmation: true,
    });
    expect(Alert.alert).not.toHaveBeenCalled();
  });
  it("offers Models settings and cancellation for the missing-model rejection", () => {
    notDelivered(attempt(` ${MODEL_REQUIRED_SEND_ERROR} `));
    const [title, message, buttons] = vi.mocked(Alert.alert).mock.calls[0]!;
    expect(title).toBe("Add an AI model to keep chatting");
    expect(message).toBeUndefined();
    expect(buttons).toEqual([
      { text: "Not Now", style: "cancel" },
      { text: "Add model", onPress: expect.any(Function), isPreferred: true },
    ]);
    expect(router.push).not.toHaveBeenCalled();
    buttons![1]!.onPress!();
    expect(router.push).toHaveBeenCalledWith("/(settings)/models");
  });
  it("keeps the existing alert for unrelated errors", () => {
    notDelivered(attempt("Rejected"));
    expect(Alert.alert).toHaveBeenCalledWith("Failed to send message", "Rejected");
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("startUnsentSends", () => {
  it("sends the queue a password change kept once the new session is ready", async () => {
    const stop = startUnsentSends();
    await vi.waitFor(() => expect(sendWaitingMessages).toHaveBeenCalledOnce());
    vi.mocked(hasUnsentSends).mockReturnValue(true);
    session.generation = 2;
    session.listener();
    session.ready = 2;
    session.listener();
    await vi.waitFor(() => expect(sendWaitingMessages).toHaveBeenCalledTimes(2));
    // Every other session change empties the queue first.
    vi.mocked(hasUnsentSends).mockReturnValue(false);
    session.generation = session.ready = 3;
    session.listener();
    await flush();
    expect(sendWaitingMessages).toHaveBeenCalledTimes(2);
    stop();
  });

  it("restores again after a sign-in, so a signed-out launch's failure does not linger", async () => {
    session.generation = session.ready = 40;
    vi.mocked(hasUnsentSends).mockReturnValue(false);
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("signed out"));
    const stop = startUnsentSends();
    await vi.waitFor(() => expect(loadVerifiedScope).toHaveBeenCalled());
    await expect(unsentSendsRestored()).resolves.toBe(false);
    // Sign-in: the new session cleared the queue and is ready.
    session.generation = session.ready = 41;
    session.listener();
    await expect(unsentSendsRestored()).resolves.toBe(true);
    stop();
  });
});

describe("unsentSendsRestored", () => {
  it("resolves only after the disk queue is restored", async () => {
    session.generation = 20;
    let unblockRestore!: () => void;
    vi.mocked(loadVerifiedScope).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          unblockRestore = () =>
            resolve({
              apiBase: "https://api.example.test",
              userId: "user-a",
              spaceId: "space-a",
              selectionId: "space-a",
            });
        }),
    );
    void prepareUnsentSends();
    let settled = false;
    const restored = unsentSendsRestored().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    expect(restoreUnsentSends).not.toHaveBeenCalled();

    unblockRestore();
    await restored;
    expect(restoreUnsentSends).toHaveBeenCalledOnce();
    await expect(unsentSendsRestored()).resolves.toBe(true);
  });

  it("reports an unknown queue when a signed-in restore fails", async () => {
    session.generation = 21;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("store unreadable"));
    await expect(prepareUnsentSends()).rejects.toThrow("store unreadable");
    await expect(unsentSendsRestored()).resolves.toBe(false);
  });

  it("reports an unknown queue when the saved queue could not be read", async () => {
    session.generation = 25;
    vi.mocked(unsentSendsReadable).mockReturnValueOnce(false);
    await prepareUnsentSends();
    await expect(unsentSendsRestored()).resolves.toBe(false);
  });

  it("treats an unread queue as known once clearing the session made it readable", async () => {
    session.generation = 26;
    vi.mocked(unsentSendsReadable).mockReturnValueOnce(false);
    await prepareUnsentSends();
    await expect(unsentSendsRestored()).resolves.toBe(false);
    // Sign-out cleared the queue; no new restore runs before a server switch asks again.
    await expect(unsentSendsRestored()).resolves.toBe(true);
  });

  it("treats a failed restore as known once the session is gone", async () => {
    session.generation = 27;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("store unreadable"));
    await expect(prepareUnsentSends()).rejects.toThrow("store unreadable");
    await expect(unsentSendsRestored()).resolves.toBe(false);
    vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: true, value: "" });
    await expect(unsentSendsRestored()).resolves.toBe(true);
  });

  it("follows a restore that starts while the session is read", async () => {
    session.generation = 28;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("store unreadable"));
    await expect(prepareUnsentSends()).rejects.toThrow("store unreadable");
    const sessionRead = deferred<{ ok: true; value: string }>();
    vi.mocked(snapshotSessionToken).mockReturnValueOnce(sessionRead.promise);
    const restored = unsentSendsRestored();
    await flush();
    // A reachability retry restores the queue while the session is still being read.
    await prepareUnsentSends();
    sessionRead.resolve({ ok: true, value: "fake-token" });
    await expect(restored).resolves.toBe(true);
  });

  it("treats a failed restore while signed out as an empty queue", async () => {
    session.generation = 22;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("signed out"));
    vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: true, value: "" });
    await expect(prepareUnsentSends()).rejects.toThrow("signed out");
    await expect(unsentSendsRestored()).resolves.toBe(true);
  });

  it("reports an unknown queue when signed out with messages a rejected session left on disk", async () => {
    session.generation = 29;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("signed out"));
    vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: true, value: "" });
    vi.mocked(hasSavedUnsentSends).mockReturnValueOnce(true);
    await expect(prepareUnsentSends()).rejects.toThrow("signed out");
    await expect(unsentSendsRestored()).resolves.toBe(false);
  });

  it("reports an unknown queue when signed out and the saved queue cannot be read", async () => {
    session.generation = 30;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("signed out"));
    vi.mocked(snapshotSessionToken).mockResolvedValueOnce({ ok: true, value: "" });
    vi.mocked(hasSavedUnsentSends).mockImplementationOnce(() => {
      throw new Error("OUTBOX_STORAGE_UNAVAILABLE");
    });
    await expect(prepareUnsentSends()).rejects.toThrow("signed out");
    await expect(unsentSendsRestored()).resolves.toBe(false);
  });

  it("follows a restore that replaces the awaited one", async () => {
    session.generation = 23;
    const scope = {
      apiBase: "https://api.example.test",
      userId: "user-a",
      spaceId: "space-a",
      selectionId: "space-a",
    };
    const scopeA = deferred<typeof scope>();
    const scopeB = deferred<typeof scope>();
    vi.mocked(loadVerifiedScope)
      .mockImplementationOnce(() => scopeA.promise)
      .mockImplementationOnce(() => scopeB.promise);
    const first = prepareUnsentSends().catch(() => undefined);
    let settled = false;
    const restored = unsentSendsRestored().then((value) => {
      settled = true;
      return value;
    });
    // A newer session supersedes the first attempt, which then fails its generation check.
    session.generation = 24;
    void prepareUnsentSends();
    scopeA.resolve(scope);
    await first;
    await flush();
    expect(settled).toBe(false);

    scopeB.resolve(scope);
    await expect(restored).resolves.toBe(true);
    expect(restoreUnsentSends).toHaveBeenCalledOnce();
  });
});

it("keeps an in-flight receipt valid across overlapping restores of the same scope", async () => {
  session.generation = 50;
  const saved = await loadVerifiedScope();
  const delayed = deferred<typeof saved>();
  vi.mocked(loadVerifiedScope).mockReturnValueOnce(delayed.promise);
  const first = prepareUnsentSends();
  await prepareUnsentSends();
  const dispatched = currentOutboxScope();
  expect(dispatched).toBeTruthy();
  delayed.resolve(saved);
  await first;
  expect(currentOutboxScope()).toBe(dispatched);
});
