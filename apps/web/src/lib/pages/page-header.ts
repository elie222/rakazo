import { desktopBridge, windowChromeKind } from "../platform/desktop";

/** The drag strip and the first line inside the scrolling frame clear the same controls. */
export function pageHeader(compact: boolean) {
  const macChrome = !compact && windowChromeKind(desktopBridge()) === "darwin";
  return {
    macChrome,
    height: compact ? 50 : macChrome ? 78 : 48,
    topOffsetClass: compact ? "top-[6px]" : macChrome ? "top-[42px]" : "top-2",
  };
}
