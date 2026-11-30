import { t } from "@lingui/core/macro";

/** A short wait until `iso` in its two largest units, such as "2h 30m" or "3d 4h"; empty when unknown. */
export function formatTimeUntil(iso: string | null, now = Date.now()): string {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return "";
  const totalMinutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (totalMinutes < 60) return t`${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return t`${totalHours}h ${minutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return t`${days}d ${hours}h`;
}
