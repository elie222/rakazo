import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  confirmAndroidTargetUsage,
  confirmAndroidUsageGrant,
} from "./confirm-android-target-usage";

type AlertButton = { onPress: () => void };

const mock = vi.hoisted(() => {
  const platform = { OS: "android" };
  const context = {
    server: "https://a.example.test",
    generation: 1,
    authorization: "Bearer synthetic",
  };
  let change: ((state: string) => void) | undefined;
  const remove = vi.fn(() => {
    change = undefined;
  });
  const appState = {
    currentState: "active",
    addEventListener: vi.fn((_key: string, callback: (state: string) => void) => {
      change = callback;
      return { remove };
    }),
  };
  return {
    platform,
    appState,
    context,
    remove,
    alert: vi.fn((_title: string, _message: string, _buttons: AlertButton[]) => undefined),
    transition: (next: string) => {
      appState.currentState = next;
      change?.(next);
    },
    capture: vi.fn(async (_space: null) => ({
      apiBase: context.server,
      headers: { authorization: context.authorization },
      sessionGeneration: context.generation,
    })),
  };
});
vi.mock("react-native", () => ({
  AppState: mock.appState,
  Alert: { alert: mock.alert },
  Platform: mock.platform,
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => mock.context.server,
  captureApiRequestContext: mock.capture,
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => mock.context.generation,
}));

const testFlow = () => {
  const target = { deviceId: "synthetic-phone", isCurrent: vi.fn(() => true) };
  const transport = {
    prepare: vi.fn(async () => ({ status: "pending" as const, challenge: "synthetic" })),
    confirm: vi.fn(async () => true),
  };
  const start = () => confirmAndroidTargetUsage(target, transport);
  const buttons = async () => {
    await vi.waitFor(() => expect(mock.alert).toHaveBeenCalledTimes(1));
    return mock.alert.mock.lastCall![2];
  };
  return { target, transport, start, buttons };
};

beforeEach(() => {
  vi.clearAllMocks();
  mock.platform.OS = "android";
  mock.appState.currentState = "active";
  mock.context.server = "https://a.example.test";
  mock.context.generation = 1;
  mock.context.authorization = "Bearer synthetic";
});
afterEach(() => {
  mock.transition("active");
});

it("uses exactly the account context captured before the on-device Allow", async () => {
  const { start, buttons, transport, target } = testFlow();
  const done = start();
  const [, allow] = await buttons();
  expect(transport.confirm).not.toHaveBeenCalled();
  allow!.onPress();
  await expect(done).resolves.toBe("confirmed");
  expect(mock.capture).toHaveBeenCalledExactlyOnceWith(null);
  expect(transport.prepare).toHaveBeenCalledWith(
    target.deviceId,
    expect.objectContaining({ apiBase: mock.context.server }),
    expect.any(AbortSignal),
  );
  const [id, context, signal] = transport.prepare.mock.lastCall as unknown as [
    string,
    object,
    AbortSignal,
  ];
  expect(transport.confirm).toHaveBeenCalledExactlyOnceWith(id, "synthetic", context, signal);
  expect(mock.remove).toHaveBeenCalledTimes(1);
});

it("Cancel never submits a confirmation", async () => {
  const { start, buttons, transport } = testFlow();
  const done = start();
  const [cancel] = await buttons();
  cancel!.onPress();
  await expect(done).resolves.toBe("declined");
  expect(transport.confirm).not.toHaveBeenCalled();
});

it.each(["session", "server", "pairing"])(
  "does not submit a stale Allow after a %s change",
  async (change) => {
    const { start, buttons, transport, target } = testFlow();
    const done = start();
    const [, allow] = await buttons();
    if (change === "session") mock.context.generation += 1;
    else if (change === "server") mock.context.server = "https://b.example.test";
    else target.isCurrent.mockReturnValue(false);
    allow!.onPress();
    await expect(done).resolves.toBe("unavailable");
    expect(transport.confirm).not.toHaveBeenCalled();
  },
);

it("backgrounding permanently cancels this prompt even if the app becomes active again", async () => {
  const { start, buttons, transport } = testFlow();
  const done = start();
  const [, allow] = await buttons();
  mock.transition("background");
  mock.transition("active");
  allow!.onPress();
  await expect(done).resolves.toBe("unavailable");
  expect(transport.confirm).not.toHaveBeenCalled();
  expect(mock.remove).toHaveBeenCalledTimes(1);
});

it("does not prompt or contact the service without a signed-in Android client", async () => {
  const { start, transport } = testFlow();
  mock.platform.OS = "ios";
  await expect(start()).resolves.toBe("unavailable");
  mock.platform.OS = "android";
  mock.context.authorization = "";
  await expect(start()).resolves.toBe("unavailable");
  expect(transport.prepare).not.toHaveBeenCalled();
  expect(mock.alert).not.toHaveBeenCalled();
});

it("asks separately for the action and only submits to the Grant transport", async () => {
  const { buttons, transport, target } = testFlow();
  const grant = {
    prepareUsageGrant: vi.fn(async () => ({ status: "pending" as const, challenge: "grant-only" })),
    confirmUsageGrant: vi.fn(async () => true),
  };
  const done = confirmAndroidUsageGrant(target, grant);
  const [, allow] = await buttons();
  expect(mock.alert.mock.lastCall?.[0]).toContain("today");
  expect(grant.confirmUsageGrant).not.toHaveBeenCalled();
  allow!.onPress();
  await expect(done).resolves.toBe("confirmed");
  expect(grant.confirmUsageGrant).toHaveBeenCalledExactlyOnceWith(
    target.deviceId,
    "grant-only",
    expect.any(Object),
    expect.any(AbortSignal),
  );
  expect(transport.prepare).not.toHaveBeenCalled();
  expect(transport.confirm).not.toHaveBeenCalled();
});

it("does not show Allow again when the same independently granted scope is already active", async () => {
  const { target } = testFlow();
  const grant = {
    prepareUsageGrant: vi.fn(async () => ({ status: "already-granted" as const })),
    confirmUsageGrant: vi.fn(async () => true),
  };
  await expect(confirmAndroidUsageGrant(target, grant)).resolves.toBe("confirmed");
  expect(mock.alert).not.toHaveBeenCalled();
  expect(grant.confirmUsageGrant).not.toHaveBeenCalled();
});
