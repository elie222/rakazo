import type { NativeCalendarRequest, RakazoDesktopMacAppRequest } from "@rakazo/contracts";
import { isCalendarOperation, isReminderOperation, nativeDeviceApp } from "@rakazo/contracts";
import { serveNativeRequests } from "@rakazo/core";
import type { RpcClient } from "../query/rpc";
import { selectedSpaceId } from "../query/rpc";
import { desktopBridge } from "./desktop";

/**
 * Which handler in the desktop app answers a server request. Every Mac app shares the one device
 * request, whose operation is keyed by `action`; an app picks its kind here by its actions.
 */
export function macAppRequest({ operation }: NativeCalendarRequest): RakazoDesktopMacAppRequest {
  if (isCalendarOperation(operation)) {
    if (isReminderOperation(operation)) return { kind: "reminders", operation };
    return { kind: "calendar", operation };
  }
  return { kind: nativeDeviceApp(operation), operation } as RakazoDesktopMacAppRequest;
}

export async function serveMacApps(
  rpc: RpcClient,
  botId: string,
  key: string,
  signal: AbortSignal,
  failed: () => void,
) {
  const macApps = desktopBridge()?.macApps;
  if (!macApps || signal.aborted) return;
  const current = () =>
    !signal.aborted && document.visibilityState === "visible" && document.hasFocus();
  return serveNativeRequests({
    deviceKey: key,
    current,
    pending: () => rpc.threads.nativeCalendarPending({ botId, deviceKey: key }, { signal }),
    prepare: async (request) => {
      const cancel = () => {
        void macApps.cancel(request.id).catch(failed);
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const prepared = await macApps.prepare({
          botId,
          id: request.id,
          runId: request.runId,
          threadId: request.threadId,
          deviceKey: key,
          spaceId: selectedSpaceId(),
          ...macAppRequest(request),
          remainingMs: request.remainingMs,
        });
        if ("ticket" in prepared)
          return { attemptId: prepared.ticket, perform: () => macApps.perform(prepared.ticket) };
        return prepared;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    claim: (ids) => rpc.threads.nativeCalendarClaim(ids, { signal }),
    report: (input) => rpc.threads.nativeCalendarResult(input),
    failed,
  });
}
