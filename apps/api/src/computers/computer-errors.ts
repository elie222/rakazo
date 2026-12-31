import { attachmentSizeLabel } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

export class ComputerAccessDeniedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Forbidden");
  }
}

export class ComputerNotRunningError extends ClientError {
  constructor() {
    super("CONFLICT", "Start the computer first.");
  }
}

export class ComputerControlRequiredError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Take control first.");
  }
}

export class ComputerTransferTooLargeError extends ClientError {
  constructor(maxBytes: number) {
    super("BAD_REQUEST", `File exceeds the ${attachmentSizeLabel(maxBytes)} upload limit.`);
  }
}

export class ComputerActionConflictError extends ClientError {
  constructor(message: string) {
    super("CONFLICT", message);
  }
}

export class ComputerActionUnsupportedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}
