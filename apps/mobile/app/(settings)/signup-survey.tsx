import { useLingui } from "@lingui/react/macro";
import type {
  SignupSurvey as SignupSurveyAnswers,
  SignupSurveySource,
  SignupSurveyTeamSize,
  SignupWalkthroughStep,
} from "@rakazo/contracts";
import {
  SIGNUP_SURVEY_SOURCE_MAX,
  SIGNUP_SURVEY_TEAM_SIZE_CHOICES,
  signupSurveyAnswers,
  signupSurveyAsksTeamSize,
  signupSurveySourceValue,
  signupWalkthrough,
} from "@rakazo/contracts";
import { pickOnboardingApps } from "@rakazo/core";
import { signupSourceChoices, signupUseChoices } from "@rakazo/i18n/signup-survey";
import { typeScale } from "@rakazo/ui-tokens";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useContext, useState } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsRow,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { MenuPickerMenu } from "../../components/ui/menu-picker";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useSideInsets } from "../../lib/layout/side-insets";
import { hapticSelection } from "../../lib/native/haptics";
import { native, useMobileTokens, useThemedStyles } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { closeSettingsSheet } from "../../lib/settings/settings-sheet";

type Use = NonNullable<SignupSurveyAnswers["use"]>;

const BOT_ACCOUNT_MANAGER = require("../../assets/onboarding/account-manager.png");
const BOT_CHIEF_OF_STAFF = require("../../assets/onboarding/chief-of-staff.png");
const BOT_CODING_AGENT = require("../../assets/onboarding/coding-agent.png");
const BOT_INBOX_MANAGER = require("../../assets/onboarding/inbox-manager.png");
const BOT_ORANGE_FLAGSHIP = require("../../assets/onboarding/sales-outbound.png");

/**
 * First-run walkthrough and optional survey shown once after signing up on a billing deployment.
 * Controlled by the `onboarding-walkthrough` A/B test (`classic` vs `walkthrough`).
 */
export default function SignupSurvey() {
  const me = useScreenQuery(rpcQuery("me"));
  const appsCatalog = useScreenQuery(rpcQuery("connections/catalog"));
  const hasOnboardingApps = pickOnboardingApps(appsCatalog.data ?? [], []).length > 0;
  if (me.data?.onboardingWalkthrough)
    return <WalkthroughSignupSurvey hasOnboardingApps={hasOnboardingApps} />;
  return <ClassicSignupSurvey hasOnboardingApps={hasOnboardingApps} />;
}

