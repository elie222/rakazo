import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import { useState } from "react";

/** A handoff in a group: who messaged whom, with the message itself behind a click. */
export function HandoffRow({ from, to, text }: { from: string; to: string; text: string }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 max-w-full flex-col items-center">
      <button
        type="button"
        data-testid="handoff-row"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="max-w-full truncate rounded-full px-2.5 py-1 text-body-sm text-muted-foreground transition-colors hover:text-foreground/75 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        {t`${from} messaged ${to}`}
      </button>
      {open ? (
        <div
          dir="auto"
          className="mt-1 w-full min-w-0 rounded-2xl bg-muted px-4 py-2.5 text-body-lg text-foreground"
        >
          <ChatMarkdown>{text}</ChatMarkdown>
        </div>
      ) : null}
    </div>
  );
}
