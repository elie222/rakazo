import { Trans, useLingui } from "@lingui/react/macro";
import {
  FEEDBACK_DESCRIPTION_MAX_LENGTH,
  FEEDBACK_ISSUE_URL,
  SUPPORT_EMAIL,
} from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { Check, ExternalLink, Mail } from "lucide-react";
import { useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSave } from "../../lib/query/query";

type FeedbackKind = "feedback" | "bug";

export function FeedbackDialog({
  billingEnabled,
  open,
  onOpenChange,
}: {
  billingEnabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const [copied, copy] = useCopyText();
  const isDesktop = Boolean(desktopBridge());
  const [kind, setKind] = useState<FeedbackKind>("feedback");
  const [description, setDescription] = useState("");
  const submit = useSave({
    save: (payload: { kind: FeedbackKind; description: string }, rpc) =>
      rpc.feedback.submit(payload),
    failed: t`Could not send feedback`,
    onSaved: () => {
      toast.success(t`Thanks for your feedback`);
      setDescription("");
      setKind("feedback");
      submit.reset();
      onOpenChange(false);
    },
  });
  const saving = submit.pending;

  function handleOpenChange(next: boolean) {
    if (saving) return;
    onOpenChange(next);
    if (!next) {
      setDescription("");
      setKind("feedback");
      submit.reset();
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <Trans>Send feedback</Trans>
          </DialogTitle>
        </DialogHeader>
        {billingEnabled ? (
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = description.trim();
              if (trimmed) submit.run({ kind, description: trimmed });
            }}
          >
            <ToggleGroup
              aria-label={t`Type`}
              value={[kind]}
              onValueChange={([next]) => {
                if (next === "feedback" || next === "bug") setKind(next);
              }}
              disabled={saving}
              spacing={1}
              variant="segmented"
              className="grid w-full grid-cols-2"
            >
              <ToggleGroupItem value="feedback">
                <Trans>Feedback</Trans>
              </ToggleGroupItem>
              <ToggleGroupItem value="bug">
                <Trans>Bug</Trans>
              </ToggleGroupItem>
            </ToggleGroup>
            <Textarea
              aria-label={t`Message`}
              rows={4}
              maxLength={FEEDBACK_DESCRIPTION_MAX_LENGTH}
              placeholder={t`What happened or what would you like to see?`}
              value={description}
              disabled={saving}
              autoFocus
              onChange={(event) => setDescription(event.target.value)}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                disabled={saving}
                onClick={() => handleOpenChange(false)}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={saving || !description.trim()}>
                {saving ? <Trans>Sending…</Trans> : <Trans>Send</Trans>}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="flex flex-col gap-2">
            <a
              className={`${buttonVariants({ variant: "secondary", size: "lg" })} w-full justify-start gap-2.5`}
              href={FEEDBACK_ISSUE_URL}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink
                aria-hidden="true"
                className="text-muted-foreground"
                strokeWidth={1.75}
              />
              <Trans>Open a GitHub issue</Trans>
            </a>
            {isDesktop ? (
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="w-full justify-start gap-2.5"
                onClick={() => copy(SUPPORT_EMAIL)}
              >
                {copied ? (
                  <Check aria-hidden="true" className="text-muted-foreground" strokeWidth={1.75} />
                ) : (
                  <Mail aria-hidden="true" className="text-muted-foreground" strokeWidth={1.75} />
                )}
                <Trans>Email us</Trans>
                <span className="ms-auto text-body-sm text-muted-foreground">
                  {copied ? <Trans>Copied</Trans> : SUPPORT_EMAIL}
                </span>
              </Button>
            ) : (
              <a
                className={`${buttonVariants({ variant: "secondary", size: "lg" })} w-full justify-start gap-2.5`}
                href={`mailto:${SUPPORT_EMAIL}`}
              >
                <Mail aria-hidden="true" className="text-muted-foreground" strokeWidth={1.75} />
                <Trans>Email us</Trans>
                <span className="ms-auto text-body-sm text-muted-foreground">{SUPPORT_EMAIL}</span>
              </a>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
