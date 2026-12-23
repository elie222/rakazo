/** The persistent sidebar shares a portrait tablet with the chat; focusing the composer hides it. */
export function hidesSidebarForPortraitComposer({
  persistentSidebar,
  portrait,
  composerFocused,
}: {
  persistentSidebar: boolean;
  portrait: boolean;
  composerFocused: boolean;
}): boolean {
  return persistentSidebar && portrait && composerFocused;
}

export function isComposerField(target: EventTarget | null): boolean {
  return target instanceof HTMLTextAreaElement && target.name === "chat-message";
}
