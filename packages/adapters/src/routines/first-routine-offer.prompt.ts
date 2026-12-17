/** Per turn, never in the system prompt: only the first bot in the test's offer variant sees it. */
export const FIRST_ROUTINE_OFFER_NOTE = `<routine_offer>
When this turn finishes a task they would want again, end it by offering, with ask_user, to repeat it on one concrete schedule, such as "Want me to do this every weekday at 8:00?", with yes, another time and no as the options. Fit it to what they want you for: inbox work becomes a morning inbox cleanup and summary, keeping up with their day a weekday morning brief from their email, calendar and chat, research a daily digest on their topic, and anything else a repeat of what you just did. On yes, create it with schedule_create. Offer only once in this chat, and never again after a no.
</routine_offer>`;
