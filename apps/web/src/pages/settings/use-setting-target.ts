import type { SettingsControl } from "@rakazo/contracts";
import { useEffect } from "react";

/**
 * Scrolls to the row a settings link names and highlights it once it renders. Rows mark
 * themselves with `data-setting`; a control the page does not show (a desktop-only row in a
 * browser) is never found, and the page stays as it opened.
 */
export function useSettingTarget(
  root: HTMLElement | null,
  section: string,
  control: SettingsControl | undefined,
) {
  useEffect(() => {
    if (!root || !control) return;
    let shown: HTMLElement | null = null;
    const show = () => {
      shown = root.querySelector<HTMLElement>(`[data-setting="${control}"]`);
      if (!shown) return false;
      shown.scrollIntoView?.({ block: "center" });
      shown.setAttribute("data-highlighted", "");
      return true;
    };
    // Rows load with their settings, so wait for this one to appear.
    const observer = new MutationObserver(() => {
      if (show()) observer.disconnect();
    });
    if (!show()) observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      shown?.removeAttribute("data-highlighted");
    };
  }, [root, section, control]);
}
