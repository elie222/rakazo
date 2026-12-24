import { Trans, useLingui } from "@lingui/react/macro";
import type { RakazoDesktop } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  FieldError,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, MousePointer2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useSave } from "../../../lib/query/query";
import { useEventListener } from "../../../lib/use-event-listener";
import { keyLabels, POINT_SETTINGS_KEY, PointShortcut } from "../../settings/PointShortcut";
import "./point-ask-demo.css";

type Bridge = NonNullable<RakazoDesktop["pointAskSettings"]>;
type Action = Parameters<NonNullable<Bridge["setup"]>>[0];

function Demo({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className="point-demo relative overflow-hidden rounded-lg border border-border bg-muted/50"
      aria-hidden="true"
      dir="ltr"
    >
      <div className="absolute inset-x-[7%] top-[10%] bottom-[10%] overflow-hidden rounded-lg border border-border bg-background shadow-sm">
        <div className="flex h-[18%] items-center gap-1 border-b border-border px-2">
          <span className="size-1 rounded-full bg-foreground/30" />
          <span className="size-1 rounded-full bg-foreground/20" />
          <span className="size-1 rounded-full bg-foreground/15" />
        </div>
        <div className="flex h-[82%]">
          <div className="flex w-1/4 flex-col gap-[12%] border-r border-border bg-muted/50 p-[4%]">
            <div className="h-[8%] rounded bg-foreground/30" />
            <div className="h-[8%] w-3/4 rounded bg-foreground/15" />
            <div className="h-[8%] rounded bg-foreground/15" />
          </div>
          <div className="w-3/4 p-[5%]">
            <div className="mb-[5%] h-[10%] w-2/5 rounded bg-foreground/40" />
            <div className="point-target -mx-[4%] flex h-[52%] flex-col justify-around rounded-md border border-foreground/60 bg-foreground/10 p-[3%]">
              <div className="h-[16%] rounded bg-foreground/25" />
              <div className="h-[16%] w-4/5 rounded bg-foreground/25" />
            </div>
          </div>
        </div>
      </div>
      <MousePointer2 className="point-pointer absolute top-[44%] left-[56%] size-[17%] fill-foreground stroke-background drop-shadow-sm" />
      {!compact && (
        <div className="point-question absolute bottom-[10%] left-[30%] flex w-[62%] items-center justify-between rounded-full border border-border bg-popover py-1 pe-1 ps-3 text-label shadow-md">
          <Trans>Summarize this</Trans>
          <span className="rounded-full bg-primary p-1 text-primary-foreground">
            <ArrowUp className="size-3.5" />
          </span>
        </div>
      )}
    </div>
  );
}

export function PointAskOffer({ visible }: { visible: boolean }) {
  const desktop = desktopBridge();
  const bridge = desktop?.pointAskSettings;
  return bridge?.setup ? (
    <Offer
      visible={visible}
      bridge={bridge}
      setup={bridge.setup}
      apple={desktop?.platform === "darwin"}
    />
  ) : null;
}

