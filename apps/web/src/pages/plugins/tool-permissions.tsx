import { Trans, useLingui } from "@lingui/react/macro";
import type { AppPermissionTool, AppToolPermissionChange } from "@rakazo/core";
import { appToolPermissions } from "@rakazo/i18n/approval-action";
import { Disclosure, OptionSelect, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function ToolPermissions({
  tools,
  slug,
  compact = false,
}: {
  tools: AppPermissionTool[];
  slug: string;
  compact?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const permissions = useQuery(queries.approvalRules.effective.queryOptions({ input: {} }));
  const snapshot = permissions.data;
  const { options, groups, compactTools, toolInfo, save, onFailed } = appToolPermissions(
    permissions,
    tools,
    slug,
  );
  const change = useSave({
    save: (selection: AppToolPermissionChange, rpc) => save(selection, rpc.approvalRules),
    stale: [queries.approvalRules.effective.key(), queries.approvalRules.list.key()],
    failed: t`Could not save permission`,
    onFailed,
  });
  const loadError = permissions.error;
  const disabled = !snapshot || permissions.isFetching || Boolean(loadError) || change.pending;
  const renderTool = (tool: AppPermissionTool) => {
    const { key, label, description, value } = toolInfo(tool);
    return (
      <li
        key={key ?? tool.name}
        className={compact ? "flex items-center gap-3 py-2" : "flex items-center gap-3 py-1 ps-5.5"}
      >
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-body-sm text-foreground"
            title={compact ? description : undefined}
          >
            {label}
          </div>
          {!compact && description ? (
            <div className="truncate text-label text-muted-foreground" title={description}>
              {description}
            </div>
          ) : null}
        </div>
        {key ? (
          <OptionSelect
            size="sm"
            className={compact ? "w-28 shrink-0" : "w-32 shrink-0"}
            aria-label={label}
            value={value}
            options={options}
            disabled={disabled}
            onValueChange={(permission) => change.run({ key, permission })}
          />
        ) : null}
      </li>
    );
  };

  return (
    <section data-testid="connection-tools" className="group/tool-permissions space-y-2">
      {!compact ? (
        <>
          <SectionHeading variant="label">
            <Trans>Tool permissions</Trans>
          </SectionHeading>
          <p className="hidden text-body-sm text-muted-foreground group-has-[[aria-expanded=true]]/tool-permissions:block">
            <Trans>Other approval rules still apply.</Trans>
          </p>
        </>
      ) : null}
      {snapshot?.mode === "never" ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>Only Block rules apply in Never ask.</Trans>
        </p>
      ) : null}
      {compact ? (
        <ul className="divide-y divide-border">{compactTools.map(renderTool)}</ul>
      ) : (
        <div className="divide-y divide-border rounded-xl border border-border">
          {groups.map((group) => (
            <Disclosure
              key={group.key}
              summary={group.title}
              summaryClassName="w-full px-3 py-2 text-body font-medium"
            >
              <ul className="space-y-0.5 px-3 pb-2">{group.tools.map(renderTool)}</ul>
            </Disclosure>
          ))}
        </div>
      )}
      {loadError ? (
        <Notice tone="error">{errorText(loadError, t`Could not load permissions`)}</Notice>
      ) : null}
    </section>
  );
}
