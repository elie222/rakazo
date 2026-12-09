import { Trans, useLingui } from "@lingui/react/macro";
import { BrowserEgressHosts } from "@rakazo/contracts";
import { Button, FieldError, Label, Textarea, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

export function BrowserRoutingSetting({ botId }: { botId: string }) {
  const { t } = useLingui();
  const device = desktopBridge()?.device;
  const query = useSpaceQueries().bots.browserEgress.queryOptions({ input: { botId } });
  const setting = useQuery(query);
  const [open, setOpen] = useState(false);
  const [hosts, setHosts] = useState("");
  const inputId = useId();
  const errorId = useId();
  const sites = BrowserEgressHosts.safeParse(hosts.split(/[\s,]+/).filter(Boolean));
  const invalid = !sites.success && hosts.trim() !== "";
  const save = useSave({
    save: async (value: string[] | null, rpc) => {
      if (!value) {
        await rpc.bots.clearBrowserEgress({ botId });
        return true;
      }
      if (!(await device?.state())?.deviceId) {
        throw new Error(t`Pair this computer in Computers settings first.`);
      }
      return Boolean(await device?.setBrowserEgress?.(botId, value));
    },
    stale: [query.queryKey],
    failed: t`Could not save browser routing`,
    onSaved: (changed) => {
      if (!changed) return;
      setOpen(false);
      toast.success(t`Saved`);
    },
  });

  const eligible = setting.data?.available === true;
  const available = Boolean(device?.setBrowserEgress && eligible);
  const saved = setting.data?.setting;
  if (!available && !saved) return null;
  return (
    <div className="flex min-h-12 items-center justify-between gap-3 text-body">
      <span>
        <Trans>Browser routing</Trans>
      </span>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          setHosts(saved?.hosts.join("\n") ?? "");
          setOpen(true);
        }}
      >
        {saved && eligible ? <Trans>Paired computer</Trans> : <Trans>Cloud</Trans>}
      </Button>
      <ConfirmDialog
        open={open}
        onCancel={() => setOpen(false)}
        title={
          available ? <Trans>Browse through this computer</Trans> : <Trans>Browser routing</Trans>
        }
        description={
          available ? (
            <Trans>
              If this computer is offline when a run starts, the bot browses from the cloud.
            </Trans>
          ) : undefined
        }
        variant="default"
        busy={save.pending}
        confirmDisabled={available ? !sites.success : !saved}
        confirmLabel={available ? <Trans>Save</Trans> : <Trans>Use cloud only</Trans>}
        onConfirm={() => {
          if (available && sites.success) save.run([...new Set(sites.data)]);
          if (!available && saved) save.run(null);
        }}
      >
        <div className="space-y-2">
          <Label htmlFor={inputId}>
            <Trans>Only these sites (optional)</Trans>
          </Label>
          <Textarea
            id={inputId}
            value={hosts}
            onChange={(event) => setHosts(event.target.value)}
            placeholder={t`All public sites`}
            disabled={!available || save.pending}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
          />
          {invalid ? (
            <FieldError id={errorId}>
              <Trans>Enter up to 20 site names such as www.example.com.</Trans>
            </FieldError>
          ) : null}
          {available && saved ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={save.pending}
              onClick={() => save.run(null)}
            >
              <Trans>Use cloud only</Trans>
            </Button>
          ) : null}
        </div>
      </ConfirmDialog>
    </div>
  );
}
