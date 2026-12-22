import { Trans } from "@lingui/react/macro";
import { meetingSetup } from "@rakazo/i18n/meeting";
import { SectionHeading } from "@rakazo/ui-web";

export function MeetingSetup({ reason }: { reason: Parameters<typeof meetingSetup>[0] }) {
  const { title, description, url } = meetingSetup(reason);
  return (
    <section className="space-y-1 not-first:border-t not-first:pt-4">
      <SectionHeading variant="title">{title}</SectionHeading>
      <p className="text-body-sm text-muted-foreground">
        {description}{" "}
        <a
          className="text-foreground underline underline-offset-2"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          <Trans>Setup guide</Trans>
        </a>
      </p>
    </section>
  );
}
