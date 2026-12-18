import type { CalendarResponse, NativeCalendarRequest } from "@rakazo/contracts";
import { newClientId } from "../primitives/client-id.js";
import { retry } from "../primitives/retry.js";

type Claim = Pick<NativeCalendarRequest, "id" | "runId" | "threadId"> & {
  deviceKey: string;
  attemptId: string;
};
type Prepared = CalendarResponse | { attemptId?: string; perform: () => Promise<CalendarResponse> };

/** Confirm once before claiming. Only transport calls may be retried, never a device action. */
export async function serveNativeRequests(client: {
  deviceKey: string;
  current: () => boolean;
  pending: () => Promise<NativeCalendarRequest[]>;
  prepare: (request: NativeCalendarRequest, live: () => boolean) => Promise<Prepared | undefined>;
  claim: (ids: Claim) => Promise<NativeCalendarRequest | null>;
  report: (input: Claim & { response: CalendarResponse }) => Promise<unknown>;
  failed: (error: unknown) => void;
}) {
  const readAt = performance.now();
  for (const request of await client.pending()) {
    const live = () => client.current() && performance.now() - readAt < request.remainingMs;
    if (!live()) continue;
    const { id, runId, threadId } = request;
    const remainingMs = Math.floor(request.remainingMs - (performance.now() - readAt));
    if (remainingMs <= 0) continue;
    const prepared = await client
      .prepare({ ...request, remainingMs }, live)
      .catch((error: unknown) => {
        client.failed(error);
        return { status: "unavailable" as const };
      });
    if (!prepared || !live()) continue;
    const attemptId = ("attemptId" in prepared && prepared.attemptId) || newClientId();
    const ids = { id, runId, threadId, deviceKey: client.deviceKey, attemptId };
    // The server returns the remaining window at each attempt, including recovered claims.
    const { started, claim } = await retry(
      async () => ({ started: performance.now(), claim: await client.claim(ids) }),
      { attempts: 2, retryable: live },
    );
    if (!claim) continue;
    let response: CalendarResponse;
    if (!client.current() || performance.now() - started >= claim.remainingMs)
      response = { status: "unavailable" };
    else if ("status" in prepared) response = prepared;
    else {
      try {
        response = await prepared.perform();
      } catch (error) {
        client.failed(error);
        // The device lost the outcome. Only the server knows how to settle this operation.
        response = { status: "uncertain" };
      }
    }
    await retry(() => client.report({ ...ids, response }), { attempts: 2 });
  }
}
