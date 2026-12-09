import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { ALLOW_ANY_SITE_ANSWER } from "@rakazo/contracts";
import { isApprovalAskBlock } from "@rakazo/core";
import { routineApprovalActionLabel } from "@rakazo/i18n/routine-approval";
import { typeScale } from "@rakazo/ui-tokens";
import { useRouter } from "expo-router";
import type { TextProps } from "react-native";
import { Alert, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { plainAskTitle } from "../../lib/cards/ask-title";
import { useResolvedAppearance } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

const APPROVAL_SETTINGS = "approval-settings";

/**
 * An ask card's title. A pending approval has a menu beside it with a routine's Always allow,
 * every site on a fetch, and the approval settings.
 */
export function AskTitle({
  block,
  muted,
  textProps,
  onAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  muted: boolean;
  textProps: TextProps;
  /** Given while the viewer can answer the card. */
  onAnswer?: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const menu =
    onAnswer &&
    block.status !== "answered" &&
    !block.instructionUpdate &&
    isApprovalAskBlock(block);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
      <Text
        {...textProps}
        style={{
          flex: 1,
          color: muted ? tokens.mutedForeground : tokens.foreground,
          ...typeScale.cardTitle,
        }}
      >
        {block.instructionUpdate ? t`Update instructions?` : plainAskTitle(block.text ?? "")}
      </Text>
      {menu ? <ApprovalMenu block={block} onAnswer={onAnswer} /> : null}
    </View>
  );
}

function ApprovalMenu({
  block,
  onAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const appearance = useResolvedAppearance();
  const tokens = mobileTokens();
  const always = block.actions?.some((action) => action.id === "always");
  const items = [
    ...(block.routineUpdate && always
      ? [{ id: "always", title: routineApprovalActionLabel("always") ?? "" }]
      : []),
    ...(block.anySite && always ? [{ id: ALLOW_ANY_SITE_ANSWER, title: t`Allow every site` }] : []),
    { id: APPROVAL_SETTINGS, title: t`Approval settings…` },
  ];
  return (
    <MenuView
      actions={items}
      colorScheme={appearance}
      onPressAction={({ nativeEvent }) =>
        nativeEvent.event === APPROVAL_SETTINGS
          ? router.push("/approvals")
          : onAnswer(nativeEvent.event).catch((error: unknown) =>
              Alert.alert(t`Could not submit answer`, errorText(error, t`Please try again.`)),
            )
      }
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={t`More approval options`}
        style={{
          alignItems: "center",
          justifyContent: "center",
          minWidth: 44,
          minHeight: 44,
          marginTop: -11,
          marginEnd: -12,
        }}
      >
        <NativeSymbol
          ios="ellipsis"
          android="ellipsis-horizontal"
          size={20}
          color={tokens.foreground}
        />
      </View>
    </MenuView>
  );
}
