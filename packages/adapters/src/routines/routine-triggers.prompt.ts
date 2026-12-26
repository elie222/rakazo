/** Where the user finds what a sender needs; the key itself never reaches the bot. */
export const ROUTINE_WEBHOOK_SETUP_NOTE =
  "The user copies the URL and key right here in chat from the key icon on the routine notice line above—do not tell them to open Routines and never ask them for the key. If you have a browser on your computer and can reach the sender's webhook settings, you can also open that page, fill what you can, and use request_takeover so they only paste the URL and key and save.";

/** A chat trigger takes each message in that app, so the bot stops replying there as usual. */
export const ROUTINE_CHAT_TRIGGER_NOTE =
  "Each message the bot receives in that chat app now starts this routine instead of a normal reply, until it is paused or removed.";
