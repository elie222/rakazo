import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, DialogContent, DialogTitle, Input } from "@rakazo/ui-web";
import { useState, useTransition } from "react";
import type { RpcClient } from "../../../lib/query/rpc";

type Session = { sandboxId: string; id: string };

export function DevTerminal({ botId, rpc }: { botId: string; rpc: RpcClient }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [busy, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);
  const [targets, setTargets] = useState<{ sandboxId: string; name: string | null }[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [screen, setScreen] = useState("");
  function run(
    action: "list" | "open" | "read" | "send" | "close",
    target: Session | null = session,
    line?: string,
  ) {
    if (busy) return;
    startTransition(async () => {
      setFailed(false);
      try {
        if (action === "list") {
          setOpen(true);
          setTargets([]);
          setTargets(await rpc.computer.devTerminals({ botId }));
        } else if (target) {
          const result = await rpc.computer.devTerminal({ botId, ...target, action, line });
          setSession(target);
          setScreen(result.screen);
        }
      } catch {
        setFailed(true);
      } finally {
        if (action === "close") {
          setScreen("");
          setSession(null);
          setOpen(false);
        }
      }
    });
  }
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => void run("list")}>
        <Trans>Sandbox terminal</Trans>
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!value) void run("close");
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogTitle>
            <Trans>Sandbox terminal</Trans>
          </DialogTitle>
          {failed && (
            <p role="alert">
              <Trans>Could not reach the terminal. Check the sandbox and try again.</Trans>
            </p>
          )}
          {!session ? (
            <>
              <p>
                <Trans>
                  Use a fresh sandbox you trust. Input and output stay out of chat, but existing
                  processes can read your session and the bot can use saved logins afterwards.
                  Opening a terminal disables template saves for this sandbox.
                </Trans>
              </p>
              {targets.map((target) => (
                <Button
                  variant="secondary"
                  key={target.sandboxId}
                  disabled={busy}
                  onClick={() =>
                    void run("open", { sandboxId: target.sandboxId, id: crypto.randomUUID() })
                  }
                >
                  {target.name}
                  <span className="text-muted-foreground">{target.sandboxId}</span>
                </Button>
              ))}
              {!busy && !failed && !targets.length && (
                <p>
                  <Trans>No active sandboxes for this bot.</Trans>
                </p>
              )}
            </>
          ) : (
            <>
              <p>
                <Trans>
                  Send one line at a time. Refresh for new output. Bot commands pause for up to 10
                  minutes.
                </Trans>
              </p>
              <pre
                dir="ltr"
                className="max-h-[50vh] overflow-auto rounded-lg bg-black p-3 text-xs text-white select-text"
              >
                {screen}
              </pre>
              <form
                className="flex gap-2"
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy) return;
                  const field = event.currentTarget.elements.namedItem("line") as HTMLInputElement;
                  const line = field.value;
                  field.value = "";
                  void run("send", session, line);
                }}
              >
                <Input
                  type="password"
                  name="line"
                  maxLength={8192}
                  autoComplete="new-password"
                  aria-label={t`Terminal input`}
                  placeholder={t`Command or sign-in code`}
                />
                <Button type="submit" disabled={busy}>
                  <Trans>Send</Trans>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void run("read")}
                >
                  <Trans>Refresh</Trans>
                </Button>
              </form>
              <Button variant="secondary" disabled={busy} onClick={() => void run("close")}>
                <Trans>End session</Trans>
              </Button>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
