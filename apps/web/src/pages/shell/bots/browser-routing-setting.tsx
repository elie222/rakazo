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
  const setting = useQuery({ ...query, enabled: Boolean(device?.setBrowserEgress) });
  const [open, setOpen] = useState(false);
  const [hosts, setHosts] = useState("");
  const inputId = useId();
  const errorId = useId();
  const sites = BrowserEgressHosts.safeParse(hosts.split(/[\s,]+/).filter(Boolean));
  const invalid = !sites.success && hosts.trim() !== "";
  const save = useSave({
    save: async (value: string[] | null, rpc) => {
      if (!value) {
        await rpc.bots.setBrowserEgress({ botId, setting: null });
        if ((await device?.state())?.deviceId === setting.data?.setting?.deviceId)
          await device?.setBrowserEgress?.(botId, null);
        return true;
      }
      if (!(await device?.state())?.deviceId) {
        throw new Error(t`Pair this computer in Computers settings first.`);
      }
      const deviceId = await device?.setBrowserEgress?.(botId, value);
      if (!deviceId) return false;
      await rpc.bots.setBrowserEgress({ botId, setting: { deviceId, hosts: value } });
      return true;
    },
    stale: [query.queryKey],
    failed: t`Could not save browser routing`,
    onSaved: (changed) => {
      if (!changed) return;
      setOpen(false);
      toast.success(t`Saved`);
    },
  });

  if (!device?.setBrowserEgress || (!setting.data?.available && !setting.data?.setting))
    return null;
  const available = setting.data.available;
  const saved = setting.data.setting;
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
        {saved ? <Trans>Paired computer</Trans> : <Trans>Cloud</Trans>}
      </Button>
      <ConfirmDialog
        open={open}
        onCancel={() => setOpen(false)}
        title={<Trans>Browse through this computer</Trans>}
        description={
          <Trans>
            If this computer is offline when a run starts, the bot browses from the cloud.
          </Trans>
        }
        variant="default"
        busy={save.pending}
        confirmDisabled={!available || !sites.success}
        confirmLabel={<Trans>Save</Trans>}
        onConfirm={() => {
          if (available && sites.success) save.run([...new Set(sites.data)]);
        }}
      >
        <div className="space-y-2">
          <Label htmlFor={inputId}>
            <Trans>Approved sites</Trans>
          </Label>
          <Textarea
            id={inputId}
            value={hosts}
            onChange={(event) => setHosts(event.target.value)}
            placeholder="www.example.com"
            disabled={!available || save.pending}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
          />
          {invalid ? (
            <FieldError id={errorId}>
              <Trans>Enter up to 20 site names such as www.example.com.</Trans>
            </FieldError>
          ) : null}
          {saved ? (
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
