import { MODEL_REQUIRED_SEND_ERROR } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { router } from "expo-router";
import { Alert } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadVerifiedScope } from "../../api/session";
import { verifiedScope } from "../../api/verified-scope";
import { artifactCacheSession } from "../../artifacts/artifact-cache-session";
import type { SavedChatsScope } from "../../inbox/saved-chats";
import { currentSavedChatsScope } from "../../inbox/saved-chats";
import { hasSavedUnsentSends } from "./outbox-disk";
import type { SendAttempt } from "./thread-feedback";
import {
  configureUnsentSends,
  hasUnsentSends,
  restoreUnsentSends,
  sendWaitingMessages,
  unsentSendsReadable,
} from "./thread-feedback";
import {
  prepareUnsentSends,
  startUnsentSends,
  tryPrepareUnsentSendsSync,
  unsentSendsRestored,
} from "./unsent-sends";

const session = vi.hoisted(() => ({
  generation: 1,
  ready: 1,
  spaceId: "space-a" as string | null,
  listener: () => {},
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("../../api/api", () => ({
  currentApiBase: () => "https://api.example.test",
  isServerReachable: vi.fn(),
  passwordChangeInFlight: () => false,
  selectedSpaceId: () => session.spaceId,
  subscribeServerReachable: () => () => {},
}));
vi.mock("../../artifacts/artifact-cache-session", () => ({
  artifactCacheSession: vi.fn(async () => "ns-a"),
}));
vi.mock("../../inbox/saved-chats", () => ({
  currentSavedChatsScope: vi.fn((): SavedChatsScope | null => null),
}));
vi.mock("../../api/verified-scope", () => ({
  verifiedScope: vi.fn(async () => ({
    apiBase: "https://api.example.test",
    userId: "user-a",
    spaceId: session.spaceId ?? "space-a",
    selectionId: session.spaceId,
  })),
}));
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
beforeEach(() => {
  vi.clearAllMocks();
  session.spaceId = "space-a";
  vi.mocked(currentSavedChatsScope).mockReturnValue(null);
});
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
    vi.mocked(hasSavedUnsentSends).mockReturnValueOnce(true);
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

  it("treats a failed restore as known when the saved queue on disk is empty", async () => {
    session.generation = 21;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("offline"));
    await expect(prepareUnsentSends()).rejects.toThrow("offline");
    await expect(unsentSendsRestored()).resolves.toBe(true);
  });

  it("reports an unknown queue when a restore fails while messages wait on disk", async () => {
    session.generation = 22;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(hasSavedUnsentSends).mockReturnValueOnce(true);
    await expect(prepareUnsentSends()).rejects.toThrow("offline");
    await expect(unsentSendsRestored()).resolves.toBe(false);
  });

  it("reports an unknown queue when a restore fails and the saved queue cannot be read", async () => {
    session.generation = 30;
    vi.mocked(loadVerifiedScope).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(hasSavedUnsentSends).mockImplementationOnce(() => {
      throw new Error("OUTBOX_STORAGE_UNAVAILABLE");
    });
    await expect(prepareUnsentSends()).rejects.toThrow("offline");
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

  it("retries when the selected space changes mid-restore during an account switch", async () => {
    session.generation = 31;
    session.spaceId = null;
    vi.mocked(loadVerifiedScope).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    vi.mocked(verifiedScope).mockImplementationOnce(async () => {
      // Account switch restores the session token before restoring the saved Space.
      session.spaceId = "space-b";
      throw new Error("Something went wrong. Try again.");
    });
    await prepareUnsentSends();
    expect(restoreUnsentSends).toHaveBeenCalledOnce();
    expect(currentOutboxScope()?.spaceId).toBe("space-b");
    await expect(unsentSendsRestored()).resolves.toBe(true);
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

describe("synchronous scope reuse", () => {
  it("reuses currentSavedChatsScope without Keychain reads or rpc('me') when it matches", async () => {
    session.generation = 60;
    session.spaceId = null;
    vi.mocked(currentSavedChatsScope).mockReturnValue({
      apiBase: "https://api.example.test",
      userId: "user-a",
      spaceId: "space-default",
      sessionGeneration: 60,
      selectionId: null,
      namespace: "ns-sync",
    });

    expect(tryPrepareUnsentSendsSync()).toBe(true);
    expect(loadVerifiedScope).not.toHaveBeenCalled();
    expect(verifiedScope).not.toHaveBeenCalled();
    expect(artifactCacheSession).not.toHaveBeenCalled();
    expect(restoreUnsentSends).toHaveBeenCalledOnce();
    expect(currentOutboxScope()).toMatchObject({
      apiBase: "https://api.example.test",
      userId: "user-a",
      spaceId: "space-default",
      cacheSession: "ns-sync",
    });
    await expect(unsentSendsRestored()).resolves.toBe(true);

    // Repeating prepareUnsentSends on the default Space stays synchronous too.
    vi.mocked(currentSavedChatsScope).mockReturnValue(null);
    await prepareUnsentSends();
    expect(loadVerifiedScope).not.toHaveBeenCalled();
    expect(verifiedScope).not.toHaveBeenCalled();
  });

  it("falls back to async verification when currentSavedChatsScope is for another Space or session", () => {
    session.generation = 61;
    session.spaceId = "space-b";
    vi.mocked(currentSavedChatsScope).mockReturnValue({
      apiBase: "https://api.example.test",
      userId: "user-a",
      spaceId: "space-a",
      sessionGeneration: 61,
      selectionId: "space-a",
      namespace: "ns-a",
    });

    expect(tryPrepareUnsentSendsSync()).toBe(false);
    expect(restoreUnsentSends).not.toHaveBeenCalled();
  });
});
