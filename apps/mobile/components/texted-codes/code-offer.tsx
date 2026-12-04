import { useLingui } from "@lingui/react/macro";
import type { AskCodeOffer, TextedCodeCardNote } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { createContext, useContext } from "react";
import { StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";

/** The thread and message a row's code card belongs to, for answering its texted-code offer. */
export const CodeOfferTargetContext = createContext<
  { target: MobileArtifactTarget; messageId: string; runId: string } | undefined
>(undefined);

/** On a pending code card: a texted code the relay found and holds for the person to use. */
export function CodeOffer({ offer }: { offer: AskCodeOffer }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const card = useContext(CodeOfferTargetContext);
  const answer = useSave({
    save: (use: boolean, send) =>
      send("textedCodes/answerOffer", {
        ...card!.target,
        runId: card!.runId,
        messageId: card!.messageId,
        use,
      }),
  });
  if (!card) return null;
  const { sender, site } = offer;
  return (
    <View testID="texted-code-offer" style={[styles.box, { backgroundColor: tokens.muted }]}>
      <Text style={{ color: tokens.foreground, ...typeScale.body }}>
        {t`Use texts from ${sender} for ${site}?`}
      </Text>
      <View style={styles.buttons}>
        <NativeActionButton
          label={t`Not now`}
          disabled={answer.pending}
          fill={false}
          prominence="quiet"
          onPress={() => answer.run(false)}
        />
        <NativeActionButton
          label={t`Use`}
          busy={answer.pending}
          fill={false}
          onPress={() => answer.run(true)}
        />
      </View>
      {answer.error ? (
        <Text style={{ color: tokens.destructive, ...typeScale.caption }}>
          {errorText(answer.error)}
        </Text>
      ) : null}
    </View>
  );
}

/** On a pending code card: why no texted code will be typed for it. */
export function CodeNote({ note }: { note: TextedCodeCardNote }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const text: Record<TextedCodeCardNote, string> = {
    computer_busy: t`A texted code waits until no other run is using this bot's computer.`,
    adjacency: t`No texted code here: the bot did more than sign in before asking.`,
    not_login_bot: t`Texted codes are typed only for a login bot.`,
  };
  return (
    <Text
      testID="texted-code-note"
      style={{ color: tokens.mutedForeground, ...typeScale.secondary }}
    >
      {text[note]}
    </Text>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  buttons: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 12 },
});
