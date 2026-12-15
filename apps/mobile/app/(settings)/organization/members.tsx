import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { OrganizationInvitation, OrganizationMember } from "@rakazo/contracts";
import { parseCreditBudget } from "@rakazo/contracts";
import type { MemberFilter } from "@rakazo/core";
import { accountDisplay, filterOrganizationMembers, invitationAddresses } from "@rakazo/core";
import { memberUsageSummary } from "@rakazo/i18n/member-usage";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, Share, StyleSheet } from "react-native";
import { NativeSymbol } from "../../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../../components/settings/settings-group";
import { LoadFailure } from "../../../components/ui/load-failure";
import { useLiveStream } from "../../../lib/api/roster-signals";
import { errorText } from "../../../lib/api/user-error";
import { useSideInsets } from "../../../lib/layout/side-insets";
import {
  native,
  useMobileTokens,
  useResolvedAppearance,
  useThemedStyles,
} from "../../../lib/native/native";
import { targetRpcQuery, useSave } from "../../../lib/query/query";
import { useScreenQuery } from "../../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../../lib/query/settings-target";
import { refreshOrganizations } from "../../../lib/spaces/organizations";

type Change =
  | { kind: "invite"; email: string }
  | { kind: "role"; member: OrganizationMember; role: "admin" | "member" }
  | { kind: "remove"; member: OrganizationMember }
  | { kind: "cancel"; invitation: OrganizationInvitation };

