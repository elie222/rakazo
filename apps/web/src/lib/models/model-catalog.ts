import type { ModelCatalogEntry, ModelCredential } from "@autobots/contracts";
import type { ConnectedModelChoice } from "@autobots/core";
import { connectedModelChoices } from "@autobots/core";
import { localizeModelEntry } from "@autobots/i18n/model-provider";

export { modelOptionKey, parseModelOptionKey } from "@autobots/core";

/** The models the connected credentials can run, as one list for a picker. */
export function connectedModelOptions(
  credentials: ModelCredential[],
  catalog: ModelCatalogEntry[],
): ConnectedModelChoice[] {
  return connectedModelChoices(credentials, catalog.map(localizeModelEntry));
}
