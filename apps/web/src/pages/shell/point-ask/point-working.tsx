import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { GroupAvatar } from "@rakazo/ui-web";

export function pointPhrase(
  activity: string,
): ["service", string] | "computer" | "reading" | "done" {
  if (/^(?:Running on your computer|Looking at (?!the screen$))/.test(activity)) return "computer";
  if (/^(?:Searching|Reading|Opening page)/.test(activity)) return "reading";
  const service =
    /^Using service: (.+)$/.exec(activity)?.[1] ?? /^Using ([^:,]+): /.exec(activity)?.[1];
  return service ? ["service", service] : "done";
}

export function PointWorking({
  bots,
  activity,
  retrying,
  messages,
}: {
  bots: GroupAvatarMember[];
  activity: string | undefined;
  retrying?: boolean;
  messages: readonly Pick<ThreadMessage, "id" | "blocks">[];
}) {
  const { t } = useLingui();
  const worked = messages.some(
    (message) =>
      message.id.startsWith("progress:") && message.blocks.some((block) => block.kind === "steps"),
  );
  if (!activity && !worked)
    return (
      <div role="status" data-testid="point-working" className="flex min-h-10 items-center px-1">
        <span role="img" aria-label={t`Thinking…`} className="point-bounce shrink-0">
          <GroupAvatar members={bots} size={24} />
        </span>
      </div>
    );
  const phrase = activity ? pointPhrase(activity) : "done";
  const label = retrying
    ? activity
    : Array.isArray(phrase)
      ? t`Working in ${phrase[1]}`
      : phrase === "computer"
        ? t`Working on your computer`
        : phrase === "reading"
          ? t`Doing some reading`
          : t`Putting it together`;
  return (
    <div
      role="status"
      data-testid="point-working"
      className="flex min-h-10 min-w-0 items-center gap-3 px-1"
    >
      <span aria-hidden="true" className="point-dots flex shrink-0 items-center gap-1">
        <span />
        <span />
        <span />
      </span>
      <span key={label} dir="auto" className="point-shimmer min-w-0 truncate text-body-lg">
        {label}
      </span>
    </div>
  );
}
