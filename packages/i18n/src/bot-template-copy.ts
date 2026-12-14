import { i18n as defaultI18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { BotTemplate } from "@rakazo/contracts";

type BotTemplateCopy = Pick<BotTemplate, "name" | "summary" | "sample">;

/**
 * Each template's name, summary and sample in the app's language. The English here must match
 * `BOT_TEMPLATES` (a test checks); a template without copy here shows the server's English.
 */
export function botTemplateCopy(template: BotTemplate, i18n = defaultI18n): BotTemplateCopy {
  switch (template.id) {
    case "morning-briefing":
      return {
        name: i18n._(msg`Morning briefing`),
        summary: i18n._(msg`Your day at a glance, every weekday morning`),
        sample: i18n._(msg`**Thursday**

**Calendar**
- 10:00 Design review, moved to 11:30
- 14:00 Call with Dana

**Needs you**
- Alex asked for the Q4 numbers by noon
- A contract is waiting for your signature

**Worth knowing**
- Light rain after 4pm
- Two stories on the topics you follow`),
      };
    case "inbox-triage":
      return {
        name: i18n._(msg`Inbox triage`),
        summary: i18n._(msg`Sorts new email and drafts the replies`),
        sample: i18n._(msg`**12 new since 8:00**

**Reply needed**
1. Priya wants to move Friday's review. Draft: "Friday works if we start at 2."
2. Your card expires on the 30th. Draft ready.
3. Sam asked about the API limits. Draft ready.

**For your information**: a shipping update and a calendar change

**Low priority**: 7 newsletters and notifications`),
      };
    case "pr-reviewer":
      return {
        name: i18n._(msg`PR reviewer`),
        summary: i18n._(msg`Reviews pull requests waiting on you`),
        sample: i18n._(msg`**2 pull requests are waiting on you**

**#482 Add retry to webhook delivery**
- Retries on 404 too, so a deleted endpoint is retried five times. Retry only 5xx and timeouts?
- No test for the backoff cap.

Suggested review: request changes.

**#479 Fix date parsing in reports**
Looks good. Suggested review: approve.`),
      };
    case "topic-watch":
      return {
        name: i18n._(msg`Topic watch`),
        summary: i18n._(msg`A weekly digest of what changed on topics you follow`),
        sample: i18n._(msg`**This week**

**Open-source AI agents**
- A major release adds scheduled tasks (3 days ago)
- Two new comparisons; both call memory the main gap

**competitor.example**
- Pricing: the Team plan went from $20 to $25 per seat

Nothing new on battery recycling.`),
      };
    default:
      return template;
  }
}
