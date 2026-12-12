import { useLingui } from "@lingui/react/macro";
import {
  DARWIN_RAIL_OVERFLOW_PX,
  DARWIN_WINDOW_CONTROLS_WIDTH_PX,
  desktopBridge,
  windowChromeKind,
} from "../lib/platform/desktop";

function chromeClass(base: string, className?: string) {
  return className ? `${base} ${className}` : base;
}

export function WindowChrome({
  className,
  besideRail = false,
  inRail = false,
}: {
  className?: string;
  /**
   * True when the narrow app rail is visible from md up. On macOS the native traffic lights extend
   * past the rail into the adjacent header, so reserve the overflow width from md up and keep the
   * full spacer below md where the rail is hidden.
   */
  besideRail?: boolean;
  /**
   * True inside the narrow app rail. On macOS, reserve only the vertical height of the traffic
   * lights without the 72px width so the spacer does not overflow the 52px rail.
   */
  inRail?: boolean;
}) {
  const { t } = useLingui();
  const desktop = desktopBridge();
  const kind = windowChromeKind(desktop);
  if (kind === "none") return null;
  if (kind === "darwin") {
    if (inRail) {
      return <div className={chromeClass("app-drag h-3 shrink-0", className)} aria-hidden="true" />;
    }
    if (besideRail) {
      return (
        <>
          <div
            className={chromeClass("app-drag h-3 shrink-0 md:hidden", className)}
            style={{ width: DARWIN_WINDOW_CONTROLS_WIDTH_PX }}
            aria-hidden="true"
          />
          <div
            className={chromeClass("app-drag hidden h-3 shrink-0 md:block", className)}
            style={{ width: DARWIN_RAIL_OVERFLOW_PX }}
            aria-hidden="true"
          />
        </>
      );
    }
    return (
      <div
        className={chromeClass("app-drag h-3 shrink-0", className)}
        style={{ width: DARWIN_WINDOW_CONTROLS_WIDTH_PX }}
        aria-hidden="true"
      />
    );
  }
  return (
    <div
      className={chromeClass(
        besideRail
          ? "app-drag flex shrink-0 gap-[7px] md:hidden"
          : "app-drag flex shrink-0 gap-[7px]",
        className,
      )}
    >
      <button
        type="button"
        className="app-no-drag h-3 w-3 rounded-full bg-[#FF5F57]"
        aria-label={t`Close`}
        onClick={() => void desktop?.window.close()}
      />
      <button
        type="button"
        className="app-no-drag h-3 w-3 rounded-full bg-[#FEBC2E]"
        aria-label={t`Minimize`}
        onClick={() => void desktop?.window.minimize()}
      />
      <button
        type="button"
        className="app-no-drag h-3 w-3 rounded-full bg-[#28C840]"
        aria-label={t`Fullscreen`}
        onClick={() => void desktop?.window.toggleMaximize()}
      />
    </div>
  );
}
