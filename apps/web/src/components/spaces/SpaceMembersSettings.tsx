import { Trans, useLingui } from "@lingui/react/macro";
import type { SpaceMember } from "@rakazo/contracts";
import { accountDisplay, spaceInvitee } from "@rakazo/core";
import { spaceSharingConfirmation } from "@rakazo/i18n/space-sharing";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Copy, Link, LogOut, Mail, MoreHorizontal, UserPlus } from "lucide-react";
import { useRef, useState } from "react";
import { spaceQueries, useQueryUserId, useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useCopyInviteLink } from "../../lib/spaces/use-copy-invite-link";
import { useSpaceInviteRequests } from "../../lib/spaces/use-space-invite-requests";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsGroup, SettingsSwitchRow } from "../settings/SettingsRows";
import { PersonRow } from "./PersonRow";

/** A removal or a leave, with the Space it was asked for. */
type Confirm = { spaceId: string } & ({ kind: "remove"; member: SpaceMember } | { kind: "leave" });

export function SpaceMembersSettings({
  space,
  onLeft,
}: {
  space: { id: string; name: string };
  /** After leaving, with the space the server moved this person to. */
  onLeft: (activeSpaceId: string) => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const membersQuery = (spaceId: string) =>
    spaceQueries(userId, spaceId).spaces.members.list.queryOptions({ input: { spaceId } });
  const query = useQuery(membersQuery(space.id));
  const members = query.data ?? null;
  /** A save re-reads the list of the Space it was made for, whichever is on screen by then. */
  const stale = (ask: { spaceId: string }) => [membersQuery(ask.spaceId).queryKey];
  const { manualLink: inviteUrl, copyLink, dismissManualLink } = useCopyInviteLink();
  /** The address being invited; null while the form is closed. */
  const [email, setEmail] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<{
    spaceId: string;
    spaceName: string;
    enabled: boolean;
  } | null>(null);
  const [point, setPoint] = useState<{
    spaceId: string;
    spaceName: string;
    grant: string | null;
  } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** The Space the form and link below belong to; another one's never show. */
  const [formSpace, setFormSpace] = useState(space.id);
  if (formSpace !== space.id) {
    setFormSpace(space.id);
    setPoint(null);
    setEnrollment(null);
    setEmail(null);
    setConfirm(null);
    dismissManualLink();
  }
  /** The Space on screen when a save ends. */
  const shownSpace = useRef(space.id);
  shownSpace.current = space.id;

  const requests = useSpaceInviteRequests(space.id);
  const linking = useSave({
    save: (ask: { spaceId: string }, client) =>
      requests.track("creating", () => client.spaces.invites.create(ask)),
    stale,
    onFailed: (_, ask) => forgetFailures(ask.spaceId, "linking"),
    onSaved: (link) => copyLink(link.url),
  });
  const cancelling = useSave({
    save: (ask: { spaceId: string }, client) =>
      requests.track("cancelling", () => client.spaces.invites.cancel(ask)),
    stale,
    onFailed: (_, ask) => forgetFailures(ask.spaceId, "cancelling"),
    onSaved: dismissManualLink,
  });
  const confirming = useSave({
    save: async (ask: Confirm, client) => {
      if (ask.kind === "leave") return client.spaces.members.leave({ spaceId: ask.spaceId });
      await client.spaces.members.remove({ spaceId: ask.spaceId, userId: ask.member.userId });
      return null;
    },
    // The removed person may be addable again, so the list is re-read from the server.
    stale: (ask) => (ask.kind === "remove" ? stale(ask) : []),
    onSaved: (left) => {
      setConfirm(null);
      if (left) onLeft(left.activeSpaceId);
    },
  });
  const pointSave = useSave({
    save: ({ spaceId, spaceName, grant }: NonNullable<typeof point>, client) =>
      client.spaces.members.setSharedPointAsk({
        spaceId,
        spaceName,
        decision: grant ? { action: "allowSharing", grant } : { action: "enable" },
      }),
    stale,
    onSaved: () => setPoint(null),
    failed: t`Could not update Point and Ask`,
    onFailed: (_, ask) => {
      if (ask.spaceId !== shownSpace.current) return;
      setPoint(null);
      void query.refetch();
    },
  });
  const sharing = useSave({
    save: (ask: NonNullable<typeof enrollment>, client) => client.spaces.members.setEnrollment(ask),
    stale,
    onSaved: () => setEnrollment(null),
    failed: t`Could not update sharing`,
    onFailed: (_, ask) => {
      if (ask.spaceId !== shownSpace.current) return;
      setEnrollment(null);
      void query.refetch();
    },
  });
  const adding = useSave({
    save: (ask: { spaceId: string; userId: string }, client) => client.spaces.members.add(ask),
    stale,
    onFailed: (_, ask) => forgetFailures(ask.spaceId, "adding"),
  });
  const emailing = useSave({
    save: (ask: { spaceId: string; email: string }, client) =>
      requests.track("creating", () => client.spaces.invites.create(ask)),
    stale,
    onFailed: (_, ask) => forgetFailures(ask.spaceId, "emailing"),
    onSaved: async (sent, ask) => {
      if (ask.spaceId !== shownSpace.current) return;
      setEmail(null);
      if (sent.emailed) toast(t`Invitation sent`);
      else await copyLink(sent.url);
    },
  });
  // Local saves stay pending through the refresh. The shared counts also cover requests
  // that started before this screen mounted.
  const cancelRunning = cancelling.pending || requests.cancelling > 0;
  const inviteCreating = linking.pending || emailing.pending || requests.creating > 0;
  // Concurrent requests may finish in either order. Keep only the latest failure.
  function forgetFailures(
    spaceId = space.id,
    keep?: "linking" | "cancelling" | "adding" | "emailing",
  ): void {
    if (spaceId !== shownSpace.current) return;
    for (const [name, save] of Object.entries({ linking, cancelling, adding, emailing })) {
      if (name !== keep) save.reset();
    }
  }
  const loadError = query.error ? errorText(query.error, t`Could not load members`) : null;
  // A failure in another Space stays with that Space.
  const failed = (save: { input?: { spaceId: string }; error: Error | null }) =>
    save.input?.spaceId === space.id ? save.error : null;
  const linkingError = failed(linking);
  const cancellingError = failed(cancelling);
  const addingError = failed(adding);
  const emailingError = failed(emailing);
  // An action's failure is newer than a failed re-read, which keeps showing the list it had.
  const error =
    (linkingError
      ? errorText(linkingError, t`Could not create invite link`)
      : cancellingError
        ? errorText(cancellingError, t`Could not cancel invites`)
        : addingError
          ? errorText(addingError, t`Could not add member`)
          : emailingError
            ? errorText(emailingError, t`Could not invite`)
            : null) ?? loadError;
  const confirmError = confirming.error
    ? errorText(
        confirming.error,
        confirming.input?.kind === "remove" ? t`Could not remove member` : t`Could not leave space`,
      )
    : null;
  const invitee = members && email !== null ? spaceInvitee(members, email) : null;
  const organizationName = members?.organizationName ?? "";

  function inviteByEmail() {
    if (!invitee || email === null) return;
    if (invitee.kind === "outside") {
      if (cancelRunning) return;
      forgetFailures();
      emailing.run({ spaceId: space.id, email: email.trim() });
      return;
    }
    // Someone in the organization joins directly, and someone already here needs nothing.
    if (invitee.kind === "addable") addMember(invitee.userId);
    setEmail(null);
  }
  function copyInviteLink() {
    if (cancelRunning) return;
    forgetFailures();
    linking.run({ spaceId: space.id });
  }
  function cancelOpenInvites() {
    if (cancelRunning || inviteCreating) return;
    forgetFailures();
    cancelling.run({ spaceId: space.id });
  }
  function addMember(userId: string) {
    forgetFailures();
    adding.run({ spaceId: space.id, userId });
  }
  function openConfirm(next: Confirm) {
    confirming.reset();
    setConfirm(next);
  }
  const canManage = members?.canManage === true && !members.sharedPointAskGrant;
  const memberName =
    confirm?.kind === "remove" ? accountDisplay(confirm.member, confirm.member.email).label : "";
  const addable = members?.addable ?? [];
  const inviteLabel = (
    <>
      <UserPlus />
      <Trans>Invite</Trans>
    </>
  );
  const hideActions = !members || Boolean(members.sharedPointAskGrant);
  const action = hideActions ? null : canManage ? (
    <div className="flex items-center gap-1">
      {/* People already in the organization come first; an email or a link is for anyone else. */}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="sm" disabled={linking.pending || adding.pending} />}
        >
          {inviteLabel}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto max-w-72 min-w-44">
          {addable.map((person) => (
            <DropdownMenuItem key={person.userId} onClick={() => addMember(person.userId)}>
              <span className="truncate">{accountDisplay(person, person.email).label}</span>
            </DropdownMenuItem>
          ))}
          {addable.length ? <DropdownMenuSeparator /> : null}
          <DropdownMenuItem
            disabled={cancelRunning}
            onClick={() => {
              emailing.reset();
              setEmail("");
            }}
          >
            <Mail />
            <Trans>Invite by email</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={cancelRunning} onClick={copyInviteLink}>
            <Link />
            <Trans>Copy invite link</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Rare, so it waits in a menu and only while some link is still unused. */}
      {members.openInvites ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t`More`}
            render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" />}
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            <DropdownMenuItem
              disabled={inviteCreating || cancelRunning}
              onClick={cancelOpenInvites}
            >
              <Trans>Cancel open invites</Trans>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  ) : (
    <Button
      variant="destructive-secondary"
      size="sm"
      onClick={() => openConfirm({ kind: "leave", spaceId: space.id })}
    >
      <LogOut data-icon="inline-start" />
      <Trans>Leave space</Trans>
    </Button>
  );
  return (
    <div data-testid="space-members-settings" className="space-y-2">
      <SettingsGroup title={t`Members`} action={action}>
        {members?.sharedPointAskGrant !== undefined ? (
          <SettingsSwitchRow
            label={t`Point and Ask in shared chats`}
            checked={Boolean(members.sharedPointAskGrant)}
            disabled={pointSave.pending || query.isFetching || query.isError}
            onCheckedChange={() =>
              setPoint({
                spaceId: space.id,
                spaceName: members.spaceName,
                grant: members.sharedPointAskGrant ?? null,
              })
            }
          />
        ) : null}
        {!members?.sharedPointAskGrant && members?.enrollOrganizationMembers !== undefined ? (
          <SettingsSwitchRow
            label={t`Automatically add organization members`}
            checked={members.enrollOrganizationMembers}
            disabled={sharing.pending || query.isFetching || query.isError}
            onCheckedChange={(enabled) => {
              sharing.reset();
              setEnrollment({ spaceId: space.id, spaceName: members.spaceName, enabled });
            }}
          />
        ) : null}
        {members ? (
          <ul className="divide-y divide-border" aria-label={t`Members`}>
            {members.members.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                onRemove={
                  canManage && member.role !== "owner"
                    ? () => openConfirm({ kind: "remove", member, spaceId: space.id })
                    : undefined
                }
              />
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-body-sm text-muted-foreground">
            {error ?? <Trans>Loading…</Trans>}
          </p>
        )}
      </SettingsGroup>
      {canManage && email !== null ? (
        <form
          className="space-y-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            inviteByEmail();
          }}
        >
          <div className="flex gap-2">
            <Input
              size="lg"
              type="email"
              required
              autoFocus
              aria-label={t`Email`}
              placeholder={t`Email`}
              autoComplete="off"
              value={email}
              disabled={emailing.pending}
              onChange={(event) => {
                setEmail(event.target.value);
                emailing.reset();
              }}
            />
            <Button
              type="submit"
              size="lg"
              disabled={emailing.pending || cancelRunning || !invitee}
            >
              <Trans>Invite</Trans>
            </Button>
          </div>
          {invitee?.kind === "outside" ? (
            <p className="px-1 text-body-sm text-muted-foreground">
              <Trans>Not in {organizationName}. They'll only see this Space.</Trans>
            </p>
          ) : null}
        </form>
      ) : null}
      {members && error ? <p className="px-1 text-body-sm text-destructive">{error}</p> : null}
      {canManage && inviteUrl ? (
        <InputGroup>
          <InputGroupInput
            readOnly
            aria-label={t`Invite link`}
            value={inviteUrl}
            onFocus={(event) => event.currentTarget.select()}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-sm"
              aria-label={t`Copy invite link`}
              onClick={() => void copyLink(inviteUrl)}
            >
              <Copy />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      ) : null}
      {point ? (
        <ConfirmDialog
          title={
            point.grant
              ? t`Allow sharing ${point.spaceName} again?`
              : t`Enable Point and Ask in ${point.spaceName}?`
          }
          description={
            point.grant
              ? t`This turns off Point and Ask in shared chats. Future members may see past screen captures in chat history, files and external memory. Turning it off does not erase them.`
              : t`Screen selections go to the shared chat and may be saved in external memory. No one else can join this Space until you allow sharing again.`
          }
          confirmLabel={point.grant ? t`Turn off and allow sharing` : t`Enable Point and Ask`}
          variant={point.grant ? "destructive" : "default"}
          onCancel={() => setPoint(null)}
          onConfirm={() => pointSave.run(point)}
          busy={pointSave.pending}
        />
      ) : null}
      {enrollment ? (
        <ConfirmDialog
          {...spaceSharingConfirmation(enrollment.enabled, enrollment.spaceName, organizationName)}
          variant="default"
          onCancel={() => setEnrollment(null)}
          onConfirm={() => sharing.run(enrollment)}
          busy={sharing.pending}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          onCancel={() => setConfirm(null)}
          title={
            confirm.kind === "remove" ? (
              <Trans>Remove {memberName}?</Trans>
            ) : (
              <Trans>Leave {space.name}?</Trans>
            )
          }
          error={confirmError}
          busy={confirming.pending}
          onConfirm={() => confirming.run(confirm)}
          confirmLabel={confirm.kind === "remove" ? <Trans>Remove</Trans> : <Trans>Leave</Trans>}
        />
      ) : null}
    </div>
  );
}

function MemberRow({ member, onRemove }: { member: SpaceMember; onRemove?: () => void }) {
  const { t } = useLingui();
  const name = accountDisplay(member, member.email).label;
  return (
    <PersonRow
      person={member}
      badge={
        <>
          {member.role === "owner" ? (
            <Badge variant="secondary">
              <Trans>Owner</Trans>
            </Badge>
          ) : null}
          {member.guest ? (
            <Badge variant="outline">
              <Trans>External</Trans>
            </Badge>
          ) : null}
        </>
      }
      trailing={
        onRemove ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={t`Actions for ${name}`}
              render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" />}
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-36">
              <DropdownMenuItem variant="destructive" onClick={onRemove}>
                <Trans>Remove</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null
      }
    />
  );
}
