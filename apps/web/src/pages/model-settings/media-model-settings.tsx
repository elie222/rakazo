import { Trans, useLingui } from "@lingui/react/macro";
import { useMediaModelPicker } from "@rakazo/chat-ui/settings";
import type { MediaModelOption, MediaModelRole, SettingsScope } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Label,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { spaceQueries, useSave } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import type { RoleModelOption } from "./role-model-picker";
import { RoleModelPicker, rolePickerTrigger } from "./role-model-picker";

const pickerOption = (option: MediaModelOption): RoleModelOption => ({
  provider: option.provider,
  providerName: option.connectionLabel,
  id: option.modelId,
  label: option.label,
  billing: "api_key",
  credentialId: option.credentialId,
});

export function useMediaModels({
  userId,
  spaceId,
  scope,
  connectionIds,
  mainModelKey,
  enabled = true,
}: {
  userId?: string;
  spaceId?: string;
  scope: SettingsScope;
  connectionIds: readonly string[];
  mainModelKey?: string;
  enabled?: boolean;
}) {
  const rpc = useSpaceRpc();
  const queries = spaceQueries(userId ?? "", spaceId ?? "");
  const input = { expectedUserId: userId, scope };
  return useQuery({
    queryKey: [...queries.models.media.queryKey({ input }), connectionIds, mainModelKey],
    queryFn: () => rpc.models.media(input, { context: { spaceId: spaceId! } }),
    enabled: Boolean(enabled && userId && spaceId),
  });
}

/** The image and video models bots use, shown once one of the member's connections makes them. */
export function MediaModelSettings({
  userId,
  spaceId,
  scope,
  connectionIds,
  mainModelKey,
}: {
  userId: string;
  spaceId: string;
  scope: SettingsScope;
  /** The member's connections, whose models these lists offer. */
  connectionIds: readonly string[];
  /** Changes when the main model changes so main-model image fallback refreshes. */
  mainModelKey?: string;
}) {
  const { t } = useLingui();
  const queries = spaceQueries(userId, spaceId);
  const { data } = useMediaModels({ userId, spaceId, scope, connectionIds, mainModelKey });
  const pickers = {
    image: useMediaModelPicker(data?.image, t`Enter image model ID…`),
    video: useMediaModelPicker(data?.video, t`Enter video model ID…`),
  };
  const save = useSave({
    failed: t`Something went wrong. Try again.`,
    stale: [queries.models.media.key()],
    save: (choice: { role: MediaModelRole; option: MediaModelOption | null }, client) =>
      client.models.setMedia({
        role: choice.role,
        credentialId: choice.option?.credentialId ?? null,
        modelId: choice.option?.modelId ?? null,
        expectedUserId: userId,
        scope,
      }),
    onSaved: (_, input) => {
      pickers[input.role].close();
    },
  });
  const titles: Record<MediaModelRole, string> = { image: t`Image model`, video: t`Video model` };
  return (["image", "video"] as const).map((role) => {
    const view = data?.[role];
    const picker = pickers[role];
    const options = picker.options;
    if (!view || !options.length) return null;
    const isPendingRole = save.pending && save.input?.role === role;
    const shown = isPendingRole
      ? save.input?.option
      : view.options.find(
          (option) =>
            option.credentialId === view.selected?.credentialId &&
            option.modelId === view.selected.modelId,
        );
    const emptyLabel = view.usesMainModel ? t`Same as main model` : t`None`;
    if (picker.connection) {
      const choice = picker.choice;
      return (
        <SettingsGroup key={role} title={titles[role]} className="mb-8">
          <form
            className="grid gap-3 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (choice && !save.pending) save.run({ role, option: choice });
            }}
          >
            <Label
              htmlFor={`custom-${role}-model`}
            >{t`Model ID for ${picker.connection.connectionLabel}`}</Label>
            <Input
              id={`custom-${role}-model`}
              autoFocus
              maxLength={200}
              autoComplete="off"
              value={picker.modelId}
              onChange={(event) => picker.setModelId(event.target.value)}
              disabled={save.pending}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" disabled={save.pending} onClick={picker.close}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={!choice || save.pending}>
                <Trans>Save</Trans>
              </Button>
            </div>
          </form>
        </SettingsGroup>
      );
    }
    return (
      <SettingsGroup
        key={role}
        as="ol"
        title={titles[role]}
        className="mb-8"
        data-testid={`model-role-${role}`}
      >
        <li className="flex min-h-[52px] items-center gap-2.5 py-2 ps-3 pe-2">
          <RoleModelPicker
            trigger={rolePickerTrigger(shown?.label ?? emptyLabel, shown?.connectionLabel)}
            label={t`Change ${titles[role]}`}
            options={options.map(pickerOption)}
            current={
              shown
                ? {
                    provider: shown.provider,
                    modelId: shown.modelId,
                    credentialId: shown.credentialId,
                  }
                : undefined
            }
            defaultOption={shown ? { label: emptyLabel } : undefined}
            providers={[]}
            disabled={save.pending}
            onPick={(picked) => {
              if (!picked) {
                save.run({ role, option: null });
                return;
              }
              if (!picked.id && picked.credentialId) {
                picker.edit(picked.credentialId);
                return;
              }
              const option = view.options.find(
                (entry) =>
                  entry.credentialId === picked.credentialId && entry.modelId === picked.id,
              );
              if (option) save.run({ role, option });
            }}
            onConnect={() => undefined}
          />
          {shown ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="shrink-0 text-muted-foreground"
                    aria-label={t`${titles[role]} options`}
                    disabled={save.pending}
                  />
                }
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[200px]">
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => save.run({ role, option: null })}
                >
                  <Trans>Remove</Trans>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </li>
      </SettingsGroup>
    );
  });
}
