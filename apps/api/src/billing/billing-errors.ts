import { ClientError } from "@rakazo/core";

export class BillingAccessDeniedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Forbidden");
  }
}

export class OrganizationDeletingBillingError extends ClientError {
  constructor() {
    super("CONFLICT", "Organization is being deleted");
  }
}

export class BillingFeatureUnavailableError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Not Found");
  }
}

export class ManagedModelsUnavailableError extends ClientError {
  constructor() {
    super("PRECONDITION_FAILED", "Precondition Failed");
  }
}

export class ExistingSubscriptionBillingError extends ClientError {
  constructor() {
    super("CONFLICT", "Manage your existing subscription in Billing");
  }
}

export class AlreadySubscribedError extends ClientError {
  constructor() {
    super("CONFLICT", "Already subscribed");
  }
}

export class BillingAccountNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "No billing account");
  }
}

export class BillingConflictError extends ClientError {
  constructor(message: string) {
    super("CONFLICT", message);
  }
}
