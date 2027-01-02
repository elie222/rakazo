import { useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ChatModelChoice, ModelPickerDrillRow, ModelPickerPath } from "@rakazo/core";
import {
  buildModelPickerView,
  groupModelChoices,
  modelChoiceSearchText,
  modelMark,
} from "@rakazo/core";
import { useNavigation } from "expo-router";
import type { ReactElement } from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  BackHandler,
  Platform,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useContentBottomInset } from "../../lib/layout/content-bottom-inset";
import { useFloatingHeaderInset } from "../../lib/layout/floating-header";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsLabel, SettingsRow } from "../settings/settings-group";
import { ListSearchInput } from "../ui/list-search-input";
import { Checkmark } from "../ui/row-accessories";
import { TextOnlyMark } from "../ui/text-only-mark";
import { ModelMarkIcon } from "./model-mark";

type PickerRowItem =
  | { kind: "model"; choice: ChatModelChoice }
  | { kind: "drill"; drill: ModelPickerDrillRow }
  | { kind: "more-providers"; label: string };

type PickerListSection = {
  key: string;
  heading?: string;
  collapsed: boolean;
  connect: boolean;
  data: PickerRowItem[];
};

/** Searchable grouped model cells shared by chat and connection settings. */
export function ModelPickerList({
  choices,
  selectedKey,
  onSelect,
  error,
  providerLabel,
  rootTitle,
  emptyMessage,
  connectChoices,
  header,
  footer,
  latestOnly = false,
}: {
  choices: readonly ChatModelChoice[] | null;
  /** List each model's newest version, with the older ones behind Show more. */
  latestOnly?: boolean;
  /** Settings for the chosen model, above the list so they never need a scroll. */
  header?: ReactElement;
  /** Controls shown after the model list (for example, adding another provider). */
  footer?: ReactElement;
  /** Providers that need a connection first, listed after the models. */
  connectChoices?: readonly ChatModelChoice[];
  selectedKey: string;
  onSelect: (choice: ChatModelChoice) => void;
  error?: string | null;
  emptyMessage?: string;
  /** A single-provider picker only needs vendor headings. */
  providerLabel?: string;
  /** Title restored on the navigation header when stepping back to the top level. */
  rootTitle?: string;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const contentBottomInset = useContentBottomInset();
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const headerInset = useFloatingHeaderInset();
  const list = useRef<SectionList<PickerRowItem, PickerListSection>>(null);
  const [path, setPath] = useState<ModelPickerPath>({});
  const wasDrilledIn = useRef(false);

  const rows = [
    ...(choices ?? []).map((choice) => ({ choice, connect: false })),
    ...(connectChoices ?? []).map((choice) => ({
      choice: { ...choice, providerLabel: undefined },
      connect: true,
    })),
  ];
  const { query, setQuery, showSearch, visible } = useListSearch(rows, {
    text: (row) => modelChoiceSearchText(row.choice),
  });
  const changeQuery = useCallback(
    (text: string) => {
      setQuery(text);
    },
    [setQuery],
  );

  // Older versions and excess models wait behind Show more, one provider at a time;
  // multi-vendor routers sit behind drill-down rows. Searching reveals all matches in scope.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [showAllProviders, setShowAllProviders] = useState(false);
  const searching = Boolean(query.trim());

  const view = useMemo(() => {
    if (!choices) return null;
    return buildModelPickerView(
      visible.flatMap((row) => (row.connect ? [] : [row.choice])),
      {
        selectedKey,
        path,
        searching,
        latestOnly,
        expanded,
        showAllProviders,
        singleProviderLabel: providerLabel,
      },
    );
  }, [
    choices,
    visible,
    selectedKey,
    path,
    searching,
    latestOnly,
    expanded,
    showAllProviders,
    providerLabel,
  ]);

  const isDrilledIn = Boolean(view?.parentPath);

  const navigateTo = useCallback((nextPath: ModelPickerPath) => {
    setPath(nextPath);
    list.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
  }, []);

  const stepBack = useCallback(() => {
    if (!view?.parentPath) return;
    navigateTo(view.parentPath);
  }, [view?.parentPath, navigateTo]);

  useLayoutEffect(() => {
    const searchOptions =
      Platform.OS === "android"
        ? undefined
        : {
            headerSearchBarOptions: showSearch
              ? {
                  placeholder: t`Search`,
                  hideWhenScrolling: false,
                  hideNavigationBar: false,
                  autoCapitalize: "none",
                  onChangeText: (event: { nativeEvent: { text: string } }) =>
                    changeQuery(event.nativeEvent.text),
                  onCancelButtonPress: () => changeQuery(""),
                  onClose: () => changeQuery(""),
                }
              : undefined,
          };

    let nextOptions: Record<string, unknown> | undefined = searchOptions;
    if (view?.parentPath) {
      wasDrilledIn.current = true;
      nextOptions = {
        ...searchOptions,
        title: view.title ?? rootTitle ?? t`Model`,
        headerBackVisible: false,
        ...(iosAtLeast(26)
          ? {
              unstable_headerLeftItems: () => [
                {
                  type: "button" as const,
                  label: t`Back`,
                  icon: { type: "sfSymbol" as const, name: "chevron.backward" as const },
                  onPress: stepBack,
                },
              ],
            }
          : {
              headerLeft: () => (
                <NativeActionButton
                  fill={false}
                  label={t`Back`}
                  prominence="secondary"
                  onPress={stepBack}
                />
              ),
            }),
      };
    } else if (wasDrilledIn.current) {
      wasDrilledIn.current = false;
      nextOptions = {
        ...searchOptions,
        title: rootTitle ?? t`Model`,
        headerBackVisible: true,
        headerLeft: undefined,
        ...(iosAtLeast(26) ? { unstable_headerLeftItems: undefined } : {}),
      };
    }
    if (nextOptions) navigation.setOptions(nextOptions);
  }, [navigation, t, changeQuery, showSearch, view?.parentPath, view?.title, rootTitle, stepBack]);

  useEffect(() => {
    if (!view?.parentPath || !BackHandler?.addEventListener) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      stepBack();
      return true;
    });
    return () => subscription.remove();
  }, [view?.parentPath, stepBack]);

  const sections = useMemo<PickerListSection[]>(() => {
    if (!view) return [];
    const modelSections: PickerListSection[] = view.sections.map((section) => ({
      key: section.key,
      heading: section.heading,
      collapsed: section.collapsed,
      connect: false,
      data: section.data.map((choice) => ({ kind: "model" as const, choice })),
    }));
    const drillSection: PickerListSection[] = view.drillRows.length
      ? [
          {
            key: `drill:${path.router ?? "root"}`,
            heading: undefined,
            collapsed: false,
            connect: false,
            data: view.drillRows.map((drill) => ({ kind: "drill" as const, drill })),
          },
        ]
      : [];
    const moreProvidersSection: PickerListSection[] = view.hasMoreProviders
      ? [
          {
            key: "more-providers",
            heading: undefined,
            collapsed: false,
            connect: false,
            data: [{ kind: "more-providers" as const, label: t`More providers` }],
          },
        ]
      : [];
    const connect = isDrilledIn
      ? []
      : groupModelChoices(
          visible.flatMap((row) => (row.connect ? [row.choice] : [])),
          "",
        ).flatMap((section) => section.data);
    return [
      ...modelSections,
      ...drillSection,
      ...moreProvidersSection,
      ...(connect.length
        ? [
            {
              key: "connect",
              heading: undefined,
              collapsed: false,
              connect: true,
              data: connect.map((choice) => ({ kind: "model" as const, choice })),
            },
          ]
        : []),
    ];
  }, [view, path.router, isDrilledIn, visible, t]);

  const noMatchesMessage = emptyMessage ?? t`No matching models`;
  const noMatches = choices !== null && sections.length === 0;

  // The search field keeps focus, so tell screen readers once when the results run out.
  useEffect(() => {
    if (noMatches) AccessibilityInfo.announceForAccessibility(noMatchesMessage);
  }, [noMatches, noMatchesMessage]);

  const visibleHeader = isDrilledIn ? undefined : header;
  const visibleFooter = isDrilledIn ? undefined : footer;

  return (
    <SectionList
      ref={list}
      key={
        Platform.OS === "android" ? "android" : `${path.router ?? ""}:${path.vendor ?? ""}:${query}`
      }
      style={[styles.screen, sideInsets]}
      contentContainerStyle={[
        styles.content,
        { paddingTop: headerInset + 16, paddingBottom: contentBottomInset + 72 },
      ]}
      // Reserve the transparent bar explicitly: native search can drop its automatic inset.
      automaticallyAdjustKeyboardInsets={!rootAvoidsKeyboard}
      contentInsetAdjustmentBehavior={headerInset > 0 ? "never" : "automatic"}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      sections={sections}
      stickySectionHeadersEnabled={false}
      renderSectionHeader={({ section }) => {
        if (!section.heading) return null;
        const models = section.data.flatMap((item) => (item.kind === "model" ? [item.choice] : []));
        const mark = sectionMark(models);
        return (
          <View style={styles.sectionHeading}>
            <SettingsLabel
              leading={
                mark ? (
                  <ModelMarkIcon mark={mark} size={12} color={native.secondaryLabel} />
                ) : undefined
              }
            >
              {section.heading}
            </SettingsLabel>
          </View>
        );
      }}
      renderSectionFooter={({ section }) => (
        <>
          {section.collapsed ? (
            <View style={[styles.cell, styles.last]}>
              <View style={styles.separator} />
              <SettingsRow
                accessibilityRole="button"
                title={t`Show more`}
                tinted
                onPress={() => setExpanded(new Set(expanded).add(section.key))}
              />
            </View>
          ) : null}
          <View style={styles.sectionGap} />
        </>
      )}
      keyExtractor={(item) =>
        item.kind === "model"
          ? item.choice.key || "space-default"
          : item.kind === "drill"
            ? item.drill.key
            : "more-providers"
      }
      ItemSeparatorComponent={() => (
        <View style={styles.cell}>
          <View style={styles.separator} />
        </View>
      )}
      ListHeaderComponent={
        Platform.OS === "android" && showSearch ? (
          <>
            <ListSearchInput query={query} setQuery={changeQuery} />
            {visibleHeader}
          </>
        ) : (
          visibleHeader
        )
      }
      ListFooterComponent={visibleFooter}
      ListEmptyComponent={
        error || noMatches ? (
          <Text style={styles.empty}>{error ?? noMatchesMessage}</Text>
        ) : (
          <ActivityIndicator color={native.secondaryLabel} />
        )
      }
      renderItem={({ item, index, section }) => {
        if (item.kind === "more-providers") {
          return (
            <View style={[styles.cell, styles.first, styles.last]}>
              <SettingsRow
                accessibilityRole="button"
                title={item.label}
                tinted
                onPress={() => setShowAllProviders(true)}
              />
            </View>
          );
        }
        if (item.kind === "drill") {
          const mark = modelMark(item.drill.markSource);
          return (
            <View
              style={[
                styles.cell,
                index === 0 && styles.first,
                index === section.data.length - 1 && styles.last,
              ]}
            >
              <SettingsRow
                accessibilityRole="button"
                accessibilityLabel={
                  item.drill.selectedLabel
                    ? `${item.drill.label}, ${item.drill.selectedLabel}`
                    : item.drill.label
                }
                leading={
                  mark ? <ModelMarkIcon mark={mark} size={18} color={native.label} /> : undefined
                }
                title={item.drill.label}
                value={item.drill.selectedLabel}
                chevron="right"
                onPress={() => navigateTo(item.drill.nextPath)}
              />
            </View>
          );
        }
        const choice = item.choice;
        const selected = choice.key === selectedKey;
        return (
          <View
            style={[
              styles.cell,
              index === 0 && styles.first,
              index === section.data.length - 1 && !section.collapsed && styles.last,
            ]}
          >
            <SettingsRow
              accessibilityRole="button"
              accessibilityLabel={
                choice.detail ? `${choice.label}, ${choice.detail}` : choice.label
              }
              accessibilityHint={choice.images === false ? t`Can't read images` : undefined}
              accessibilityState={{ selected }}
              onPress={() => onSelect(choice)}
              leading={
                !section.heading && choice.provider ? (
                  <ModelMarkIcon
                    mark={modelMark({ provider: choice.provider, providerName: choice.label })}
                    size={18}
                    color={native.label}
                  />
                ) : undefined
              }
              title={choice.title ?? choice.label}
              detail={choice.detail}
              value={section.connect ? t`Connect` : undefined}
              chevron={section.connect ? "right" : undefined}
              trailing={
                choice.images === false || selected ? (
                  <View style={styles.trailing}>
                    {choice.images === false ? <TextOnlyMark /> : null}
                    {selected ? <Checkmark /> : null}
                  </View>
                ) : null
              }
            />
          </View>
        );
      }}
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    content: { paddingHorizontal: 16 },
    sectionHeading: { paddingBottom: 7 },
    sectionGap: { height: 20 },
    trailing: { flexDirection: "row", alignItems: "center", gap: 10 },
    cell: { backgroundColor: native.fill, overflow: "hidden" },
    first: { borderTopLeftRadius: 16, borderTopRightRadius: 16, borderCurve: "continuous" },
    last: { borderBottomLeftRadius: 16, borderBottomRightRadius: 16, borderCurve: "continuous" },
    separator: {
      height: StyleSheet.hairlineWidth,
      marginStart: 16,
      backgroundColor: native.separator,
    },
    empty: {
      color: native.secondaryLabel,
      fontSize: 15,
      paddingHorizontal: 16,
      paddingVertical: 10,
      textAlign: "center",
    },
  });
}

/** A provider section's maker, when its models share one. */
function sectionMark(models: readonly ChatModelChoice[]) {
  const first = models[0] ? modelMark(models[0]) : undefined;
  return first && models.every((model) => modelMark(model) === first) ? first : undefined;
}
