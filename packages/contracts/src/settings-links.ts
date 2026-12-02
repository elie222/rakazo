/**
 * The Settings pages a chat link opens as `[name](settings:<page>)`, each with the controls a
 * link can point at as `settings:<page>/<control>`. Every client opens the page, scrolls to the
 * control and highlights it.
 */
export const SETTINGS_LINKS = {
  general: ["notification-sounds", "send-with-enter", "load-web-images"],
  models: [],
  approvals: [],
  vault: [],
  memory: [],
  voice: [],
  messaging: [],
  computers: ["this-computer"],
  spaces: [],
  organization: [],
} as const satisfies Record<string, readonly string[]>;

export type SettingsLinkPage = keyof typeof SETTINGS_LINKS;
export type SettingsControl = (typeof SETTINGS_LINKS)[SettingsLinkPage][number];
export type SettingsLinkTarget = { page: SettingsLinkPage; control?: SettingsControl };

/** A settings link's address, as a pattern source, so every reader agrees on what one is. */
export const SETTINGS_LINK_HREF = "settings:([a-z-]{1,32})(?:/([a-z-]{1,32}))?";

const SETTINGS_LINK = new RegExp(`^${SETTINGS_LINK_HREF}$`);

/**
 * Where a `settings:` link goes. An unknown page opens General, and a control the page no longer
 * has opens just the page, so an old message still lands somewhere useful.
 */
export function settingsLinkTarget(href: string | undefined): SettingsLinkTarget | undefined {
  const match = href ? SETTINGS_LINK.exec(href) : null;
  if (!match) return undefined;
  const page = Object.hasOwn(SETTINGS_LINKS, match[1]!)
    ? (match[1] as SettingsLinkPage)
    : "general";
  const control = (SETTINGS_LINKS[page] as readonly string[]).find((id) => id === match[2]);
  return control ? { page, control: control as SettingsControl } : { page };
}

/** Whether `value` names a control some settings link can point at. */
export function isSettingsControl(value: string | null | undefined): value is SettingsControl {
  return Object.values(SETTINGS_LINKS).some((controls) =>
    (controls as readonly string[]).includes(value ?? ""),
  );
}
