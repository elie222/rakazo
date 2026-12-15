import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { organizationEnrollment } from "./directory-route.js";

it("waits for an in-flight join before borrowing another connection and continues after rollback", async () => {
  const first = deferred<false>();
  const transaction = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(false);
  const enroll = organizationEnrollment("team", {
    prisma: { $transaction: transaction } as never,
    events: {} as never,
  })!;
  const signIn = (userId: string) =>
    enroll({ userId, email: `${userId}@example.test`, source: "oidc" });
  vi.useFakeTimers();
  try {
    const pending = signIn("one");
    const next = signIn("two");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transaction).toHaveBeenCalledOnce();

    const failure = new Error("Key unavailable");
    first.reject(failure);
    await expect(pending).rejects.toBe(failure);
    await expect(next).resolves.toBe(false);
    expect(transaction).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
