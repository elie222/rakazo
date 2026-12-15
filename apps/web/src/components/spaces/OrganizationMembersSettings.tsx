import { Trans, useLingui } from "@lingui/react/macro";
import type {
  OrganizationInvitation,
  OrganizationMember,
  OrganizationMembers,
} from "@rakazo/contracts";
import { parseCreditBudget } from "@rakazo/contracts";
import type { MemberFilter } from "@rakazo/core";
import { accountDisplay, filterOrganizationMembers, invitationAddresses } from "@rakazo/core";
import { memberUsageSummary } from "@rakazo/i18n/member-usage";
import {
  Badge,
  Button,
  CopyTextFallback,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  FieldError,
  Input,
  SectionHeading,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, X } from "lucide-react";
import { useId, useState } from "react";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { Organization } from "../../lib/spaces/organizations";
import { organizationMembersQuery, organizationsQuery } from "../../lib/spaces/organizations";
import { useCopyInviteLink } from "../../lib/spaces/use-copy-invite-link";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsPageHeader } from "../settings/SettingsPageHeader";
import { SettingsGroup } from "../settings/SettingsRows";
import { PersonRow } from "./PersonRow";

type Change =
  | { kind: "role"; member: OrganizationMember; role: "admin" | "member" }
  | { kind: "remove"; member: OrganizationMember }
  | { kind: "cancel"; invitation: OrganizationInvitation };

