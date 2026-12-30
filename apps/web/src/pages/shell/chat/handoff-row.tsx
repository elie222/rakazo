import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";

/** A handoff in a group: who messaged whom, with the message itself behind a click. */
export function HandoffRow({ from, to, text }: { from: string; to: string; text: string }) {
  const { t } = useLingui();
  return (
    <Collapsible className="flex min-w-0 max-w-full flex-col items-center">
      <CollapsibleTrigger
        data-testid="handoff-row"
        className="max-w-full truncate rounded-full px-2.5 py-1 text-body-sm text-muted-foreground transition-colors hover:text-foreground/75 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        {t`${from} messaged ${to}`}
      </CollapsibleTrigger>
      {/* No height animation, so Find can scroll to a match as soon as it opens. */}
      <CollapsibleContent hiddenUntilFound data-handoff="" className="w-full transition-none">
        <div
          dir="auto"
          className="mt-1 min-w-0 rounded-2xl bg-muted px-4 py-2.5 text-body-lg text-foreground"
        >
          <ChatMarkdown>{text}</ChatMarkdown>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
