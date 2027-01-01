import { Trans, useLingui } from "@lingui/react/macro";
import type { OrganizationPolicy } from "@rakazo/contracts";
import {
  canDeleteOrganization,
  canManageOrganizationMembers,
  organizationInventoryAvailable,
} from "@rakazo/core";
import { organizationPolicyRows } from "@rakazo/i18n/organization-policy";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import { MoreHorizontal } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { AuditLog } from "../../components/audit/AuditLog";
import { OrganizationStoreCancelNotice } from "../../components/billing/StoreCancelNotice";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import {
  SettingsGroup,
  SettingsListRow,
  SettingsRow,
  SettingsSwitchRow,
} from "../../components/settings/SettingsRows";
import { OrganizationMembersSettings } from "../../components/spaces/OrganizationMembersSettings";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { clearSpaceSelection, rpc, selectSpace } from "../../lib/query/rpc";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import type { Organization } from "../../lib/spaces/organizations";
import { organizationsQuery, useOrganizations } from "../../lib/spaces/organizations";
import { OrganizationIntegrations } from "./OrganizationIntegrations";
import { OrganizationModelsSettings } from "./OrganizationModelsSettings";
import { OrganizationVaultSettings } from "./OrganizationVaultSettings";

export type OrganizationPage =
  | "main"
  | "members"
  | "log"
  | "policies"
  | "vault"
  | "models"
  | "integrations";

/** The organization the app is showing: its name, its members and, for its owner, renaming. */
export function OrganizationSettingsPanel({
  page,
  onPageChange,
  onBusyChange,
}: {
  page: OrganizationPage;
  onPageChange: (page: OrganizationPage) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { organizations, activeOrganizationId } = useOrganizations();
  const organization = organizations.find((candidate) => candidate.id === activeOrganizationId);
  if (!organization) return null;
  return (
    <OrganizationSettings
      key={organization.id}
      organization={organization}
      page={page}
      onPageChange={onPageChange}
      onBusyChange={onBusyChange}
    />
  );
}

/** In the page header: the organization's activity log and, when allowed, its deletion. */
export function OrganizationOptionsMenu({ onActivityLog }: { onActivityLog: () => void }) {
  const { t } = useLingui();
  const { organizations, activeOrganizationId } = useOrganizations();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const organization = organizations.find((candidate) => candidate.id === activeOrganizationId);
  if (!organization) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground"
              aria-label={t`Organization options`}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[200px]">
          <DropdownMenuItem onClick={onActivityLog}>
            <Trans>Activity log</Trans>
          </DropdownMenuItem>
          {canDeleteOrganization(organizations, organization) ? (
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmingDelete(true)}>
              <Trans>Delete organization</Trans>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirmingDelete ? (
        <DeleteOrganizationDialog
          organization={organization}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => removeOrganization(organization)}
        />
      ) : null}
    </>
  );
}

