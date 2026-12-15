import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";

const daytonaSdk = () => import("@daytona/sdk");

export async function daytonaRateLimitError(
  error: unknown,
): Promise<SandboxRateLimitError | undefined> {
  const { DaytonaRateLimitError } = await daytonaSdk();
  if (!(error instanceof DaytonaRateLimitError)) return undefined;
  const headers = (error as { headers?: unknown }).headers;
  const value: unknown =
    typeof (headers as { get?: unknown } | null)?.get === "function"
      ? (headers as { get: (name: string) => unknown }).get("retry-after")
      : headers && typeof headers === "object"
        ? Object.entries(headers as Record<string, unknown>).find(
            ([key]) => key.toLowerCase() === "retry-after",
          )?.[1]
        : undefined;
  return new SandboxRateLimitError({
    cause: error,
    retryAfterMs: parseRetryAfter(typeof value === "string" ? value : undefined),
  });
}
