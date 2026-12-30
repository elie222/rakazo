import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isRecord } from "@rakazo/core";

/** Chains an `onPayload` hook that merges `entries` into a top-level object field of the request body. */
export function withMergedPayloadField<O extends SimpleStreamOptions>(
  options: O,
  field: string,
  entries: Record<string, unknown>,
): O {
  const previous = options.onPayload;
  return {
    ...options,
    async onPayload(payload, requestModel) {
      const replaced = await previous?.(payload, requestModel);
      const body = replaced ?? payload;
      if (!isRecord(body)) return replaced;
      const existing = body[field];
      return {
        ...body,
        [field]: {
          ...(isRecord(existing) ? existing : {}),
          ...entries,
        },
      };
    },
  };
}
