import { requestDeadline, withAbort } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

type RakazoCallNative = {
  startCall(title: string): Promise<boolean>;
  stopCall(): Promise<void>;
};

const nativeCall =
  Platform.OS === "android"
    ? requireOptionalNativeModule<RakazoCallNative>("RakazoNotifications")
    : null;

/** The native start answers from the service itself, which can take a moment. */
const START_TIMEOUT_MS = 5000;

// Start and stop reach one service, so they run in the order they were asked for:
// a stop issued while a start is in flight must not be overtaken by it.
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Calls and meetings share the Android microphone service. A late cleanup from
// the previous owner must not drop the new owner's wake lock.
type Owner = "call" | symbol;
let activeOwner: Owner | undefined;

export async function startCallBackground(title: string, owner: Owner = "call"): Promise<boolean> {
  if (!nativeCall) return false;
  return serialized(async () => {
    activeOwner = owner;
    const deadline = requestDeadline(START_TIMEOUT_MS, "Call background start timed out");
    try {
      return await withAbort(
        nativeCall.startCall(title).catch(() => false),
        deadline.signal,
      );
    } catch {
      return false;
    } finally {
      deadline.dispose();
    }
  });
}

export async function stopCallBackground(owner: Owner = "call"): Promise<void> {
  if (!nativeCall) return;
  await serialized(async () => {
    if (activeOwner && activeOwner !== owner) return;
    activeOwner = undefined;
    await nativeCall.stopCall().catch(() => undefined);
  });
}
