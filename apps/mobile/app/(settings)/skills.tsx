import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { CapabilityInstall, SkillDirectoryEntry } from "@rakazo/contracts";
import {
  BUILD_A_PLUGIN_DOCS_URL,
  browseSkillPacks,
  filterSkillDirectoryResults,
  pluginSite,
  SKILL_DIRECTORY_DEBOUNCE_MS,
  skillDirectoryQuery,
  sortOwnSkills,
} from "@rakazo/core";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { BotTemplateIcon } from "../../components/bots/bot-template-icon";
import { PluginIcon } from "../../components/integrations/plugin-icon";
import { SkillImport } from "../../components/integrations/skill-import";
import { SkillSymbol } from "../../components/integrations/skill-symbol";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { ListSearchInput } from "../../components/ui/list-search-input";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { Chevron } from "../../components/ui/row-accessories";
import type { PluginParams } from "../../lib/integrations/plugin-marketplace";
import {
  gitImportParams,
  installedPluginParams,
  pluginParams,
  pluginSkillCount,
  skillPacks,
} from "../../lib/integrations/plugin-marketplace";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { openExternalUrl } from "../../lib/platform/open-url";
import { rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

const LOGO_SIZE = 32;

/** Your skills in this space, the skills plugins added, and skill packs to browse. */
export default function SkillsScreen() {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const skills = useScreenQuery(rpcQuery("agentSkills/list"));
  const catalog = useScreenQuery(rpcQuery("marketplace/catalog", { query: "" }));
  const capabilities = useScreenQuery(rpcQuery("capabilities/list"));
  const [query, setQuery] = useState("");
  const [directoryTerm, setDirectoryTerm] = useState("");
  const [importing, setImporting] = useState(false);
  const [plugin, setPlugin] = useState(false);
  const [gitUrl, setGitUrl] = useState("");
  const directorySearch = skillDirectoryQuery(query, directoryTerm);
  useTimeout(
    () => setDirectoryTerm(directorySearch.term),
    directorySearch.eligible && !directorySearch.requested ? SKILL_DIRECTORY_DEBOUNCE_MS : null,
    directorySearch.term,
  );
  const directory = useScreenQuery(
    rpcQuery("marketplace/skillDirectorySearch", { query: directorySearch.term }),
    { enabled: directorySearch.requested, onFocus: false, onForeground: false },
  );

  // Plugin skills are listed by their skill pack, not one by one.
  const ownSkills = sortOwnSkills(skills.data ?? []);
  const entries = catalog.data?.entries ?? [];
  const installs = (capabilities.data ?? []).filter((row) => row.kind === "plugin");
  const browseFailed = catalog.isError || capabilities.isError;
  const partial = browseFailed || Boolean(catalog.data?.unavailableRegistries.length);
  const state =
    !(browseFailed || (catalog.data && capabilities.data)) ||
    (partial && (catalog.isFetching || capabilities.isFetching))
      ? "loading"
      : partial
        ? "partial"
        : "ready";

  useScreenHeader({
    action: {
      label: importing ? t`Done` : t`Import skills`,
      prominence: "secondary",
      onPress: () => setImporting((open) => !open),
    },
  });

  const packs = skillPacks(entries, query);
  const localSources = new Set(packs.map((entry) => entry.installedSource.toLowerCase()));
  const directoryResults: SkillDirectoryEntry[] = directorySearch.requested
    ? filterSkillDirectoryResults(directory.data?.results ?? [], localSources)
    : [];
  const waitingForDirectory =
    directorySearch.eligible &&
    (!directorySearch.requested || directory.isPending || directory.isFetching);
  const skillSets = installs.filter((install) => pluginSkillCount(install) !== 0);
  const installedSkillSources = new Set(skillSets.map((row) => row.source.toLowerCase()));
  const browsePacks = browseSkillPacks(packs, installedSkillSources, query);
  const openSkills = (params: PluginParams) =>
    router.push({ pathname: "/plugin", params: { ...params, skillsOnly: "1" } });
  function setParams(install: CapabilityInstall): PluginParams {
    return installedPluginParams(install, entries);
  }

  if (importing)
    return (
      <SettingsScreen contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <SkillImport />
      </SettingsScreen>
    );
  return (
    <SettingsScreen contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {plugin ? (
        <View testID="plugin-git-import" style={styles.card}>
          <TextInput
            value={gitUrl}
            onChangeText={setGitUrl}
            accessibilityLabel={t`Plugin GitHub URL`}
            placeholder="https://github.com/owner/plugin"
            placeholderTextColor={native.tertiaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            keyboardType="url"
            maxLength={2048}
            style={styles.input}
          />
          <Text style={styles.secondary}>
            {t`Public GitHub repository or subfolder with a plugin.json (Agent Plugins, Claude, or Cursor) or SKILL.md files.`}
          </Text>
          <NativeActionButton
            fill={false}
            label={t`Plugin format`}
            prominence="secondary"
            onPress={() => void openExternalUrl(BUILD_A_PLUGIN_DOCS_URL)}
          />
          <NativeActionButton
            disabled={!gitUrl.trim()}
            label={t`Preview`}
            onPress={() => openSkills(gitImportParams(gitUrl))}
            prominence="secondary"
          />
        </View>
      ) : null}
      <View testID="your-skills" style={styles.list}>
        <Text style={styles.section}>{t`Your skills`}</Text>
        {skills.data ? null : skills.isFetching ? (
          <LoadingIndicator accessibilityLabel={t`Loading…`} />
        ) : skills.error ? (
          <LoadFailure
            message={t`Could not load your skills`}
            onRetry={() => void skills.refetch()}
          />
        ) : null}
        {skillSets.map((install) => {
          const params = setParams(install);
          const count = pluginSkillCount(install);
          return (
            <Pressable
              key={install.id}
              testID="plugin-skill-set"
              accessibilityRole="button"
              accessibilityLabel={params.name}
              onPress={() => openSkills(params)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <PluginIcon
                logo={params.logo}
                name={params.name}
                site={params.site}
                size={LOGO_SIZE}
              />
              <View style={styles.grow}>
                <Text numberOfLines={1} style={styles.title}>
                  {params.name}
                </Text>
                {install.organization || params.description || count !== null ? (
                  <Text numberOfLines={1} style={styles.secondary}>
                    {install.organization
                      ? t`Organization`
                      : params.description ||
                        t`${plural(count ?? 0, { one: "# skill", other: "# skills" })}`}
                  </Text>
                ) : null}
              </View>
              <Chevron />
            </Pressable>
          );
        })}
        {ownSkills.map((skill) => (
          <Pressable
            key={skill.id}
            testID="own-skill"
            accessibilityRole="button"
            accessibilityLabel={skill.name}
            onPress={() => router.push({ pathname: "/skill", params: { id: skill.id } })}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <View style={styles.skillMark}>
              <SkillSymbol size={17} />
            </View>
            <View style={styles.grow}>
              <Text numberOfLines={1} style={styles.title}>
                {skill.name}
              </Text>
              {skill.organization || skill.description ? (
                <Text numberOfLines={1} style={styles.secondary}>
                  {skill.source === "instance"
                    ? t`Shared`
                    : skill.organization
                      ? t`Organization`
                      : skill.description}
                </Text>
              ) : null}
            </View>
            <Chevron />
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          onPress={() => router.push("/skill")}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Text style={[styles.title, styles.grow]}>{t`New skill`}</Text>
          <Chevron />
        </Pressable>
      </View>
      <NativeActionButton
        label={plugin ? t`Cancel` : t`GitHub plugin`}
        prominence="secondary"
        onPress={() => setPlugin((open) => !open)}
      />
      <Pressable
        testID="open-bot-templates"
        accessibilityRole="button"
        onPress={() => router.push("/bot-templates")}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <BotTemplateIcon size={LOGO_SIZE} />
        <Text style={[styles.title, styles.grow]}>{t`Bot templates`}</Text>
        <Chevron />
      </Pressable>
      <Text style={styles.section}>{t`Browse`}</Text>
      <ListSearchInput
        query={query}
        setQuery={(next) => {
          setQuery(next);
          setDirectoryTerm("");
        }}
        placeholder={t`Search skills`}
        style={styles.search}
      />
      {state === "partial" ? (
        <LoadFailure
          message={t`Some plugins could not be loaded.`}
          onRetry={() => {
            void catalog.refetch();
            void capabilities.refetch();
          }}
        />
      ) : null}
      {state === "loading" ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      <View testID="skill-packs" style={styles.list}>
        {browsePacks.map((entry) => (
          <Pressable
            key={entry.id}
            accessibilityRole="button"
            accessibilityLabel={entry.displayName}
            onPress={() => openSkills(pluginParams(entry))}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <PluginIcon
              logo={entry.logo}
              name={entry.displayName}
              site={pluginSite(entry)}
              size={LOGO_SIZE}
            />
            <View style={styles.grow}>
              <Text numberOfLines={1} style={styles.title}>
                {entry.displayName}
              </Text>
              {entry.description ? (
                <Text numberOfLines={1} style={styles.secondary}>
                  {entry.description}
                </Text>
              ) : null}
            </View>
            {installedSkillSources.has(entry.installedSource.toLowerCase()) ? (
              <Text style={styles.secondary}>{t`Added`}</Text>
            ) : (
              <Chevron />
            )}
          </Pressable>
        ))}
      </View>
      {directorySearch.requested && directory.isError && !waitingForDirectory ? (
        <LoadFailure
          message={t`Could not search skills.sh.`}
          onRetry={() => void directory.refetch()}
        />
      ) : null}
      {state === "ready" &&
      directorySearch.term !== "" &&
      !(directorySearch.requested && directory.isError) &&
      !waitingForDirectory &&
      packs.length === 0 &&
      directoryResults.length === 0 ? (
        <Text style={styles.secondary}>{t`No skills match your search.`}</Text>
      ) : null}
      {directoryResults.length ? (
        <View testID="skill-directory-results" style={styles.list}>
          <Text style={styles.section}>skills.sh</Text>
          <Text style={styles.secondary}>
            {t`Not reviewed by Rakazo. Review the source before adding.`}
          </Text>
          {directoryResults.map((entry) => {
            const existing = skillSets.find(
              (row) => row.source.toLowerCase() === entry.source.toLowerCase(),
            );
            return (
              <Pressable
                key={entry.id}
                accessibilityRole="button"
                accessibilityLabel={entry.name}
                onPress={() =>
                  openSkills(
                    existing
                      ? setParams(existing)
                      : {
                          source: entry.source,
                          installedSource: entry.source,
                          name: entry.name,
                        },
                  )
                }
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                <View style={styles.skillMark}>
                  <SkillSymbol size={17} />
                </View>
                <View style={styles.grow}>
                  <Text numberOfLines={1} style={styles.title}>
                    {entry.name}
                  </Text>
                  <Text numberOfLines={1} style={styles.secondary}>
                    {entry.repository}
                  </Text>
                </View>
                {existing ? <Text style={styles.secondary}>{t`Added`}</Text> : <Chevron />}
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {waitingForDirectory ? <LoadingIndicator accessibilityLabel={t`Searching…`} /> : null}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 14 },
    card: { gap: 10 },
    list: { gap: 8 },
    search: { marginBottom: 0 },
    input: {
      minHeight: 48,
      borderRadius: 12,
      backgroundColor: native.fillPressed,
      color: native.label,
      paddingHorizontal: 14,
      fontSize: 15,
    },
    row: {
      minHeight: 56,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 14,
      backgroundColor: native.fill,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    pressed: { backgroundColor: native.fillPressed },
    section: { color: native.secondaryLabel, fontSize: 13, fontWeight: "500", marginTop: 6 },
    skillMark: {
      width: LOGO_SIZE,
      height: LOGO_SIZE,
      borderRadius: 10,
      backgroundColor: native.fillPressed,
      alignItems: "center",
      justifyContent: "center",
    },
    grow: { flex: 1, gap: 2, minWidth: 0 },
    title: { color: native.label, fontSize: 15, fontWeight: "500" },
    secondary: { color: native.secondaryLabel, fontSize: 13 },
  });
}
