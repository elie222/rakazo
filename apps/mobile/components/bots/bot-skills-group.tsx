import { useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry, Bot } from "@rakazo/contracts";
import type { BotSkillScope } from "@rakazo/core";
import { filterSkillsForBot } from "@rakazo/core";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { botReadsIn } from "../../lib/bots/bot-setting";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeSegmentedControl } from "../native/native-segmented-control";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

const NO_SKILLS: AgentSkillCatalogEntry[] = [];

export function useScopedAgentSkills(bot?: BotSkillScope | null): AgentSkillCatalogEntry[] {
  const skills =
    useScreenQuery(rpcQuery("agentSkills/list"), { onFocus: false, onForeground: false }).data ??
    NO_SKILLS;
  return filterSkillsForBot(skills, bot);
}

export function BotSkillsGroup({
  bot,
  disabled,
  onFailed,
}: {
  bot: Pick<Bot, "id" | "allSkills" | "allowedSkillIds">;
  disabled: boolean;
  onFailed?: (error: Error) => void;
}) {
  const { t } = useLingui();
  const botId = bot.id;
  const allSkills = bot.allSkills ?? true;
  const allowedSkillIds = bot.allowedSkillIds ?? [];
  const skills =
    useScreenQuery(rpcQuery("agentSkills/list"), { onFocus: false, onForeground: false }).data ??
    NO_SKILLS;
  const [optimistic, setOptimistic] = useState<{
    allSkills: boolean;
    allowedSkillIds: string[];
  } | null>(null);
  const currentAll = optimistic ? optimistic.allSkills : allSkills;
  const currentAllowed = optimistic ? optimistic.allowedSkillIds : allowedSkillIds;

  const save = useSave({
    save: async (next: { allSkills: boolean; allowedSkillIds: string[] }, send) => {
      const reads = botReadsIn(botId);
      const updated = await send("bots/update", {
        botId,
        allSkills: next.allSkills,
        allowedSkillIds: next.allowedSkillIds,
      });
      reads.patch({
        allSkills: updated.allSkills ?? next.allSkills,
        allowedSkillIds: updated.allowedSkillIds ?? next.allowedSkillIds,
      });
      await reads.refresh();
    },
    onFailed: (error) => {
      setOptimistic(null);
      onFailed?.(error);
    },
    onSaved: () => {
      setOptimistic(null);
    },
  });

  const commit = (next: { allSkills: boolean; allowedSkillIds: string[] }) => {
    setOptimistic(next);
    save.run(next);
  };

  const toggleSkill = (skillId: string) => {
    const next = currentAllowed.includes(skillId)
      ? currentAllowed.filter((id) => id !== skillId)
      : [...currentAllowed, skillId];
    commit({ allSkills: false, allowedSkillIds: next });
  };

  const busy = disabled || save.pending;

  return (
    <SettingsGroup label={t`Skills`}>
      <View key="scope" style={styles.segment}>
        <NativeSegmentedControl
          accessibilityLabel={t`Skills`}
          disabled={busy}
          value={currentAll ? "all" : "chosen"}
          onChange={(value) =>
            commit({ allSkills: value === "all", allowedSkillIds: [...currentAllowed] })
          }
          options={[
            { value: "all", label: t`All skills` },
            { value: "chosen", label: t`Chosen skills` },
          ]}
        />
      </View>
      {currentAll
        ? null
        : skills.map((skill) => (
            <SettingsRow
              key={skill.id}
              title={skill.name}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: currentAllowed.includes(skill.id) }}
              disabled={busy}
              onPress={() => toggleSkill(skill.id)}
              trailing={
                currentAllowed.includes(skill.id) ? (
                  <NativeSymbol ios="checkmark" android="checkmark" size={16} />
                ) : null
              }
            />
          ))}
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  segment: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
});
