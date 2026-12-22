import { bestEffort } from "@rakazo/logging/best-effort";
import { rpc } from "../api/api";

/** Whether an app store keeps billing after a deletion, until the subscriber cancels there. */
export async function storeCancelRequired(): Promise<boolean> {
  // Servers without billing refuse this read, and they have nothing to cancel.
  const status = await bestEffort("read billing before deletion", rpc("billing/status"));
  return status?.storeCancelRequired === true;
}
