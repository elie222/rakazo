const COMPACT_UNITS = ["", "K", "M", "B", "T"] as const;

/** A short count like "850", "12.4K", or "2.3M"; avoids Hermes `Intl` compact quirks. */
export function formatCompactCount(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "";
  const negative = value < 0;
  let scaled = Math.abs(value);
  let unit = 0;
  while (unit < COMPACT_UNITS.length - 1 && scaled >= 1000) {
    scaled /= 1000;
    unit += 1;
  }
  if (unit === 0) {
    const whole = Math.round(value) || 0;
    if (Math.abs(whole) < 1000) {
      return locale ? new Intl.NumberFormat(locale).format(whole) : String(whole);
    }
    scaled = Math.abs(whole) / 1000;
    unit = 1;
  }
  let rounded = Math.round(scaled * 10) / 10;
  if (rounded >= 1000 && unit < COMPACT_UNITS.length - 1) {
    rounded = Math.round((rounded / 1000) * 10) / 10;
    unit += 1;
  }
  const signed = negative ? -rounded : rounded;
  const amount = locale
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false }).format(signed)
    : Number.isInteger(signed)
      ? String(signed)
      : signed.toFixed(1);
  return `${amount}${COMPACT_UNITS[unit] ?? "T"}`;
}
