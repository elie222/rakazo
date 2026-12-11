import { useLingui } from "@lingui/react/macro";
import type { AskCodeOffer } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useContext } from "react";
import { StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { CodeOfferTargetContext } from "./code-offer-target";

/**
 * On a pending code card: a texted code the relay found and holds for the person to use. Mounted
 * for as long as the card can take one, so a refused tap still says why after the offer is gone.
 */
export function CodeOffer({ offer }: { offer: AskCodeOffer | undefined }) {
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
  const failed = answer.error ? (
    <Text style={{ color: tokens.destructive, ...typeScale.caption }}>
      {errorText(answer.error)}
    </Text>
  ) : null;
  if (!offer) return failed;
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
      {failed}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  buttons: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 12 },
});
