import { releases } from "virtual:release-notes";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown, LinkFaviconsContext } from "@rakazo/chat-ui/web";
import { CHANGELOG_URL } from "@rakazo/contracts";
import {
  buttonVariants,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  SectionHeading,
} from "@rakazo/ui-web";

export function WhatsNewDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useLingui();
  const day = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: "UTC" });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md" aria-describedby={undefined} data-testid="whats-new-dialog">
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle>{t`What's new`}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-6 pb-6">
          <LinkFaviconsContext.Provider value={null}>
            {releases.map((release) => (
              <section key={release.version}>
                <div className="mb-3 flex items-baseline justify-between gap-4">
                  <SectionHeading as="h3" variant="heading">
                    {release.version}
                  </SectionHeading>
                  {release.date ? (
                    <time dateTime={release.date} className="text-body-sm text-muted-foreground">
                      {day.format(new Date(release.date))}
                    </time>
                  ) : null}
                </div>
                <div lang="en" dir="ltr">
                  <ChatMarkdown>{release.body}</ChatMarkdown>
                </div>
              </section>
            ))}
          </LinkFaviconsContext.Provider>
          <a
            className={`${buttonVariants({ variant: "secondary" })} self-center`}
            href={CHANGELOG_URL}
            target="_blank"
            rel="noreferrer"
          >
            <Trans>Changelog</Trans>
          </a>
        </div>
      </DialogContent>
    </Dialog>
  );
}
