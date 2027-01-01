import { ClientError } from "../primitives/client-error.js";
import { BILLING_KIND_LIMIT_ERROR } from "../runs/run-error.js";

/** A reservation the plan's limit for its kind refused and no bought credits could cover. */
export class BillingKindLimitError extends ClientError {
  constructor() {
    super("FORBIDDEN", BILLING_KIND_LIMIT_ERROR, "BILLING_KIND_LIMIT");
  }
}
