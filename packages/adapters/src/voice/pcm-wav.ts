import type { PcmFormat } from "@rakazo/core";

export { pcmToWav } from "@rakazo/core";

/** The sample rate and channel count a provider names in an `audio/pcm;rate=…;channels=…` type. */
export function parsePcmContentType(contentType: string | null): PcmFormat | undefined {
  const [type, ...params] = (contentType ?? "").split(";").map((part) => part.trim());
  if (type?.toLowerCase() !== "audio/pcm") return undefined;
  const value = (name: string) => {
    const param = params.find((entry) => entry.toLowerCase().startsWith(`${name}=`));
    return param ? Number(param.slice(name.length + 1)) : Number.NaN;
  };
  const sampleRate = value("rate");
  // Without a channel count the samples are mono.
  const channels = params.some((entry) => entry.toLowerCase().startsWith("channels="))
    ? value("channels")
    : 1;
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 192_000) return undefined;
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) return undefined;
  return { sampleRate, channels };
}