function Offer({
  visible,
  bridge,
  setup,
  apple,
}: {
  visible: boolean;
  bridge: Bridge;
  setup: NonNullable<Bridge["setup"]>;
  apple: boolean;
}) {
  const { t } = useLingui();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const { data: saved, refetch } = useQuery({
    queryKey: POINT_SETTINGS_KEY,
    queryFn: () => bridge.get(),
  });
  useEffect(
    () =>
      bridge.onSetup?.(() => {
        setConflict(false);
        setOpen(true);
        void refetch();
      }),
    [bridge, refetch],
  );
  const change = useSave({
    save: async ({ action, accelerator }: { action: Action; accelerator?: string }) => {
      const next = await setup(action, accelerator);
      if (!next && action !== "try") throw new Error("Point and Ask setup unavailable");
      return next;
    },
    onSaved: (next) => {
      if (!next) {
        setConflict(true);
        setOpen(true);
        return;
      }
      client.setQueryData(POINT_SETTINGS_KEY, next);
      setConflict(false);
      setOpen(next.setup === "intro" || next.setup === "permissions");
    },
    onFailed: () => {
      void refetch();
      toast.error(t`Couldn't finish setup. Try again.`);
    },
  });
  const unavailable = conflict || (saved?.shortcut && !saved.registered);
  const permissions =
    !unavailable && saved?.setup === "permissions" ? saved.permissions : undefined;
  const ready = open && permissions?.accessibility && permissions.screen;
  const finish = change.run;
  useEffect(() => {
    if (ready && !change.pending && !change.error) finish({ action: "finish" });
  }, [ready, change.pending, change.error, finish]);
  useEventListener(open && permissions ? window : null, "focus", () => void refetch());
  if (!saved) return null;
  const busy = change.pending;
  const run = (action: Action, accelerator?: string) => change.run({ action, accelerator });
  const permission = permissions?.accessibility ? "screen" : "accessibility";
  const showCard = visible && !saved.setup && !saved.shortcut;
  return (
    <>
      {showCard && (
        <section className="relative mx-2.5 rounded-xl border border-border bg-card p-3 text-card-foreground">
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute end-2 top-2"
            aria-label={t`Dismiss`}
            disabled={busy}
            onClick={() => run("dismiss")}
          >
            <X />
          </Button>
          <p className="pe-6 text-body-sm font-medium">
            <Trans>Point and Ask</Trans>
          </p>
          <p className="mt-0.5 mb-2 text-label text-muted-foreground">
            <Trans>Ask your bot about anything on your screen.</Trans>
          </p>
          <Demo compact />
          <Button
            className="mt-2.5 w-full justify-between"
            size="sm"
            disabled={busy}
            onClick={() => run("try", saved.accelerator)}
          >
            <Trans>Try it</Trans>
            <span dir="ltr" className="truncate text-caption opacity-80">
              {keyLabels(saved.accelerator, apple).join(apple ? " " : " + ")}
            </span>
          </Button>
        </section>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) {
            setOpen(false);
            change.reset();
            if (permissions) void setup("close");
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogTitle className="pe-6">
            {permissions ? (
              permission === "screen" ? (
                <Trans>Screen Recording</Trans>
              ) : (
                <Trans>Accessibility</Trans>
              )
            ) : (
              <Trans>Point and Ask</Trans>
            )}
          </DialogTitle>
          {permissions ? (
            <>
              <DialogDescription>
                {permission === "screen" ? (
                  <Trans>
                    Let Rakazo include a picture when you select an area. You can still pick text
                    without this permission.
                  </Trans>
                ) : (
                  <Trans>
                    Allow Rakazo to identify the text and controls you point to in other apps.
                  </Trans>
                )}
              </DialogDescription>
              <Button disabled={busy} onClick={() => run(ready ? "finish" : permission)}>
                {ready ? <Trans>Continue</Trans> : <Trans>Open System Settings</Trans>}
              </Button>
              {permission === "screen" && !ready && (
                <Button variant="ghost" disabled={busy} onClick={() => run("finish")}>
                  <Trans>Skip for now</Trans>
                </Button>
              )}
            </>
          ) : (
            <>
              <Demo />
              <DialogDescription>
                <Trans>
                  Press the shortcut in another app, click what you want to ask about, then type
                  your question.
                </Trans>
              </DialogDescription>
              <div className="flex items-center justify-center gap-2">
                <PointShortcut
                  apple={apple}
                  accelerator={saved.accelerator}
                  pending={busy}
                  onChange={(key) => run("try", key)}
                />
              </div>
              {unavailable && (
                <FieldError>
                  <Trans>That shortcut is unavailable. Choose another one.</Trans>
                </FieldError>
              )}
              <Button disabled={busy || unavailable} onClick={() => run("continue")}>
                <Trans>Continue</Trans>
              </Button>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
