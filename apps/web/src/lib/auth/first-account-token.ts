const setupTokenKey = "autobots.firstAccountSetupToken";

export function readFirstAccountSetupToken(): string | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage.getItem(setupTokenKey);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "SecurityError") throw error;
    return null;
  }
}

export function storeFirstAccountSetupToken(token: string | null): void {
  try {
    if (token === null) window.sessionStorage.removeItem(setupTokenKey);
    else window.sessionStorage.setItem(setupTokenKey, token);
  } catch (error) {
    // The form keeps its in-memory token if the tab blocks storage or has no space.
    if (
      !(error instanceof DOMException) ||
      (error.name !== "SecurityError" && error.name !== "QuotaExceededError")
    ) {
      throw error;
    }
  }
}
