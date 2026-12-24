import type { ResponseStreamingPreference } from "@rakazo/core";
import {
  normalizeResponseStreamingPreference,
  RESPONSE_STREAMING_STORAGE_KEY,
  responseStreamingEnabled,
} from "@rakazo/core";
import { createDevicePreference } from "./device-preference";

export type { ResponseStreamingPreference };

const preference = createDevicePreference<ResponseStreamingPreference>({
  key: RESPONSE_STREAMING_STORAGE_KEY,
  parse: normalizeResponseStreamingPreference,
  serialize: (value) => value,
});

export const loadResponseStreamingPreference = preference.load;
export const setResponseStreamingPreference = preference.set;
export const subscribeResponseStreaming = preference.subscribe;
export const getCachedResponseStreamingPreference = preference.get;

export function getCachedResponseStreamingEnabled(): boolean {
  return responseStreamingEnabled(getCachedResponseStreamingPreference());
}
