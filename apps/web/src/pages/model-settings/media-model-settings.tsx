import { Trans, useLingui } from "@lingui/react/macro";
import type {
  MediaModelChoice,
  MediaModelOption,
  MediaModelRole,
  SettingsScope,
} from "@rakazo/contracts";
import { MAX_MODEL_BACKUPS } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { GripVertical, MoreHorizontal, Plus } from "lucide-react";
import { useState } from "react";
import { spaceQueries, useSave } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import type { RoleModelOption } from "./role-model-picker";
import { RoleModelPicker, rolePickerTrigger } from "./role-model-picker";

let blankImage: HTMLImageElement | undefined;
const emptyDragImage = () => {
  blankImage ??= Object.assign(new Image(), {
    src: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==",
  });
  return blankImage;
};

const choiceKey = (choice: MediaModelChoice) => `${choice.credentialId}:${choice.modelId}`;
const sameChoice = (a: MediaModelChoice, b: MediaModelChoice) =>
  a.credentialId === b.credentialId && a.modelId === b.modelId;

const pickerOption = (option: MediaModelOption): RoleModelOption => ({
  provider: option.provider,
  providerName: option.connectionLabel,
  id: option.modelId,
  label: option.label,
  billing: "api_key",
  credentialId: option.credentialId,
});

