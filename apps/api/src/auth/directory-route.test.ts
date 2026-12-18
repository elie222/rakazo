import { deferred } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { organizationEnrollment } from "./directory-route.js";

it.each([0, 30_000])(
  "bounds the enrollment queue including two %i ms key wraps",
  async (wrapTimeoutMs) => {
    const first = deferred<false>();
    const transaction = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(false);
    const enroll = organizationEnrollment("team", {
      prisma: {
        $transaction: transaction,
        $contentEncryption: () => ({ ring: { encryptWrites: true, provider: { wrapTimeoutMs } } }),
      } as never,
      events: {} as never,
    })!;
    const signIn = (userId: string) =>
      enroll({ userId, email: `${userId}@example.test`, source: "oidc" });
    vi.useFakeTimers();
    try {
      const pending = signIn("one");
      const next = signIn("two");
      await vi.advanceTimersByTimeAsync(9_999 + 2 * wrapTimeoutMs);
      expect(transaction).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toBe(false);
      const failure = new Error("Key unavailable");
      first.reject(failure);
      await expect(pending).rejects.toBe(failure);
      expect(transaction).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
