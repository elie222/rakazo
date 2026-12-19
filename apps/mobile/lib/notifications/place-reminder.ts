import type { ReminderTarget } from "./place-reminder-flow";

// Metro selects place-reminder.ios.ts on iPhone.
export const canSetPlaceReminder = false;

export function showPlaceReminder(_target: ReminderTarget) {}

export async function clearPlaceReminder(_sameAccount: boolean) {}
