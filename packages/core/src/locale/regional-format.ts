export type RegionalFormatPreference = "app" | "device" | (string & {});

export type RegionalFormatPreview = {
  date: string;
  time: string;
  number: string;
};

const DEFAULT_PREVIEW_DATE = new Date("2026-11-21T15:30:00Z");
const DEFAULT_PREVIEW_NUMBER = 1234.5;

function canonicalizeBcp47(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/_/g, "-");
  if (!trimmed) return null;
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Normalize a stored or user-supplied regional format preference.
 * Accepts `"app"` (follow the app language, default), `"device"` (follow the client locale),
 * or any valid BCP-47 tag (for example `"da-DK"` or `"en-GB"`).
 * Invalid values fall back to `"app"`.
 */
export function normalizeRegionalFormatPreference(
  raw: string | null | undefined,
): RegionalFormatPreference {
  if (!raw) return "app";
  const trimmed = raw.trim();
  if (!trimmed) return "app";
  const lower = trimmed.toLowerCase();
  if (lower === "app" || lower === "device") return lower;
  return canonicalizeBcp47(trimmed) ?? "app";
}

/**
 * Resolve the effective BCP-47 formatting locale for dates, times, and numbers
 * independently of the UI translation language.
 */
export function resolveRegionalFormatLocale(input: {
  preference?: string | null;
  appLocale: string;
  deviceLocale?: string | null;
}): string {
  const pref = normalizeRegionalFormatPreference(input.preference);
  if (pref === "app") return input.appLocale;
  if (pref === "device") return canonicalizeBcp47(input.deviceLocale) ?? input.appLocale;
  return pref;
}

/**
 * Format a compact sample date, time, and decimal number for a regional format picker preview.
 */
export function formatRegionalPreview(
  locale: string,
  options?: { date?: Date; timeZone?: string; number?: number },
): RegionalFormatPreview {
  const resolved = canonicalizeBcp47(locale) ?? "en-US";
  const date = options?.date ?? DEFAULT_PREVIEW_DATE;
  const timeZone = options?.timeZone ?? "UTC";
  const sampleNumber = options?.number ?? DEFAULT_PREVIEW_NUMBER;

  return {
    date: new Intl.DateTimeFormat(resolved, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone,
    }).format(date),
    time: new Intl.DateTimeFormat(resolved, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    }).format(date),
    number: new Intl.NumberFormat(resolved, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(sampleNumber),
  };
}