/** Ordered image and video models, matching Main model's list and fallback pattern. */
export function MediaModelSettings({
  userId,
  spaceId,
  scope,
  connectionIds,
  onManage,
}: {
  userId: string;
  spaceId: string;
  scope: SettingsScope;
  /** The member's connections, whose models these lists offer. */
  connectionIds: readonly string[];
  /** Opens one connection's page, matching Main model's Manage provider action. */
  onManage?: (provider: string, credentialId: string) => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const queries = spaceQueries(userId, spaceId);
  const input = { expectedUserId: userId, scope };
  const { data } = useQuery({
    queryKey: [...queries.models.media.queryKey({ input }), connectionIds],
    queryFn: () => rpc.models.media(input, { context: { spaceId } }),
  });
  const save = useSave({
    stale: [queries.models.media.key()],
    save: (
      patch: {
        role: MediaModelRole;
        primary: MediaModelChoice | null;
        backups: MediaModelChoice[];
      },
      client,
    ) =>
      client.models.setMedia({
        role: patch.role,
        primary: patch.primary,
        backups: patch.backups,
        expectedUserId: userId,
        scope,
      }),
  });
  const [drag, setDrag] = useState<{
    role: MediaModelRole;
    key: string;
    from: MediaModelChoice[];
    order: MediaModelChoice[];
  } | null>(null);

  const titles: Record<MediaModelRole, string> = { image: t`Image model`, video: t`Video model` };
  const optionsLabel = (name: string) => t`${name} options`;
  const number = (index: number) => (
    <span className="grid size-5 shrink-0 place-items-center rounded-md bg-accent text-label text-muted-foreground">
      {index + 1}
    </span>
  );

  const sections = (["image", "video"] as const).map((role) => {
    const view = data?.[role];
    if (!view?.options.length) return null;

    const pendingPatch = save.pending && save.input?.role === role ? save.input : undefined;
    const primary = pendingPatch ? pendingPatch.primary : (view.primary ?? null);
    const backups = pendingPatch ? pendingPatch.backups : (view.backups ?? []);
    const rows = primary ? [primary, ...backups] : backups;
    const displayedRows = drag?.role === role ? drag.order : rows;
    const ordered = rows.length + (primary ? 0 : 1) > 1;
    const rowClass = `flex min-h-[52px] items-center gap-2.5 py-2 pe-2 ${ordered ? "ps-2" : "ps-3"}`;
    const pickerOptions = view.options.map(pickerOption);
    const remainingOptions = pickerOptions.filter(
      (option) =>
        option.credentialId &&
        rows.every(
          (row) => !sameChoice(row, { credentialId: option.credentialId!, modelId: option.id }),
        ),
    );
    const canAdd = remainingOptions.length > 0 && backups.length < MAX_MODEL_BACKUPS;
    const busy = save.pending;

    const optionFor = (choice: MediaModelChoice) =>
      view.options.find((entry) => sameChoice(entry, choice));
    const choiceFromPick = (picked: RoleModelOption | null): MediaModelChoice | null => {
      if (!picked?.credentialId) return null;
      const option = view.options.find(
        (entry) => entry.credentialId === picked.credentialId && entry.modelId === picked.id,
      );
      return option ? { credentialId: option.credentialId, modelId: option.modelId } : null;
    };
    const commit = (nextPrimary: MediaModelChoice | null, nextBackups: MediaModelChoice[]) => {
      const dedupedBackups: MediaModelChoice[] = [];
      for (const item of nextBackups) {
        if (nextPrimary && sameChoice(nextPrimary, item)) continue;
        if (dedupedBackups.some((existing) => sameChoice(existing, item))) continue;
        dedupedBackups.push(item);
      }
      save.run({ role, primary: nextPrimary, backups: dedupedBackups });
    };
    const commitRows = (nextRows: MediaModelChoice[]) => {
      if (primary) {
        commit(nextRows[0] ?? null, nextRows.slice(1));
      } else {
        commit(null, nextRows);
      }
    };
    const canMove = (index: number, target: number) =>
      target >= 0 && target < rows.length && target !== index;
    const move = (index: number, target: number) => {
      if (!canMove(index, target)) return;
      const next = [...rows];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      commitRows(next);
    };
    const dragOver = (target: MediaModelChoice, after: boolean) => {
      if (!drag || drag.role !== role || choiceKey(target) === drag.key) return;
      const order = drag.order.filter((item) => choiceKey(item) !== drag.key);
      const dragged = drag.order.find((item) => choiceKey(item) === drag.key)!;
      order.splice(order.indexOf(target) + (after ? 1 : 0), 0, dragged);
      if (order.some((item, index) => item !== drag.order[index])) setDrag({ ...drag, order });
    };
    const drop = () => {
      const unchanged = (list: MediaModelChoice[]) =>
        list.length === rows.length && list.every((item, index) => sameChoice(item, rows[index]!));
      if (drag && drag.role === role && unchanged(drag.from) && !unchanged(drag.order)) {
        commitRows(drag.order);
      }
      setDrag(null);
    };
    const remove = (index: number) => commitRows(rows.filter((_, item) => item !== index));

    return (
      <section key={role} className="mb-8" data-testid={`model-role-${role}`}>
        <div className="mb-2.5 flex min-h-7 items-center">
          <SectionHeading variant="heading">{titles[role]}</SectionHeading>
        </div>
        <ol className="divide-y divide-border rounded-xl border border-border">
          {primary ? null : (
            <li className={`${rowClass} ${ordered ? "ps-8" : ""}`} data-testid="model-role-default">
              {ordered ? number(0) : null}
              <RoleModelPicker
                trigger={rolePickerTrigger(
                  t`Same as bot’s model`,
                  t`Default when supported · pick one to override`,
                )}
                label={t`Change ${titles[role]}`}
                options={pickerOptions}
                providers={[]}
                disabled={busy}
                onPick={(picked) => {
                  const next = choiceFromPick(picked);
                  if (next) commit(next, backups);
                }}
                onConnect={() => undefined}
              />
            </li>
          )}
          {displayedRows.map((choice, index) => {
            const key = choiceKey(choice);
            const dragged = drag?.role === role && drag.key === key;
            const isPrimary = Boolean(primary) && index === 0;
            const offset = primary ? 0 : 1;
            const option = optionFor(choice);
            const name = option?.label ?? choice.modelId;
            return (
              <li
                key={key}
                className={`${rowClass} ${dragged ? "relative z-10 rounded-lg bg-card shadow-lg ring-1 ring-border" : ""}`}
                data-testid={`model-role-row-${index + offset + 1}`}
                draggable={rows.length > 1 && !busy}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setDragImage(emptyDragImage(), 0, 0);
                  setDrag({ role, key, from: rows, order: rows });
                }}
                onDragEnd={() => setDrag(null)}
                onDragOver={(event) => {
                  if (!drag || drag.role !== role) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  const box = event.currentTarget.getBoundingClientRect();
                  dragOver(choice, event.clientY > box.top + box.height / 2);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  drop();
                }}
              >
                {ordered ? (
                  <>
                    <GripVertical
                      aria-hidden
                      className={`size-3.5 shrink-0 text-muted-foreground/60 ${rows.length > 1 ? "cursor-grab" : "invisible"}`}
                    />
                    {number(index + offset)}
                  </>
                ) : null}
                <RoleModelPicker
                  trigger={rolePickerTrigger(name, option?.connectionLabel)}
                  label={isPrimary ? t`Change ${titles[role]}` : t`Change ${name}`}
                  options={pickerOptions}
                  current={
                    option && {
                      provider: option.provider,
                      modelId: option.modelId,
                      credentialId: option.credentialId,
                    }
                  }
                  defaultOption={isPrimary ? { label: t`Same as bot’s model` } : undefined}
                  providers={[]}
                  disabled={busy}
                  onPick={(picked) => {
                    if (!picked) {
                      if (isPrimary) commit(null, backups);
                      return;
                    }
                    const next = choiceFromPick(picked);
                    if (!next) return;
                    if (isPrimary) {
                      commit(next, backups);
                    } else {
                      const nextRows = rows.map((item, itemIndex) =>
                        itemIndex === index ? next : item,
                      );
                      commitRows(nextRows);
                    }
                  }}
                  onConnect={() => undefined}
                />
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0 text-muted-foreground"
                        aria-label={optionsLabel(name)}
                        disabled={busy}
                      />
                    }
                  >
                    <MoreHorizontal />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[200px]">
                    {rows.length > 1 ? (
                      <>
                        <DropdownMenuItem
                          disabled={!canMove(index, index - 1)}
                          onClick={() => move(index, index - 1)}
                        >
                          <Trans>Move up</Trans>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!canMove(index, index + 1)}
                          onClick={() => move(index, index + 1)}
                        >
                          <Trans>Move down</Trans>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    ) : null}
                    {isPrimary ? (
                      <DropdownMenuItem onClick={() => commit(null, backups)}>
                        <Trans>Use bot’s own model</Trans>
                      </DropdownMenuItem>
                    ) : null}
                    {option && onManage ? (
                      <DropdownMenuItem
                        onClick={() => onManage(option.provider, option.credentialId)}
                      >
                        <Trans>Manage provider</Trans>
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem variant="destructive" onClick={() => remove(index)}>
                      <Trans>Remove</Trans>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
          {canAdd ? (
            <li>
              <RoleModelPicker
                trigger={
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-b-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <Plus className="size-4" aria-hidden />
                    <Trans>Add fallback</Trans>
                  </button>
                }
                label={t`Add fallback`}
                options={remainingOptions}
                providers={[]}
                disabled={busy}
                onPick={(picked) => {
                  const next = choiceFromPick(picked);
                  if (next) commit(primary, [...backups, next]);
                }}
                onConnect={() => undefined}
              />
            </li>
          ) : null}
        </ol>
        {save.error && save.input?.role === role ? (
          <p role="alert" className="mt-2 text-body text-destructive">
            {errorText(save.error)}
          </p>
        ) : null}
      </section>
    );
  });
  return <>{sections}</>;
}
