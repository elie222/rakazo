import type { AdapterContext } from "@autobots/adapter-kit";
import { canReleaseScreenLease, canTakeScreenLease } from "@autobots/core/node/screen-lease";

/** How the page browser helper's own failures begin, which the failure log reads. */
export const PAGE_BROWSER_TIMED_OUT = "Page browser timed out";
export const PAGE_BROWSER_INTERRUPTED = "Page browser unavailable or interrupted";

export const COMPUTER_SCREEN_UNAVAILABLE =
  "The computer screen is temporarily busy. Retry in a moment. File and shell tools still work.";

/** No screen is free. The message is written for the person, so it never carries provider text. */
export class ComputerScreenUnavailableError extends Error {
  /**
   * @param teamScreenLimit set when an operator's cap on a Team Computer's screens was reached,
   * `null` when the cap's size is unknown
   */
  constructor(readonly teamScreenLimit?: number | null) {
    super(
      teamScreenLimit === undefined
        ? COMPUTER_SCREEN_UNAVAILABLE
        : `All ${teamScreenLimit ? `${teamScreenLimit} ` : ""}Team Computer screens are in use (SANDBOX_TEAM_SCREEN_LIMIT)`,
    );
    this.name = "ComputerScreenUnavailableError";
  }
}

/** The browser stopped, but clearing its screen slot failed afterward. */
export class BrowserStoppedReleaseError extends Error {
  constructor(message = "browser stopped") {
    super(message);
    this.name = "BrowserStoppedReleaseError";
  }
}

/** A browser was open again on a profile a save was about to copy, so the save waits. */
export class BrowserStillRunningError extends Error {
  constructor(message = "browser still running") {
    super(message);
    this.name = "BrowserStillRunningError";
  }
}

export function screenSessionKey(context: AdapterContext): string {
  return context.botId ?? "default";
}

export class SingleScreenClaimTracker {
  private readonly owners = new Map<string, { screenKey: string; leaseId?: string }>();

  claim(computerId: string, context: AdapterContext): void {
    const key = screenSessionKey(context);
    const owner = this.owners.get(computerId);
    if (owner && owner.screenKey !== key) {
      throw new ComputerScreenUnavailableError();
    }
    if (owner && !canTakeScreenLease(owner.leaseId, context.screenLeaseId)) {
      if (context.screenLeaseId && owner.leaseId && context.screenLeaseId !== owner.leaseId) {
        throw new ComputerScreenUnavailableError();
      }
    }
    this.owners.set(computerId, {
      screenKey: key,
      leaseId: canTakeScreenLease(owner?.leaseId, context.screenLeaseId)
        ? context.screenLeaseId
        : (owner?.leaseId ?? context.screenLeaseId),
    });
  }

  /** Returns true when this call cleared the in-memory claim. */
  release(computerId: string, context?: AdapterContext): boolean {
    if (!context) {
      this.owners.delete(computerId);
      return true;
    }
    const owner = this.owners.get(computerId);
    if (
      owner?.screenKey === screenSessionKey(context) &&
      canReleaseScreenLease(owner.leaseId, context.screenLeaseId)
    ) {
      this.owners.delete(computerId);
      return true;
    }
    return false;
  }
}

export async function withComputerScreenAvailability<T>(
  work: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ComputerScreenUnavailableError) return { error: error.message };
    throw error;
  }
}
