import { bestEffort } from "@rakazo/logging/best-effort";
import { currentSessionAccountGeneration } from "../api/session";
import { selectSpaceAcrossOrganizations } from "../spaces/organizations";

let latestOpen = 0;

export async function openInboxChat(
  spaceId: string | undefined,
  open: () => void,
  onFailure: () => void,
) {
  const request = ++latestOpen;
  const account = currentSessionAccountGeneration();
  const selected =
    !spaceId || (await bestEffort("select chat Space", selectSpaceAcrossOrganizations(spaceId)));
  if (request !== latestOpen || account !== currentSessionAccountGeneration()) return;
  if (selected) open();
  else onFailure();
}
