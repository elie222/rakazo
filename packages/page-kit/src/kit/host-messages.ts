export function hostConfirmsActions(): boolean {
  return document.documentElement.hasAttribute("data-confirm-actions");
}

/** Exact's sandboxed frame bridge delivers a string. Other hosts send an object. */
export function hostMessage(event: MessageEvent): Record<string, unknown> | null {
  if (event.source !== window.parent && event.source !== null) return null;
  let data: unknown = event.data;
  if (typeof data === "string" && hostConfirmsActions()) {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
}