function ClassicSignupSurvey({ hasOnboardingApps }: { hasOnboardingApps: boolean }) {
  const call = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const stacked = useStackedSettings();
  const [reason, setReason] = useState("");
  const [use, setUse] = useState<Use>();
  const [teamSize, setTeamSize] = useState<SignupSurveyTeamSize>();
  const [sourceChoice, setSourceChoice] = useState<SignupSurveySource>();
  const [otherSource, setOtherSource] = useState("");
  const answers = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (survey: SignupSurveyAnswers, send) => {
      if (hasOnboardingApps) router.replace("/onboarding/apps");
      else closeSettingsSheet();
      await send("onboarding/signupSurvey", survey);
    },
    closesScreen: true,
  });
  const uses = signupUseChoices();

  return (
    <KeyboardAvoidingView
      enabled={!call}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.screen}
    >
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[
          styles.classicContent,
          stacked && styles.compactContent,
          { paddingTop: Math.max(insets.top + 16, 24) },
        ]}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.questionTitle}>{t`Welcome to Rakazo`}</Text>
        <SettingsGroup>
          <ClassicChoiceRow
            choices={uses}
            label={t`How will you use Rakazo?`}
            onChange={setUse}
            value={use}
          />
          {signupSurveyAsksTeamSize(use) ? (
            <ClassicChoiceRow
              choices={SIGNUP_SURVEY_TEAM_SIZE_CHOICES}
              label={t`How big is your team?`}
              onChange={setTeamSize}
              value={teamSize}
            />
          ) : null}
        </SettingsGroup>
        <SettingsGroup label={t`How did you hear about us?`}>
          <View style={styles.classicChipsWrap}>
            <SourceChips
              choice={sourceChoice}
              onChange={setSourceChoice}
              styles={styles}
              tokens={tokens}
              compact
            />
          </View>
          {sourceChoice === "other" ? (
            <TextInput
              accessibilityLabel={t`Where did you hear about us?`}
              autoFocus
              maxLength={SIGNUP_SURVEY_SOURCE_MAX}
              onChangeText={setOtherSource}
              placeholder={t`Where did you hear about us?`}
              placeholderTextColor={native.tertiaryLabel}
              style={[
                styles.classicInput,
                styles.classicOtherInput,
                { borderTopColor: tokens.border },
              ]}
              value={otherSource}
            />
          ) : null}
        </SettingsGroup>
        <SettingsGroup label={t`What do you most want Rakazo to help with?`}>
          <TextInput
            accessibilityLabel={t`What do you most want Rakazo to help with?`}
            maxLength={2000}
            multiline
            onChangeText={setReason}
            placeholder={t`Optional`}
            placeholderTextColor={native.tertiaryLabel}
            style={[styles.classicInput, styles.multiline]}
            textAlignVertical="top"
            value={reason}
          />
        </SettingsGroup>
        <NativeActionButton
          label={t`Continue`}
          onPress={() =>
            answers.run(
              signupSurveyAnswers({
                reason,
                use,
                teamSize,
                source: signupSurveySourceValue(sourceChoice, otherSource),
              }),
            )
          }
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function ClassicChoiceRow<T extends string>({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: readonly { key: T; label: string }[];
  value: T | undefined;
  onChange: (value: T) => void;
}) {
  return (
    <MenuPickerMenu
      choices={choices}
      label={label}
      onChange={(key) => {
        const match = choices.find((choice) => choice.key === key);
        if (match) onChange(match.key);
      }}
      value={value ?? ""}
    >
      <View>
        <SettingsRow
          accessibilityLabel={label}
          accessibilityRole="button"
          accessible
          title={label}
          trailing={
            <NativeSymbol
              android="chevron-expand"
              color={native.tertiaryLabel}
              ios="chevron.up.chevron.down"
              size={13}
            />
          }
          value={choices.find((choice) => choice.key === value)?.label}
        />
      </View>
    </MenuPickerMenu>
  );
}

