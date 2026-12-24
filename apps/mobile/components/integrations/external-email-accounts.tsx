import { useLingui } from "@lingui/react/macro";
import type { ConnectImapAccountInput } from "@rakazo/contracts";
import { useState } from "react";
import { Alert, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useThemedStyles } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";
import { createIntegrationsStyles } from "./integrations-styles";

export function ExternalEmailAccounts() {
  const { t } = useLingui();
  const styles = useThemedStyles(createIntegrationsStyles);
  const read = rpcQuery("mail/externalAccounts/list");
  const accounts = useScreenQuery(read);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({
    address: "",
    host: "",
    username: "",
    password: "",
    smtpHost: "",
  });
  const clear = () => {
    setAdding(false);
    setDraft({ address: "", host: "", username: "", password: "", smtpHost: "" });
  };
  const stale = [read.queryKey, rpcQuery("mail/mailboxes").queryKey];
  const connect = useSave<ConnectImapAccountInput>({
    sensitive: true,
    save: (input, send) => send("mail/externalAccounts/connect", input),
    stale,
    onSaved: clear,
    onFailed: (error) =>
      Alert.alert(t`Email account`, errorText(error, t`Couldn't connect email account`)),
  });
  const disconnect = useSave<string>({
    save: (id, send) => send("mail/externalAccounts/disconnect", { id }),
    stale,
    onFailed: (error) =>
      Alert.alert(t`Email account`, errorText(error, t`Couldn't disconnect email account`)),
  });
  const fields = [
    { key: "address", label: t`Email address` },
    { key: "host", label: t`IMAP server (TLS port 993)` },
    { key: "username", label: t`Username (defaults to email)` },
    { key: "password", label: t`Password or app password` },
    { key: "smtpHost", label: t`SMTP server (TLS port 465, optional)` },
  ] as const;
  return (
    <View style={styles.catalogStack} testID="external-email-accounts">
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>{t`Email accounts`}</Text>
        {!adding && (
          <NativeActionButton
            label={t`Add email`}
            fill={false}
            prominence="secondary"
            onPress={() => setAdding(true)}
          />
        )}
      </View>
      {accounts.isError && (
        <NativeActionButton label={t`Retry`} onPress={() => void accounts.refetch()} />
      )}
      {(accounts.data ?? []).map((account) => (
        <View key={account.id} style={styles.row}>
          <View style={styles.grow}>
            <Text style={styles.title} numberOfLines={1}>
              {account.address}
            </Text>
            <Text style={styles.secondary} numberOfLines={1}>
              {account.host}
            </Text>
          </View>
          <NativeActionButton
            label={t`Disconnect`}
            fill={false}
            prominence="secondary"
            onPress={() =>
              Alert.alert(
                t`Disconnect email account?`,
                t`This removes the login from Vault, not messages from the mail server.`,
                [
                  { text: t`Cancel`, style: "cancel" },
                  {
                    text: t`Disconnect`,
                    style: "destructive",
                    onPress: () => disconnect.run(account.id),
                  },
                ],
              )
            }
          />
        </View>
      ))}
      {adding && (
        <View style={styles.card}>
          {fields.map((field) => (
            <View key={field.key} style={styles.grow}>
              <Text style={styles.secondary}>{field.label}</Text>
              <TextInput
                accessibilityLabel={field.label}
                style={styles.input}
                value={draft[field.key]}
                secureTextEntry={field.key === "password"}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType={field.key === "address" ? "email-address" : "default"}
                editable={!connect.pending}
                onChangeText={(value) => setDraft((prev) => ({ ...prev, [field.key]: value }))}
              />
            </View>
          ))}
          <Text
            style={styles.secondary}
          >{t`Your login is saved in Vault. Bots cannot use it by default.`}</Text>
          <NativeActionButton
            label={t`Connect`}
            disabled={
              connect.pending || !draft.address.trim() || !draft.host.trim() || !draft.password
            }
            onPress={() =>
              connect.run({
                ...draft,
                username: draft.username.trim() || draft.address.trim(),
                smtpHost: draft.smtpHost.trim() || undefined,
              })
            }
          />
          <NativeActionButton
            label={t`Cancel`}
            disabled={connect.pending}
            prominence="secondary"
            onPress={clear}
          />
        </View>
      )}
    </View>
  );
}