/** Everyone in the organization; its owner and admins also invite, change roles and remove. */
export default function OrganizationMembersScreen() {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const appearance = useResolvedAppearance();
  const sideInsets = useSideInsets();
  const { organizationId } = useLocalSearchParams<{ organizationId: string }>();
  const read = targetRpcQuery(ACCOUNT_SETTINGS, "organizations/members/list", { organizationId });
  const query = useScreenQuery(read, { enabled: Boolean(organizationId) });
  // Someone else's change to the members reaches this screen as a signal on the live stream.
  useLiveStream(useIsFocused());
  const members = query.data ?? null;
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MemberFilter>("all");
  const [email, setEmail] = useState("");
  const loadError =
    query.error && !query.isFetching ? errorText(query.error, t`Could not load members`) : null;

  const change = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (ask: Change, send) => {
      if (ask.kind === "invite") {
        return send("organizations/invitations/createMany", {
          organizationId,
          emails: invitationAddresses(ask.email),
        });
      }
      if (ask.kind === "cancel") {
        await send("organizations/invitations/cancel", {
          organizationId,
          invitationId: ask.invitation.id,
        });
      } else if (ask.kind === "remove") {
        await send("organizations/members/remove", { organizationId, userId: ask.member.userId });
      } else {
        await send("organizations/members/setRole", {
          organizationId,
          userId: ask.member.userId,
          role: ask.role,
        });
      }
      // The member count shows on the Organization screen.
      await refreshOrganizations();
    },
    stale: [read.queryKey],
    onSaved: async (sent, ask) => {
      if (ask.kind !== "invite" || !sent) return;
      setEmail(sent.failed.join(", "));
      if (sent.failed.length || sent.manual.length > 1)
        Alert.alert(
          sent.failed.length ? t`Could not invite the remaining addresses` : t`Invited`,
          sent.manual.length ? t`Share unsent links from Invited` : undefined,
        );
      else if (sent.manual.length) await shareLink(sent.manual[0]!.url);
    },
    onFailed: (err, ask) =>
      Alert.alert(
        ask.kind === "invite"
          ? t`Could not invite`
          : ask.kind === "remove"
            ? t`Could not remove member`
            : ask.kind === "cancel"
              ? t`Could not cancel invitation`
              : t`Could not change role`,
        errorText(err, t`Try again.`),
      ),
  });

  const [editing, setEditing] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const budgetCents = parseCreditBudget(amount);
  const budget = useSave({
    target: ACCOUNT_SETTINGS,
    save: (input: { userId: string; budgetCents: number | null }, send) =>
      send("organizations/members/setBudget", { organizationId, ...input }),
    stale: [read.queryKey],
    onFailed: (error) => Alert.alert(t`Could not save budget`, errorText(error, t`Try again.`)),
    onSaved: () => setEditing(null),
  });

  const [domain, setDomain] = useState("");
  const domains = useSave({
    target: ACCOUNT_SETTINGS,
    save: (ask: { add: string } | { remove: string }, send) =>
      "add" in ask
        ? send("organizations/members/addAllowedDomain", { organizationId, domain: ask.add })
        : send("organizations/members/removeAllowedDomain", { organizationId, domain: ask.remove }),
    stale: [read.queryKey],
    onSaved: (_saved, ask) => {
      if ("add" in ask) setDomain("");
    },
    onFailed: (err) =>
      Alert.alert(t`Could not update allowed domains`, errorText(err, t`Try again.`)),
  });

  function addDomain() {
    const added = domain.trim();
    if (added && !domains.pending) domains.run({ add: added });
  }

  function removeDomain(removed: string) {
    if (!domains.pending) domains.run({ remove: removed });
  }

  async function shareLink(url: string) {
    // iOS shares a URL as a link; Android only takes text.
    await Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch((err: unknown) =>
      Alert.alert(t`Could not share invite link`, errorText(err, t`Try again.`)),
    );
  }

  function invite() {
    const address = email.trim();
    if (address && !change.pending) change.run({ kind: "invite", email: address });
  }

  function confirmRemove(member: OrganizationMember, label: string) {
    Alert.alert(
      t`Remove ${ph({ name: label })}?`,
      member.guest
        ? t`They lose access to every space in this organization.`
        : t`Spaces only they use pass to you.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Remove`,
          style: "destructive",
          onPress: () => change.run({ kind: "remove", member }),
        },
      ],
    );
  }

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
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
    >
      {loadError ? <LoadFailure message={loadError} onRetry={() => void query.refetch()} /> : null}
      {!members && !loadError ? <ActivityIndicator color={native.secondaryLabel} /> : null}
      {canManage ? (
        <SettingsGroup>
          <SettingsInputRow
            key="email"
            accessibilityLabel={t`Email`}
            placeholder={t`Emails separated by commas`}
            autoCapitalize="none"
            multiline
            autoCorrect={false}
            keyboardType="email-address"
            returnKeyType="send"
            editable={!change.pending}
            value={email}
            onChangeText={setEmail}
            submitBehavior="submit"
            onSubmitEditing={invite}
          />
          <SettingsRow
            key="invite"
            title={t`Invite`}
            tinted
            leading={
              <NativeSymbol
                ios="person.badge.plus"
                android="person-add-outline"
                color={tokens.link}
              />
            }
            disabled={change.pending || !invitationAddresses(email).length}
            dimmed={!invitationAddresses(email).length}
            accessibilityRole="button"
            onPress={invite}
          />
        </SettingsGroup>
      ) : null}
      {members ? (
        <SettingsGroup accessibilityLabel={t`Members`}>
          <SettingsInputRow
            key="search"
            accessibilityLabel={t`Search members`}
            placeholder={t`Search members`}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <MenuView
            key="filter"
            colorScheme={appearance}
            actions={filters}
            onPressAction={({ nativeEvent }) => {
              const next = filters.find((option) => option.id === nativeEvent.event);
              if (next) setFilter(next.id);
            }}
          >
            <SettingsRow title={t`Filter members`} value={selected?.title} />
          </MenuView>
          {!visible.members.length && !visible.invitations.length ? (
            <SettingsRow key="empty" title={t`No matches`} />
          ) : null}
          {visible.members.map((member) => {
            const display = accountDisplay(member, member.email);
            const row = (
              <SettingsRow
                key={member.userId}
                title={display.label}
                detail={display.label === member.email ? undefined : member.email}
                value={
                  member.role === "owner"
                    ? t`Owner`
                    : member.role === "admin"
                      ? t`Admin`
                      : undefined
                }
              />
            );
            if (!member.manageable) return row;
            const roleTitle = member.role === "admin" ? t`Make member` : t`Make admin`;
            const nextRole = member.role === "admin" ? "member" : "admin";
            return (
              <MenuView
                key={member.userId}
                shouldOpenOnLongPress
                colorScheme={appearance}
                actions={[
                  ...(member.roleChangeable
                    ? [{ id: "role", title: roleTitle, image: "person.badge.key" as const }]
                    : []),
                  {
                    id: "remove",
                    title: t`Remove`,
                    image: "person.badge.minus" as const,
                    attributes: { destructive: true },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "remove") confirmRemove(member, display.label);
                  else change.run({ kind: "role", member, role: nextRole });
                }}
              >
                <SettingsRow
                  title={display.label}
                  detail={display.label === member.email ? undefined : member.email}
                  value={member.guest ? t`Guest` : member.role === "admin" ? t`Admin` : undefined}
                  accessibilityActions={[
                    ...(member.roleChangeable ? [{ name: "role", label: roleTitle }] : []),
                    { name: "remove", label: t`Remove` },
                  ]}
                  onAccessibilityAction={({ nativeEvent }) => {
                    if (nativeEvent.actionName === "remove") confirmRemove(member, display.label);
                    else change.run({ kind: "role", member, role: nextRole });
                  }}
                />
              </MenuView>
            );
          })}
          {visible.invitations.map((invitation) => (
            <MenuView
              key={invitation.id}
              shouldOpenOnLongPress
              colorScheme={appearance}
              actions={[
                { id: "share", title: t`Share invite link`, image: "square.and.arrow.up" },
                {
                  id: "cancel",
                  title: t`Cancel invitation`,
                  image: "xmark",
                  attributes: { destructive: true },
                },
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "cancel") change.run({ kind: "cancel", invitation });
                else void shareLink(invitation.url);
              }}
            >
              <SettingsRow
                title={invitation.email}
                value={t`Invited`}
                accessibilityActions={[
                  { name: "share", label: t`Share invite link` },
                  { name: "cancel", label: t`Cancel invitation` },
                ]}
                onAccessibilityAction={({ nativeEvent }) => {
                  if (nativeEvent.actionName === "cancel")
                    change.run({ kind: "cancel", invitation });
                  else void shareLink(invitation.url);
                }}
              />
            </MenuView>
          ))}
        </SettingsGroup>
      ) : null}
      {canManage && visible.members.some((member) => member.monthlyUsage) ? (
        <SettingsGroup label={t`Usage this month (UTC)`}>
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
            return [
              <SettingsRow
                key={userId}
                title={name}
                detail={memberUsageSummary(usage)}
                value={usage.editable && editing !== userId ? t`Edit budget` : undefined}
                disabled={budget.pending}
                onPress={usage.editable && editing !== userId ? edit : undefined}
              />,
              editing === userId && usage.editable ? (
                <SettingsInputRow
                  key={`amount-${userId}`}
                  accessibilityLabel={t`Monthly credit budget (USD)`}
                  placeholder={t`USD (blank for no limit)`}
                  keyboardType="decimal-pad"
                  value={amount}
                  onChangeText={setAmount}
                  editable={!budget.pending}
                />
              ) : null,
              editing === userId && usage.editable ? (
                <SettingsRow
                  key={`save-${userId}`}
                  title={amount.trim() ? t`Save budget` : t`Remove budget`}
                  detail={
                    budgetCents === undefined
                      ? t`Enter a USD amount with up to two decimal places.`
                      : undefined
                  }
                  tinted
                  disabled={budget.pending || budgetCents === undefined}
                  onPress={save}
                />
              ) : null,
              editing === userId && usage.editable ? (
                <SettingsRow
                  key={`cancel-${userId}`}
                  title={t`Cancel`}
                  disabled={budget.pending}
                  onPress={() => setEditing(null)}
                />
              ) : null,
            ];
          })}
        </SettingsGroup>
      ) : null}
      {allowedDomains && (canManage || allowedDomains.length > 0) ? (
        <SettingsGroup
          label={t`Allowed domains`}
          footer={
            allowedDomains.length ? t`Only email addresses on these domains can join.` : undefined
          }
        >
          {allowedDomains.map((allowed) =>
            canManage ? (
              <MenuView
                key={allowed}
                shouldOpenOnLongPress
                colorScheme={appearance}
                actions={[
                  {
                    id: "remove",
                    title: t`Remove`,
                    image: "minus.circle",
                    attributes: { destructive: true },
                  },
                ]}
                onPressAction={() => removeDomain(allowed)}
              >
                <SettingsRow
                  accessible
                  title={allowed}
                  accessibilityActions={[{ name: "remove", label: t`Remove ${allowed}` }]}
                  onAccessibilityAction={() => removeDomain(allowed)}
                />
              </MenuView>
            ) : (
              <SettingsRow key={allowed} title={allowed} />
            ),
          )}
          {canManage ? (
            <SettingsInputRow
              key="domain"
              accessibilityLabel={t`Allowed domain`}
              placeholder="example.com"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              editable={!domains.pending}
              value={domain}
              onChangeText={setDomain}
              onSubmitEditing={addDomain}
            />
          ) : null}
          {canManage ? (
            <SettingsRow
              key="add-domain"
              title={t`Add domain`}
              tinted
              leading={<NativeSymbol ios="plus" android="add" color={tokens.link} />}
              disabled={domains.pending || !domain.trim()}
              dimmed={!domain.trim()}
              accessibilityRole="button"
              onPress={addDomain}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { width: "100%", padding: 20, gap: 24, paddingBottom: 40 },
  });
}