function WalkthroughSignupSurvey({ hasOnboardingApps }: { hasOnboardingApps: boolean }) {
  const call = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { step: stepParam } = useLocalSearchParams<{ step?: string }>();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const [use, setUse] = useState<Use>();
  const [teamSize, setTeamSize] = useState<SignupSurveyTeamSize>();
  const [sourceChoice, setSourceChoice] = useState<SignupSurveySource>();
  const [otherSource, setOtherSource] = useState("");
  const [reason, setReason] = useState("");

  const answers = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (survey: SignupSurveyAnswers, send) => {
      // Answers are optional, so a slow or failed save never holds up the new account.
      if (hasOnboardingApps) router.replace("/onboarding/apps");
      else closeSettingsSheet();
      await send("onboarding/signupSurvey", survey);
    },
    closesScreen: true,
  });

  const { currentStep, isIntro, nextStep, prevStep } = signupWalkthrough(stepParam, use);

  const uses = signupUseChoices();

  function goTo(step: SignupWalkthroughStep) {
    router.setParams({ step });
  }

  function finish(override?: Partial<{ use: Use; teamSize: SignupSurveyTeamSize }>) {
    answers.run(
      signupSurveyAnswers({
        reason,
        use: override?.use ?? use,
        teamSize: override?.teamSize ?? teamSize,
        source: signupSurveySourceValue(sourceChoice, otherSource),
      }),
    );
  }

  function next() {
    hapticSelection();
    if (nextStep) goTo(nextStep);
    else finish();
  }

  function skip() {
    hapticSelection();
    if (currentStep === "use") {
      setUse(undefined);
      setTeamSize(undefined);
      goTo("source");
      return;
    }
    if (currentStep === "team-size") {
      setTeamSize(undefined);
      goTo("source");
      return;
    }
    next();
  }

  function back() {
    hapticSelection();
    if (prevStep) goTo(prevStep);
  }

  function chooseUse(choice: Use) {
    hapticSelection();
    setUse(choice);
    if (!signupSurveyAsksTeamSize(choice)) {
      setTeamSize(undefined);
      goTo("source");
    } else {
      goTo("team-size");
    }
  }

  function chooseTeamSize(choice: SignupSurveyTeamSize) {
    hapticSelection();
    setTeamSize(choice);
    goTo("source");
  }

  return (
    <KeyboardAvoidingView
      enabled={!call}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.screen}
    >
      <View style={[sideInsets, styles.topNav, { paddingTop: Math.max(insets.top + 8, 16) }]}>
        {prevStep ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t`Back`}
            onPress={back}
            hitSlop={16}
            style={styles.backButton}
          >
            <NativeSymbol
              ios="chevron.left"
              android="chevron-back"
              size={20}
              color={native.secondaryLabel}
            />
          </Pressable>
        ) : (
          <View style={styles.backButton} />
        )}
      </View>

      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.body}>
          {currentStep === "team" ? (
            <IntroSlide
              graphic={
                <View style={styles.crewRow}>
                  <Image
                    source={BOT_ACCOUNT_MANAGER}
                    style={[styles.crewSideBot, { marginRight: -16 }]}
                    resizeMode="contain"
                    accessible={false}
                  />
                  <Image
                    source={BOT_CHIEF_OF_STAFF}
                    style={styles.crewCenterBot}
                    resizeMode="contain"
                    accessible={false}
                  />
                  <Image
                    source={BOT_CODING_AGENT}
                    style={[styles.crewSideBot, { marginLeft: -16 }]}
                    resizeMode="contain"
                    accessible={false}
                  />
                </View>
              }
              title={t`Meet your AI team`}
              subtitle={t`Bots that work in their own computer while you're away.`}
              styles={styles}
            />
          ) : null}

          {currentStep === "routines" ? (
            <IntroSlide
              graphic={
                <Image
                  source={BOT_INBOX_MANAGER}
                  style={styles.heroBot}
                  resizeMode="contain"
                  accessible={false}
                />
              }
              title={t`Set routines, stay in flow`}
              subtitle={t`Schedule daily briefs, inbox triage, and recurring tasks.`}
              styles={styles}
            />
          ) : null}

          {currentStep === "models" ? (
            <IntroSlide
              graphic={
                <Image
                  source={BOT_ORANGE_FLAGSHIP}
                  style={styles.heroBot}
                  resizeMode="contain"
                  accessible={false}
                />
              }
              title={t`Use your own AI or ours`}
              subtitle={t`Use your ChatGPT or Claude subscription, add an API key, or buy AI credits.`}
              styles={styles}
            />
          ) : null}

          {currentStep === "use" ? (
            <View style={styles.questionBlock}>
              <Text style={styles.questionTitle}>{t`How will you use Rakazo?`}</Text>
              <View style={styles.optionsList}>
                {uses.map((choice) => (
                  <OptionCard
                    key={choice.key}
                    label={choice.label}
                    selected={use === choice.key}
                    onPress={() => chooseUse(choice.key)}
                    styles={styles}
                    tokens={tokens}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {currentStep === "team-size" ? (
            <View style={styles.questionBlock}>
              <Text style={styles.questionTitle}>{t`How big is your team?`}</Text>
              <View style={styles.optionsList}>
                {SIGNUP_SURVEY_TEAM_SIZE_CHOICES.map((choice) => (
                  <OptionCard
                    key={choice.key}
                    label={choice.label}
                    selected={teamSize === choice.key}
                    onPress={() => chooseTeamSize(choice.key)}
                    styles={styles}
                    tokens={tokens}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {currentStep === "source" ? (
            <View style={styles.questionBlock}>
              <Text style={styles.questionTitle}>{t`How did you hear about us?`}</Text>
              <SourceChips
                choice={sourceChoice}
                onChange={setSourceChoice}
                styles={styles}
                tokens={tokens}
              />
              {sourceChoice === "other" ? (
                <TextInput
                  accessibilityLabel={t`Where did you hear about us?`}
                  autoFocus
                  maxLength={SIGNUP_SURVEY_SOURCE_MAX}
                  onChangeText={setOtherSource}
                  onSubmitEditing={next}
                  placeholder={t`Where did you hear about us?`}
                  placeholderTextColor={native.tertiaryLabel}
                  returnKeyType="next"
                  style={[
                    styles.input,
                    { backgroundColor: tokens.secondary, borderColor: tokens.border },
                  ]}
                  value={otherSource}
                />
              ) : null}
            </View>
          ) : null}

          {currentStep === "reason" ? (
            <View style={styles.questionBlock}>
              <Text style={styles.questionTitle}>
                {t`What do you most want Rakazo to help with?`}
              </Text>
              <TextInput
                accessibilityLabel={t`What do you most want Rakazo to help with?`}
                autoFocus
                maxLength={2000}
                multiline
                onChangeText={setReason}
                placeholder={t`Optional`}
                placeholderTextColor={native.tertiaryLabel}
                style={[
                  styles.input,
                  styles.multiline,
                  { backgroundColor: tokens.secondary, borderColor: tokens.border },
                ]}
                textAlignVertical="top"
                value={reason}
              />
            </View>
          ) : null}
        </View>
      </ScrollView>

      <View
        style={[sideInsets, styles.footer, { paddingBottom: Math.max(insets.bottom + 24, 36) }]}
      >
        {isIntro ? (
          <Pressable
            accessibilityRole="button"
            onPress={next}
            style={({ pressed }) => [
              styles.primaryButton,
              { backgroundColor: tokens.primary, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={[styles.primaryButtonLabel, { color: tokens.primaryForeground }]}>
              {currentStep === "models" ? t`Get started` : t`Next`}
            </Text>
          </Pressable>
        ) : currentStep === "source" || currentStep === "reason" ? (
          <Pressable
            accessibilityRole="button"
            onPress={next}
            style={({ pressed }) => [
              styles.primaryButton,
              { backgroundColor: tokens.primary, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={[styles.primaryButtonLabel, { color: tokens.primaryForeground }]}>
              {t`Continue`}
            </Text>
          </Pressable>
        ) : (
          <Pressable accessibilityRole="button" onPress={skip} style={styles.skipButton}>
            <Text style={styles.skipLabel}>{t`Skip`}</Text>
          </Pressable>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

function IntroSlide({
  graphic,
  title,
  subtitle,
  styles,
}: {
  graphic: React.ReactNode;
  title: string;
  subtitle: string;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View style={styles.introBlock}>
      <View style={styles.graphicWrap}>{graphic}</View>
      <Text style={styles.introTitle}>{title}</Text>
      <Text style={styles.introSubtitle}>{subtitle}</Text>
    </View>
  );
}

function OptionCard({
  label,
  selected,
  onPress,
  styles,
  tokens,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  styles: ReturnType<typeof createStyles>;
  tokens: ReturnType<typeof useMobileTokens>;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.optionCard,
        {
          backgroundColor: selected ? tokens.primary : tokens.secondary,
          borderColor: selected ? tokens.primary : tokens.border,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.optionLabel,
          { color: selected ? tokens.primaryForeground : tokens.foreground },
        ]}
      >
        {label}
      </Text>
      <NativeSymbol
        ios={selected ? "checkmark" : "chevron.right"}
        android={selected ? "checkmark" : "chevron-forward"}
        size={15}
        color={selected ? tokens.primaryForeground : native.tertiaryLabel}
      />
    </Pressable>
  );
}

function SourceChips({
  choice,
  onChange,
  styles,
  tokens,
  compact = false,
}: {
  choice: SignupSurveySource | undefined;
  onChange: (next: SignupSurveySource | undefined) => void;
  styles: ReturnType<typeof createStyles>;
  tokens: ReturnType<typeof useMobileTokens>;
  compact?: boolean;
}) {
  const choices = signupSourceChoices();
  return (
    <View style={styles.chipsWrap}>
      {choices.map((option) => {
        const selected = choice === option.key;
        return (
          <Pressable
            key={option.key}
            accessibilityLabel={option.label}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => {
              hapticSelection();
              onChange(selected ? undefined : option.key);
            }}
            style={({ pressed }) => [
              styles.chip,
              compact && styles.chipCompact,
              {
                backgroundColor: selected ? tokens.primary : tokens.secondary,
                borderColor: selected ? tokens.primary : tokens.border,
                opacity: pressed ? 0.85 : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.chipLabel,
                compact && styles.chipLabelCompact,
                { color: selected ? tokens.primaryForeground : tokens.foreground },
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    classicContent: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 28 },
    compactContent: { paddingHorizontal: 8 },
    classicChipsWrap: {
      padding: 12,
    },
    classicOtherInput: {
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    chipsWrap: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 8,
    },
    chip: {
      paddingHorizontal: 16,
      paddingVertical: 11,
      borderRadius: 999,
      borderWidth: 1,
    },
    chipCompact: {
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    chipLabel: {
      fontSize: 16,
      fontWeight: "500",
    },
    chipLabelCompact: {
      fontSize: 15,
    },
    classicInput: {
      minHeight: 48,
      paddingHorizontal: 16,
      paddingVertical: 12,
      color: native.label,
      fontSize: 16,
    },
    topNav: {
      paddingHorizontal: 16,
      paddingBottom: 4,
      minHeight: 44,
      justifyContent: "center",
    },
    backButton: {
      width: 36,
      height: 36,
      alignItems: "center",
      justifyContent: "center",
    },
    content: {
      flexGrow: 1,
      paddingHorizontal: 24,
      paddingBottom: 24,
      justifyContent: "center",
    },
    body: {
      justifyContent: "center",
    },
    introBlock: {
      alignItems: "center",
      paddingHorizontal: 8,
      gap: 14,
    },
    graphicWrap: {
      marginBottom: 12,
      alignItems: "center",
      justifyContent: "center",
      minHeight: 148,
    },
    crewRow: {
      flexDirection: "row",
      alignItems: "flex-end",
      justifyContent: "center",
    },
    crewSideBot: {
      width: 100,
      height: 100,
      zIndex: 1,
    },
    crewCenterBot: {
      width: 138,
      height: 138,
      zIndex: 2,
    },
    heroBot: {
      width: 156,
      height: 156,
    },
    introTitle: {
      ...typeScale.title,
      color: native.label,
      textAlign: "center",
      fontSize: 30,
      lineHeight: 36,
      fontWeight: "700",
    },
    introSubtitle: {
      color: native.secondaryLabel,
      textAlign: "center",
      fontSize: 17,
      lineHeight: 24,
      maxWidth: 300,
    },
    questionBlock: {
      gap: 22,
    },
    questionTitle: {
      color: native.label,
      fontSize: 26,
      lineHeight: 32,
      fontWeight: "700",
    },
    optionsList: {
      gap: 12,
    },
    optionCard: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 20,
      paddingVertical: 18,
      borderRadius: 16,
      borderWidth: 1,
    },
    optionLabel: {
      fontSize: 17,
      fontWeight: "500",
    },
    input: {
      minHeight: 56,
      paddingHorizontal: 18,
      paddingVertical: 16,
      borderRadius: 16,
      borderWidth: 1,
      color: native.label,
      fontSize: 17,
    },
    multiline: {
      minHeight: 132,
    },
    footer: {
      paddingHorizontal: 24,
      paddingTop: 16,
    },
    primaryButton: {
      height: 56,
      borderRadius: 999,
      alignItems: "center",
      justifyContent: "center",
    },
    primaryButtonLabel: {
      fontSize: 17,
      fontWeight: "600",
    },
    skipButton: {
      alignSelf: "center",
      paddingVertical: 14,
      paddingHorizontal: 24,
    },
    skipLabel: {
      color: native.secondaryLabel,
      fontSize: 16,
      fontWeight: "500",
    },
  });
}
