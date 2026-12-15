import { useLingui } from "@lingui/react/macro";
import type { RpcInput, SetBotAccessInput } from "@rakazo/contracts";
import { Alert } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsGroup } from "../settings/settings-group";
import { LoadFailure } from "../ui/load-failure";
import { MenuPicker } from "../ui/menu-picker";

export function BotSharing({
  botId,
  privateChats,
  onFailed,
}: {
  botId: string;
  privateChats: boolean;
  onFailed: (error: Error) => void;
}) {
  const { t } = useLingui();
  const query = rpcQuery("bots/getAccess", { botId });
  const access = useScreenQuery(query);
  const spaceId = selectedSpaceId();
  const save = useSave({
    save: (input: SetBotAccessInput | RpcInput<"bots/distribute">, send) =>
      "userId" in input ? send("bots/distribute", input) : send("bots/setAccess", input),
    stale: [
      query.queryKey,
      rpcQuery("bots/get", { botId }).queryKey,
      ...(spaceId ? [rpcQuery("spaces/members/list", { spaceId }).queryKey] : []),
    ],
    onFailed: (error) => {
      onFailed(error);
      void access.refetch();
    },
  });
  const data = access.data;
  if (!data)
    return access.isError ? (
      <LoadFailure message={t`Could not load access`} onRetry={() => void access.refetch()} />
    ) : null;
  const sharing = privateChats ? data.organizationSharing : undefined;
  const base = { botId, expectedUpdatedAt: data.updatedAt };
  const roles = [
    { key: "user", label: t`Can use` },
    { key: "editor", label: t`Can edit` },
  ];
  const members = data.members.map(({ userId, role }) => ({ userId, role }));
  const addable = data.spaceMembers.filter(
    (person) => !members.some((member) => member.userId === person.userId),
  );
  return (
    <SettingsGroup label={t`Share`}>
      <MenuPicker
        label={t`Who can use`}
        value={data.access}
        disabled={save.pending}
        choices={[
          { key: "space", label: t`Everyone in Space` },
          { key: "selected", label: t`Selected people`, disabled: !!data.canRestrictReason },
        ]}
        onChange={(access) => {
          if (access === data.access || (access !== "space" && access !== "selected")) return;
          Alert.alert(
            access === "space" ? t`Share with everyone in this Space?` : t`Limit access to owners?`,
            undefined,
            [
              { text: t`Cancel`, style: "cancel" },
              {
                text: t`Continue`,
                onPress: () =>
                  save.run({
                    ...base,
                    access,
                    spaceRole: privateChats ? "user" : data.spaceRole,
                    members: [],
                  }),
              },
            ],
          );
        }}
      />
      {data.access === "space" && !privateChats ? (
        <MenuPicker
          label={t`Space members`}
          value={data.spaceRole}
          choices={roles}
          disabled={save.pending}
          onChange={(spaceRole) => {
            if (spaceRole === "user" || spaceRole === "editor")
              save.run({ ...base, access: "space", spaceRole });
          }}
        />
      ) : null}
      {data.access === "selected" ? (
        <>
          {data.members.map((person) => (
            <MenuPicker
              key={person.userId}
              label={person.name}
              value={privateChats ? "user" : person.role}
              disabled={save.pending}
              choices={[
                ...(privateChats ? roles.slice(0, 1) : roles),
                { key: "remove", label: t`Remove`, destructive: true },
              ]}
              onChange={(role) => {
                if (role !== "remove" && role !== "editor" && role !== "user") return;
                save.run({
                  ...base,
                  access: "selected",
                  members:
                    role === "remove"
                      ? members.filter((m) => m.userId !== person.userId)
                      : members.map((m) => (m.userId === person.userId ? { ...m, role } : m)),
                });
              }}
            />
          ))}
          {addable.length ? (
            <MenuPicker
              label={t`Space members`}
              value=""
              placeholder={t`Add person`}
              disabled={save.pending}
              choices={addable.map((p) => ({ key: p.userId, label: p.name }))}
              onChange={(userId) =>
                save.run({
                  ...base,
                  access: "selected",
                  members: [...members, { userId, role: "user" }],
                })
              }
            />
          ) : null}
        </>
      ) : null}
      {sharing ? (
        <MenuPicker
          label={t`Organization members`}
          value=""
          placeholder={t`Add to Space`}
          disabled={save.pending}
          choices={sharing.people.map((p) => ({ key: p.userId, label: p.name || p.email }))}
          onChange={(userId) => {
            const person = sharing.people.find((p) => p.userId === userId);
            if (!person) return;
            Alert.alert(
              t`Add ${person.email} to ${sharing.spaceName}?`,
              t`They can use this bot in a private chat and access all shared content in this Space. Only owners can edit this bot.`,
              [
                { text: t`Cancel`, style: "cancel" },
                { text: t`Add to Space`, onPress: () => save.run({ ...base, userId }) },
              ],
            );
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}
