import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";

const daytonaV2Sdk = () => import("@daytona/sdk/v2");

export async function daytonaRateLimitError(
  error: unknown,
): Promise<SandboxRateLimitError | undefined> {
  const { RateLimitError } = await daytonaV2Sdk();
  if (!(error instanceof RateLimitError)) return undefined;
  const retryAfterMs =
    typeof error.retryAfterSeconds === "number"
      ? Math.max(0, Math.round(error.retryAfterSeconds * 1_000))
      : readRetryAfterHeader(error);
  return new SandboxRateLimitError({
    cause: error,
    retryAfterMs,
  });
}

function readRetryAfterHeader(error: unknown): number | undefined {
  const headers = (error as { headers?: unknown }).headers;
  const value: unknown =
    typeof (headers as { get?: unknown } | null)?.get === "function"
      ? (headers as { get: (name: string) => unknown }).get("retry-after")
      : (headers as Record<string, unknown> | null)?.["retry-after"];
  return parseRetryAfter(typeof value === "string" ? value : undefined);
}