function OrganizationSettings({
  organization,
  page,
  onPageChange,
  onBusyChange,
}: {
  organization: Organization;
  page: OrganizationPage;
  onPageChange: (page: OrganizationPage) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const nameId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [previousName, setPreviousName] = useState(organization.name);
  if (previousName !== organization.name) {
    setPreviousName(organization.name);
    if (draft?.trim() === previousName) setDraft(null);
  }
  const rename = useSave({
    save: (name: string, rpc) =>
      rpc.organizations.rename({ organizationId: organization.id, name }),
    stale: [organizationsQuery(userId).queryKey],
    onSaved: (_renamed, name) => setDraft(name),
    failed: t`Something went wrong. Try again.`,
  });
  const pending = rename.pending;
  useEffect(() => {
    onBusyChange?.(pending);
  }, [pending, onBusyChange]);

  const manager = canManageOrganizationMembers(organization);
  useEffect(() => {
    if (
      !manager &&
      (page === "integrations" || page === "vault" || page === "models" || page === "policies")
    )
      onPageChange("main");
  }, [manager, page, onPageChange]);

  function save() {
    if (pending || draft === null) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === organization.name) {
      setDraft(null);
      rename.reset();
      return;
    }
    rename.run(trimmed);
  }

  if (page === "log")
    return (
      <AuditLog
        organizationId={organization.id}
        spaceId={organization.defaultSpaceId}
        onBack={() => onPageChange("main")}
      />
    );

  if (page === "policies" && organization.policy && manager)
    return (
      <PolicySettings
        policy={organization.policy}
        organizationId={organization.id}
        onBack={() => onPageChange("main")}
      />
    );

  if (page === "members")
    return (
      <OrganizationMembersSettings
        organization={organization}
        onBack={() => onPageChange("main")}
      />
    );

  if (page === "integrations" && manager)
    return (
      <SpaceRpcProvider spaceId={organization.defaultSpaceId}>
        <OrganizationIntegrations
          available={organizationInventoryAvailable(organization)}
          onBack={() => onPageChange("main")}
        />
      </SpaceRpcProvider>
    );

  if (page === "vault" && manager)
    return (
      <SpaceRpcProvider spaceId={organization.defaultSpaceId}>
        <OrganizationVaultSettings onBack={() => onPageChange("main")} />
      </SpaceRpcProvider>
    );

  if (page === "models" && manager)
    return (
      <SpaceRpcProvider spaceId={organization.defaultSpaceId}>
        <OrganizationModelsSettings onBack={() => onPageChange("main")} />
      </SpaceRpcProvider>
    );

  // Alone in it, its owner is offered to invite someone instead of a count of one.
  const inviteFirst = organization.memberCount === 1 && manager;
  return (
    <div className="space-y-8" data-testid="organization-settings">
      <SettingsGroup>
        <SettingsRow
          label={<Trans>Name</Trans>}
          labelFor={organization.canManage ? nameId : undefined}
          control={
            organization.canManage ? (
              <Input
                id={nameId}
                className="w-56"
                maxLength={60}
                value={draft ?? organization.name}
                disabled={pending}
                onChange={(event) => {
                  setDraft(event.target.value);
                  rename.reset();
                }}
                onBlur={save}
                onKeyDown={(event) => {
                  if (event.key === "Escape") event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setDraft(null);
                    rename.reset();
                  }
                }}
              />
            ) : (
              <p className="break-words text-body">{organization.name}</p>
            )
          }
        />
        <SettingsListRow
          label={<Trans>Members</Trans>}
          onClick={() => onPageChange("members")}
          className="px-4 last:rounded-b-xl"
        >
          <span className="text-body text-muted-foreground">
            {inviteFirst ? <Trans>Invite people</Trans> : organization.memberCount}
          </span>
        </SettingsListRow>
        {organization.policy && manager && (
          <SettingsListRow
            label={<Trans>Policies</Trans>}
            onClick={() => onPageChange("policies")}
            className="px-4 last:rounded-b-xl"
          />
        )}
        {manager && (
          <SettingsListRow
            label={<Trans>Models</Trans>}
            onClick={() => onPageChange("models")}
            className="px-4 last:rounded-b-xl"
          />
        )}
        {manager && (
          <SettingsListRow
            label={<Trans>Integrations</Trans>}
            onClick={() => onPageChange("integrations")}
            className="px-4 last:rounded-b-xl"
          />
        )}
        {manager && (
          <SettingsListRow
            label={<Trans>Shared logins</Trans>}
            onClick={() => onPageChange("vault")}
            className="px-4 last:rounded-b-xl"
          />
        )}
      </SettingsGroup>
    </div>
  );
}

/** Deletes it, then reloads into the Space the server chose. */
export async function removeOrganization(organization: Organization): Promise<void> {
  const { activeSpaceId } = await rpc.organizations.remove({ organizationId: organization.id });
  if (!selectSpace(activeSpaceId)) clearSpaceSelection();
  window.location.assign("/");
}

export function DeleteOrganizationDialog({
  organization,
  onCancel,
  onConfirm,
}: {
  organization: Organization;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useLingui();
  const confirmId = useId();
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = organization.name;
  return (
    <ConfirmDialog
      onCancel={onCancel}
      title={<Trans>Delete {organization.name}?</Trans>}
      description={<Trans>This cannot be undone.</Trans>}
      error={error}
      busy={deleting}
      confirmDisabled={typed !== name}
      onConfirm={() => {
        setDeleting(true);
        setError(null);
        void onConfirm().catch((reason: unknown) => {
          setError(errorText(reason));
          setDeleting(false);
        });
      }}
      confirmLabel={deleting ? <Trans>Deleting…</Trans> : <Trans>Delete</Trans>}
    >
      <OrganizationStoreCancelNotice />
      <Field>
        <FieldLabel htmlFor={confirmId} className="break-words">
          {t`Type ${name} to confirm`}
        </FieldLabel>
        <Input
          id={confirmId}
          value={typed}
          disabled={deleting}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
        />
      </Field>
    </ConfirmDialog>
  );
}

function PolicySettings({
  organizationId,
  policy,
  onBack,
}: {
  organizationId: string;
  policy: OrganizationPolicy;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const save = useSave({
    save: (change: { key: keyof OrganizationPolicy; allowed: boolean }, rpc) =>
      rpc.organizations.setPolicy({ organizationId, ...change }),
    stale: [organizationsQuery(userId).queryKey],
    failed: t`Could not update policy`,
  });
  return (
    <div className="space-y-6">
      <SettingsPageHeader title={t`Policies`} onBack={onBack} />
      <SettingsGroup>
        {organizationPolicyRows(policy).map(({ key, label, allowed }) => (
          <SettingsSwitchRow
            key={key}
            label={label}
            checked={allowed}
            disabled={save.pending}
            onCheckedChange={(next) => save.run({ key, allowed: next })}
          />
        ))}
      </SettingsGroup>
      {save.error ? (
        <Notice tone="error">{errorText(save.error, t`Could not update policy`)}</Notice>
      ) : null}
    </div>
  );
}
