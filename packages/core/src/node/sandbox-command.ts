export const DEFAULT_SANDBOX_COMMAND_TIMEOUT_MS = 5 * 60_000;
export const MAX_SANDBOX_COMMAND_TIMEOUT_MS = 60 * 60_000;

export function sandboxCommandTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  if (sandboxCommandTimeoutExceedsMax(env)) return MAX_SANDBOX_COMMAND_TIMEOUT_MS;
  const configured = Number(env.SANDBOX_COMMAND_TIMEOUT_MS);
  return validSandboxCommandTimeout(configured) ? configured : DEFAULT_SANDBOX_COMMAND_TIMEOUT_MS;
}

/** True when the deployment override asks for more than the maximum, which is then used instead. */
export function sandboxCommandTimeoutExceedsMax(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const configured = Number(env.SANDBOX_COMMAND_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > MAX_SANDBOX_COMMAND_TIMEOUT_MS;
}

export function boundedSandboxCommandTimeoutMs(
  requested: number | undefined,
  fallback?: number,
): number {
  if (validSandboxCommandTimeout(requested)) return requested;
  if (fallback === undefined) return sandboxCommandTimeoutMs();
  return validSandboxCommandTimeout(fallback) ? fallback : DEFAULT_SANDBOX_COMMAND_TIMEOUT_MS;
}

function validSandboxCommandTimeout(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_SANDBOX_COMMAND_TIMEOUT_MS
  );
}

// The windows count UTF-16 code units. Copy slices on compaction so they can't
// retain a large input string or the text discarded on a previous compaction.
export const COMMAND_OUTPUT_OMITTED = "\n[... output omitted ...]\n";

export class BoundedCommandOutput {
  private head = "";
  private tail = "";

  constructor(private readonly half: number) {}

  append(text: string): void {
    if (!text) return;
    if (!this.head && this.tail.length + text.length > 2 * this.half) {
      this.head = copyText((this.tail + text.slice(0, this.half)).slice(0, this.half));
    }
    if (text.length >= 2 * this.half && this.head) {
      this.tail = copyText(text.slice(-this.half));
    } else {
      this.tail += text;
      // Leave slack so a run of tiny chunks doesn't copy the tail on each append.
      if (this.tail.length > 2 * this.half) {
        this.tail = copyText(this.tail.slice(-this.half));
      }
    }
  }

  get windows(): { head?: string; tail: string } {
    if (!this.head) return { tail: this.tail };
    return { head: this.head, tail: this.tail.slice(-this.half) };
  }

  recent(length: number): string {
    return this.tail.slice(-length);
  }

  text(): string {
    const { head, tail } = this.windows;
    return head === undefined ? tail : head + COMMAND_OUTPUT_OMITTED + tail;
  }
}

function copyText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}
