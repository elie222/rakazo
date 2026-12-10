/** The HTTP-level kind of an answer, named as its standard status is. */
export type ClientErrorKind =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNPROCESSABLE_CONTENT"
  | "TOO_MANY_REQUESTS"
  | "SERVICE_UNAVAILABLE";

/**
 * A failure the caller is told about because they can act on it: a refusal they caused, a
 * session that ended (sign in again), or a dependency that is known to be down (try later).
 * The API answers it as `kind` with this message instead of an unexplained server error, so the
 * message is written for the person and a route lets the error propagate rather than
 * translating it. Throw it only where the condition is certain; a failure nobody can name
 * stays an ordinary error.
 */
export class ClientError extends Error {
  /** What a client switches on: the kind, unless the refusal has a narrower stable code. */
  readonly code: string;
  /** What the answer carries beside the message, for a client to act on. */
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    readonly kind: ClientErrorKind,
    message: string,
    code: string = kind,
    options?: ErrorOptions & { details?: Readonly<Record<string, unknown>> },
  ) {
    super(message, options);
    this.name = "ClientError";
    this.code = code;
    if (options?.details) this.details = options.details;
  }
}

const STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE_CONTENT: 422,
  TOO_MANY_REQUESTS: 429,
  SERVICE_UNAVAILABLE: 503,
} as const satisfies Record<ClientErrorKind, number>;

/** The HTTP status a client error's kind is answered with, on RPC and plain HTTP routes alike. */
export function clientErrorStatus(kind: ClientErrorKind) {
  return STATUS[kind];
}

const KIND_BY_STATUS = new Map(
  Object.entries(STATUS).map(([kind, status]) => [status as number, kind as ClientErrorKind]),
);

/** The client error a plain HTTP route answered with, read back from its status; null for others. */
export function clientErrorKindForStatus(status: number): ClientErrorKind | null {
  return KIND_BY_STATUS.get(status) ?? null;
}
