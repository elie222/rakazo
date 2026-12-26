/** Thrown when prepare would probe a private endpoint without operator authorization. */
export class MemoryProviderPrivateEndpointRequiredError extends Error {
  readonly code = "PRIVATE_ENDPOINT_REQUIRED" as const;
  constructor(message = "This memory provider endpoint requires operator authorization.") {
    super(message);
    this.name = "MemoryProviderPrivateEndpointRequiredError";
  }
}
