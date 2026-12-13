import type { Result, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, serverBase } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";

export function organizationRequest(store: Store, scope: Result<"organizationModels">["scope"]) {
  const token = store.get(KEPT.token);
  if (
    !token ||
    !scope.spaceId ||
    serverBase(store) !== scope.server ||
    keptProfile(store).email !== scope.email
  )
    throw new Refusal("Your sign-in changed. Try again.");
  return { space: scope.spaceId, base: scope.server, token };
}
