import { createStoredPreference } from "./stored-preference";

export const RECENTS_VIEWS = ["list", "week", "month", "year"] as const;
export type RecentsView = (typeof RECENTS_VIEWS)[number];

export function isRecentsView(value: string | null): value is RecentsView {
  return (RECENTS_VIEWS as readonly string[]).includes(value ?? "");
}

/** The view Recents opens in: the one used last on this device, Month at first. */
export const recentsViewPreference = createStoredPreference<RecentsView>({
  key: "rakazo.recents-view",
  parse: (raw) => (isRecentsView(raw) ? raw : "month"),
  serialize: (view) => (view === "month" ? null : view),
});