/** Everyone in the organization; its owner and admins also invite, change roles and remove. */
export function OrganizationMembersSettings({
  organization,
  onBack,
}: {
  organization: Organization;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const organizationId = organization.id;
  const query = useQuery(organizationMembersQuery(userId, organizationId));
  // The organization list holds the member count, and its key prefixes this list's.
  const stale = [organizationsQuery(userId).queryKey];
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MemberFilter>("all");
  const [email, setEmail] = useState("");
  const [removing, setRemoving] = useState<OrganizationMember | null>(null);
  const { manualLink, copyLink, dismissManualLink } = useCopyInviteLink();

  const invite = useSave({
    save: (address: string, rpc) =>
      rpc.organizations.invitations.createMany({
        organizationId,
        emails: invitationAddresses(address),
      }),
    stale,
    onSaved: async (sent) => {
      setEmail(sent.failed.join(", "));
      if (sent.failed.length) toast.error(t`Could not invite the remaining addresses`);
      if (sent.manual.length === 1) await copyLink(sent.manual[0]!.url);
      else if (sent.manual.length) toast(t`Copy unsent links from Invited`);
      else if (!sent.failed.length) toast(t`Invitations sent`);
    },
  });
  const change = useSave({
    save: async (ask: Change, rpc) => {
      if (ask.kind === "cancel") {
        await rpc.organizations.invitations.cancel({
          organizationId,
          invitationId: ask.invitation.id,
        });
      } else if (ask.kind === "remove") {
        await rpc.organizations.members.remove({ organizationId, userId: ask.member.userId });
      } else {
        await rpc.organizations.members.setRole({
          organizationId,
          userId: ask.member.userId,
          role: ask.role,
        });
      }
    },
    stale,
    onSaved: () => setRemoving(null),
  });

  const [editing, setEditing] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const budgetCents = parseCreditBudget(amount);
  const budget = useSave({
    save: (input: { userId: string; budgetCents: number | null }, rpc) =>
      rpc.organizations.members.setBudget({ organizationId, ...input }),
    stale,
    failed: t`Could not save budget`,
    onSaved: () => setEditing(null),
  });

  const [domain, setDomain] = useState("");
  const domainsHeading = useId();
  const domains = useSave({
    save: (ask: { add: string } | { remove: string }, rpc) =>
      "add" in ask
        ? rpc.organizations.members.addAllowedDomain({ organizationId, domain: ask.add })
        : rpc.organizations.members.removeAllowedDomain({ organizationId, domain: ask.remove }),
    stale,
    failed: t`Could not update allowed domains`,
    onSaved: (_saved, ask) => {
      if ("add" in ask) setDomain("");
    },
  });

  const members: OrganizationMembers | undefined = query.data;
  const canManage = members?.canManage === true;
  const visible = filterOrganizationMembers(members, search, filter);
  const filters: { id: MemberFilter; title: string }[] = [
    { id: "all", title: t`Everyone` },
    { id: "owner", title: t`Owner` },
    { id: "admin", title: t`Admin` },
    { id: "member", title: t`Member` },
  ];
  if (canManage) {
    filters.push({ id: "guest", title: t`Guest` }, { id: "invited", title: t`Invited` });
  }
  const selected = filters.find((option) => option.id === filter);
  const allowedDomains = members?.allowedDomains ?? [];
  const removingName = removing ? accountDisplay(removing, removing.email).label : "";

  return (
    <div className="space-y-6" data-testid="organization-members">
      <SettingsPageHeader title={t`Members`} onBack={onBack} />
      {canManage ? (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const address = email.trim();
            if (address) invite.run(address);
          }}
        >
          <Input
            size="lg"
            type="text"
            inputMode="email"
            onPaste={(event) => {
              const text = event.clipboardData.getData("text");
              if (text.includes("\n")) {
                event.preventDefault();
                const field = event.currentTarget;
                setEmail(
                  email.slice(0, field.selectionStart ?? 0) +
                    text.replace(/\s+/g, ", ") +
                    email.slice(field.selectionEnd ?? email.length),
                );
                invite.reset();
              }
            }}
            required
            aria-label={t`Email`}
            placeholder={t`Emails separated by commas`}
            autoComplete="off"
            value={email}
            disabled={invite.pending}
            onChange={(event) => {
              setEmail(event.target.value);
              invite.reset();
            }}
          />
          <Button
            type="submit"
            size="lg"
            disabled={invite.pending || !invitationAddresses(email).length}
          >
            <Trans>Invite</Trans>
          </Button>
        </form>
      ) : null}
      {invite.error ? (
        <p role="alert" className="-mt-4 text-body-sm text-destructive">
          {errorText(invite.error, t`Could not invite`)}
        </p>
      ) : null}
      {members ? (
        <div className="flex gap-2">
          <Input
            type="search"
            aria-label={t`Search members`}
            placeholder={t`Search members`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={t`Filter members`}
              render={<Button variant="secondary" />}
            >
              {selected?.title}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {filters.map((option) => (
                <DropdownMenuItem key={option.id} onClick={() => setFilter(option.id)}>
                  {option.title}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}
      <SettingsGroup>
        {members ? (
          <ul className="divide-y divide-border" aria-label={t`Members`}>
            {!visible.members.length && !visible.invitations.length ? (
              <li className="px-4 py-3 text-body-sm text-muted-foreground">
                <Trans>No matches</Trans>
              </li>
            ) : null}
            {visible.members.map((member) => (
              <PersonRow
                key={member.userId}
                person={member}
                badge={<RoleBadge member={member} />}
                trailing={
                  member.manageable ? (
                    <RowMenu label={accountDisplay(member, member.email).label}>
                      {member.roleChangeable ? (
                        <>
                          <DropdownMenuItem
                            disabled={change.pending}
                            onClick={() =>
                              change.run({
                                kind: "role",
                                member,
                                role: member.role === "admin" ? "member" : "admin",
                              })
                            }
                          >
                            {member.role === "admin" ? (
                              <Trans>Make member</Trans>
                            ) : (
                              <Trans>Make admin</Trans>
                            )}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>
                      ) : null}
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => {
                          change.reset();
                          setRemoving(member);
                        }}
                      >
                        <Trans>Remove</Trans>
                      </DropdownMenuItem>
                    </RowMenu>
                  ) : null
                }
              />
            ))}
            {visible.invitations.map((invitation) => (
              <PersonRow
                key={invitation.id}
                person={{ name: "", email: invitation.email, image: null }}
                badge={
                  <Badge variant="outline">
                    <Trans>Invited</Trans>
                  </Badge>
                }
                trailing={
                  <RowMenu label={invitation.email}>
                    <DropdownMenuItem onClick={() => void copyLink(invitation.url)}>
                      <Trans>Copy invite link</Trans>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={change.pending}
                      onClick={() => change.run({ kind: "cancel", invitation })}
                    >
                      <Trans>Cancel invitation</Trans>
                    </DropdownMenuItem>
                  </RowMenu>
                }
              />
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-body-sm text-muted-foreground">
            {query.error ? (
              errorText(query.error, t`Could not load members`)
            ) : (
              <Trans>Loading…</Trans>
            )}
          </p>
        )}
      </SettingsGroup>
      {change.error && !removing ? (
        <p role="alert" className="text-body-sm text-destructive">
          {errorText(change.error)}
        </p>
      ) : null}
      {canManage && visible.members.some((member) => member.monthlyUsage) ? (
        <SettingsGroup title={t`Usage this month (UTC)`}>
          {visible.members.map((member) => {
            const usage = member.monthlyUsage;
            if (!usage) return null;
            const { userId } = member;
            const name = accountDisplay(member, member.email).label;
            const edit = () => {
              setAmount(usage.budgetCents === null ? "" : String(usage.budgetCents / 100));
              setEditing(userId);
            };
            const save = () => {
              if (budgetCents !== undefined) budget.run({ userId, budgetCents });
            };
            return (
              <div key={userId} className="space-y-2 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="truncate font-medium">{name}</span>
                  {usage.editable && editing !== userId ? (
                    <Button variant="secondary" size="sm" disabled={budget.pending} onClick={edit}>
                      <Trans>Edit budget</Trans>
                    </Button>
                  ) : null}
                </div>
                <p className="whitespace-pre-line text-body-sm text-muted-foreground">
                  {memberUsageSummary(usage)}
                </p>
                {editing === userId && usage.editable ? (
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      save();
                    }}
                  >
                    <Input
                      className="min-w-40 flex-1"
                      aria-label={t`Monthly credit budget (USD)`}
                      placeholder={t`USD (blank for no limit)`}
                      inputMode="decimal"
                      value={amount}
                      disabled={budget.pending}
                      onChange={(event) => setAmount(event.target.value)}
                    />
                    <Button type="submit" disabled={budget.pending || budgetCents === undefined}>
                      {amount.trim() ? t`Save budget` : t`Remove budget`}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={budget.pending}
                      onClick={() => setEditing(null)}
                    >
                      <Trans>Cancel</Trans>
                    </Button>
                    {budgetCents === undefined ? (
                      <FieldError>
                        <Trans>Enter a USD amount with up to two decimal places.</Trans>
                      </FieldError>
                    ) : null}
                  </form>
                ) : null}
              </div>
            );
          })}
        </SettingsGroup>
      ) : null}
      {allowedDomains && (canManage || allowedDomains.length > 0) ? (
        <section className="space-y-2.5" aria-labelledby={domainsHeading}>
          <SectionHeading variant="heading" id={domainsHeading}>
            <Trans>Allowed domains</Trans>
          </SectionHeading>
          {canManage ? (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const added = domain.trim();
                if (added) domains.run({ add: added });
              }}
            >
              <Input
                size="lg"
                aria-label={t`Allowed domain`}
                placeholder="example.com"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={domain}
                disabled={domains.pending}
                onChange={(event) => setDomain(event.target.value)}
              />
              <Button type="submit" size="lg" disabled={domains.pending || !domain.trim()}>
                <Trans>Add</Trans>
              </Button>
            </form>
          ) : null}
          {allowedDomains.length > 0 ? (
            <>
              <SettingsGroup as="ul">
                {allowedDomains.map((allowed) => (
                  <li key={allowed} className="flex min-h-11 items-center gap-2 ps-4 pe-2">
                    <span className="min-w-0 flex-1 break-all text-body text-foreground">
                      {allowed}
                    </span>
                    {canManage ? (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground"
                        aria-label={t`Remove ${allowed}`}
                        disabled={domains.pending}
                        onClick={() => domains.run({ remove: allowed })}
                      >
                        <X />
                      </Button>
                    ) : null}
                  </li>
                ))}
              </SettingsGroup>
              <p className="text-body-sm text-muted-foreground">
                <Trans>Only email addresses on these domains can join.</Trans>
              </p>
            </>
          ) : null}
        </section>
      ) : null}
      {removing ? (
        <ConfirmDialog
          onCancel={() => {
            change.reset();
            setRemoving(null);
          }}
          title={<Trans>Remove {removingName}?</Trans>}
          description={
            removing.guest ? (
              <Trans>They lose access to every space in this organization.</Trans>
            ) : (
              <Trans>Spaces only they use pass to you.</Trans>
            )
          }
          error={change.error ? errorText(change.error, t`Could not remove member`) : null}
          busy={change.pending}
          onConfirm={() => change.run({ kind: "remove", member: removing })}
          confirmLabel={<Trans>Remove</Trans>}
        />
      ) : null}
      <CopyTextFallback
        open={manualLink !== null}
        onOpenChange={(open) => {
          if (!open) dismissManualLink();
        }}
        text={manualLink ?? ""}
        label={t`Invite link`}
      />
    </div>
  );
}

function RoleBadge({ member }: { member: OrganizationMember }) {
  if (member.guest)
    return (
      <Badge variant="outline">
        <Trans>Guest</Trans>
      </Badge>
    );
  if (member.role === "member") return null;
  return (
    <Badge variant="secondary">
      {member.role === "owner" ? <Trans>Owner</Trans> : <Trans>Admin</Trans>}
    </Badge>
  );
}

function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  const { t } = useLingui();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t`Actions for ${label}`}
        render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" />}
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-40">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
