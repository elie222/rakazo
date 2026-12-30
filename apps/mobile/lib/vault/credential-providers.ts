import { t } from "@lingui/core/macro";
import type { CredentialProviderConnection } from "@rakazo/contracts";
import { dateLocaleForUi } from "../i18n/i18n";

/** How a connection stands, for its row and its sheet. */
export function syncedText(connection: CredentialProviderConnection) {
  if (!connection.allowed) return t`Not available here`;
  if (connection.initialSyncFailed) return t`Sync failed`;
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
