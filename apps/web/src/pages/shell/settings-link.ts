import type { SettingsLinkTarget } from "@rakazo/contracts";
import { createContext, useContext } from "react";

const OpenSettingsLinkContext = createContext<((target: SettingsLinkTarget) => void) | undefined>(
  undefined,
);

/** Lets chat messages open Settings where a bot's `settings:` link points. */
export const OpenSettingsLinkProvider = OpenSettingsLinkContext.Provider;

/** Opens Settings at a `settings:` link; without a provider the link stays plain text. */
export function useOpenSettingsLink() {
  return useContext(OpenSettingsLinkContext);
}
