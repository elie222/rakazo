import { t } from "@lingui/core/macro";
import type { CredentialProviderConnection } from "@rakazo/contracts";
import { PROVIDER_UNREACHABLE } from "@rakazo/contracts";
import { dateLocaleForUi } from "../i18n/i18n";

/** Whether a sync failed because a paired provider that was never read did not answer. */
export function neverAnswered(
  connection: Pick<CredentialProviderConnection, "paired" | "syncedAt">,
  error: unknown,
): boolean {
  return (
    connection.paired &&
    !connection.syncedAt &&
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PROVIDER_UNREACHABLE
  );
}

/** A provider item's HTTPS sites, as the origins a login may be saved for. */
export function httpsSites(urls: readonly string[]): string[] {
  const sites = urls.flatMap((url) => {
    if (!URL.canParse(url)) return [];
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? [parsed.origin] : [];
  });
  return [...new Set(sites)];
}

/** How a connection stands, for its row and its sheet. */
export function syncedText(connection: CredentialProviderConnection) {
  if (!connection.allowed) return t`Not available here`;
  if (!connection.paired) return t`Not connected`;
  // Paired here, but the provider has not answered yet (it may not have the pairing string).
  if (!connection.syncedAt) return t`Waiting for your provider`;
  const synced = new Date(connection.syncedAt).toLocaleString(dateLocaleForUi(), {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return t`Last synced ${synced}`;
}
