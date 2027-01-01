import { Plural, Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldLabel,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { useSpaceQueries } from "../../../lib/query/query";

export function BotSkillsRow({
  ids,
  bot,
  disabled,
  onSave,
}: {
  ids: string;
  bot: Pick<Bot, "allSkills" | "allowedSkillIds">;
  disabled?: boolean;
  onSave: (patch: { allSkills: boolean; allowedSkillIds: string[] }) => Promise<unknown>;
}) {
  const queries = useSpaceQueries();
  const skills = useQuery(queries.agentSkills.list.queryOptions()).data ?? [];
  const [allSkills, setAllSkills] = useState(bot.allSkills ?? true);
  const [allowedSkillIds, setAllowedSkillIds] = useState<string[]>(bot.allowedSkillIds ?? []);
  useEffect(() => {
    setAllSkills(bot.allSkills ?? true);
    setAllowedSkillIds(bot.allowedSkillIds ?? []);
  }, [bot.allSkills, bot.allowedSkillIds]);

  const chosen = allSkills ? skills.map((skill) => skill.id) : allowedSkillIds;
  const picked = skills.filter((skill) => chosen.includes(skill.id));

  const summary = allSkills ? (
    <Trans>All</Trans>
  ) : picked.length === 0 ? (
    <Trans>None</Trans>
  ) : picked.length === 1 ? (
    <span className="truncate">{picked[0]!.name}</span>
  ) : (
    <Plural value={picked.length} one="# skill" other="# skills" />
  );

  const commit = (next: { allSkills: boolean; allowedSkillIds: string[] }) => {
    setAllSkills(next.allSkills);
    setAllowedSkillIds(next.allowedSkillIds);
    void onSave(next).catch(() => {
      setAllSkills(bot.allSkills ?? true);
      setAllowedSkillIds(bot.allowedSkillIds ?? []);
    });
  };

  const toggle = (skillId: string) =>
    commit({
      allSkills: false,
      allowedSkillIds: chosen.includes(skillId)
        ? chosen.filter((id) => id !== skillId)
        : [...chosen, skillId],
    });

  return (
    <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
      <FieldLabel htmlFor={`${ids}-skills`} className="font-normal text-foreground">
        <Trans>Skills</Trans>
      </FieldLabel>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              id={`${ids}-skills`}
              data-testid="bot-skills-picker"
              variant="outline"
              size="sm"
              disabled={disabled}
              className="w-fit max-w-2/3 justify-between gap-2 font-normal text-foreground"
            />
          }
        >
          <span className="min-w-0 truncate">{summary}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-72 w-60 overflow-y-auto">
          <DropdownMenuCheckboxItem
            disabled={disabled}
            checked={allSkills}
            onCheckedChange={(checked) =>
              commit({ allSkills: checked, allowedSkillIds: [...allowedSkillIds] })
            }
          >
            <Trans>All skills</Trans>
          </DropdownMenuCheckboxItem>
          {skills.length > 0 ? <DropdownMenuSeparator /> : null}
          {skills.map((skill) => (
            <DropdownMenuCheckboxItem
              key={skill.id}
              disabled={disabled}
              checked={chosen.includes(skill.id)}
              onCheckedChange={() => toggle(skill.id)}
            >
              <span className="truncate">{skill.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </Field>
  );
}
