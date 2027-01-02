import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type {
  ActionApprovalRule,
  ActionAutoReviewSettings,
  ApprovalMode,
  SettingsScope,
} from "@rakazo/contracts";
import type { ApprovalRuleChoice } from "@rakazo/core";
import {
  APPROVAL_RULE_EFFECTS,
  approvalRuleApplies,
  approvalRuleChoiceGroups,
  approvalRuleEffectChoices,
  approvalRulePath,
  awayModeChoices,
  effectiveAwayMode,
  nextAwayModeForModeChange,
  withSavedApprovalRule,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { approvalRulePickerChoices, approvalRuleTitle } from "@rakazo/i18n/approval-action";
import {
  Button,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SectionHeading,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { SpendingLimitSettings } from "../billing/SpendingLimitSettings";
import { Notice } from "../Notice";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

type Change =
  | { kind: "mode"; mode: ApprovalMode; awayMode?: ApprovalMode }
  | { kind: "awayMode"; awayMode: ApprovalMode }
  | { kind: "rule"; rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue"> }
  | { kind: "remove"; rule: ActionApprovalRule };

/**
 * Approvals for the account, or for the bound Space when it customizes them. With a bot, only the
 * rules the person sets for that bot.
 */
export function ApprovalRulesSettings({ scope, botId }: { scope?: SettingsScope; botId?: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const input = { scope };
  const ruleInput = { scope, botId };
  const rulesQuery = useQuery(queries.approvalRules.list.queryOptions({ input: ruleInput }));
  const autoReviewQuery = useQuery(queries.autoReview.get.queryOptions({ input }));
  const rules = rulesQuery.data ?? [];
  const autoReview = autoReviewQuery.data ?? null;
  const loading = rulesQuery.isPending || autoReviewQuery.isPending;
  const loadFailed = rulesQuery.error ?? autoReviewQuery.error;
  const failures: Record<Change["kind"], string> = {
    mode: t`Could not save Auto Review`,
    awayMode: t`Could not save Auto Review`,
    rule: t`Could not save rule`,
    remove: t`Could not remove rule`,
  };
  const change = useSave({
    onFailed: (error, next: Change) => toast.error(errorText(error, failures[next.kind])),
    save: async (next: Change, rpc) => {
      if (next.kind === "mode") {
        return setAutoReview(
          await rpc.autoReview.set({ scope, mode: next.mode, awayMode: next.awayMode }),
        );
      }
      if (next.kind === "awayMode") {
        return setAutoReview(await rpc.autoReview.set({ scope, awayMode: next.awayMode }));
      }
      if (next.kind === "rule") return putRule(next.rule, rpc);
      await rpc.approvalRules.remove({ ...ruleInput, id: next.rule.id });
      await setRules((current) => current.filter((other) => other.id !== next.rule.id));
    },
  });
  const saving = change.pending;
  const modeLabels: Record<ApprovalMode, string> = {
    never: t`Never ask`,
    auto: t`Auto`,
    ask: t`Ask`,
  };
  const modes: Array<{ mode: ApprovalMode; label: string }> = [
    { mode: "never", label: modeLabels.never },
    // Auto needs an approval model; it stays listed while chosen so the choice is visible.
    ...(autoReview?.checkerAvailable || autoReview?.mode === "auto"
      ? [{ mode: "auto" as const, label: modeLabels.auto }]
      : []),
    { mode: "ask", label: modeLabels.ask },
  ];
  const resolvedAwayMode = autoReview
    ? effectiveAwayMode(autoReview.mode, autoReview.awayMode)
    : null;
  const awayChoices = autoReview
    ? awayModeChoices(autoReview.mode, autoReview.checkerAvailable, resolvedAwayMode).map(
        (mode) => ({ mode, label: modeLabels[mode] }),
      )
    : [];

  function setRules(update: (current: ActionApprovalRule[]) => ActionApprovalRule[]) {
    return writeSaved(
      queryClient,
      queries.approvalRules.list.queryKey({ input: ruleInput }),
      (current) => update(current ?? []),
    );
  }

  function setAutoReview(next: ActionAutoReviewSettings) {
    return writeSaved(queryClient, queries.autoReview.get.queryKey({ input }), () => next);
  }

  async function putRule(
    rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue">,
    rpc: RpcClient,
  ) {
    if (rule.matchKind === "category") return;
    const saved = await rpc.approvalRules.set({
      ...ruleInput,
      effect: rule.effect,
      matchKind: rule.matchKind,
      matchValue: rule.matchValue,
    });
    await setRules((current) => withSavedApprovalRule(current, saved));
  }

  const modeDetail =
    autoReview?.mode === "auto" && !autoReview.checkerAvailable
      ? t`Add a model in Settings to use this.`
      : autoReview?.mode === "auto"
        ? t`A model approves routine actions and asks you about the rest.`
        : autoReview?.mode === "never" && resolvedAwayMode !== "never"
          ? t`In your chats, asks only before purchases and the first use of your computer.`
          : autoReview?.mode === "never"
            ? t`Asks only before purchases and the first use of your computer. Only Block rules apply.`
            : autoReview?.mode === "ask"
              ? t`Asks before sending, spending or changing anything in your apps.`
              : null;
  const groupTitles: Record<ActionApprovalRule["effect"], string> = {
    always_allow: t`Always allow`,
    require_approval: t`Always ask`,
    deny: t`Blocked`,
  };
  const groups = APPROVAL_RULE_EFFECTS.map((effect) => ({ effect, title: groupTitles[effect] }));

  return (
    <div data-testid="approval-settings" className="space-y-8">
      {botId ? null : (
        <SettingsGroup>
          <SettingsRow
            label={<Trans>Mode</Trans>}
            control={
              <ToggleGroup
                aria-label={t`Mode`}
                data-testid="approval-mode"
                value={autoReview ? [autoReview.mode] : []}
                onValueChange={([next]) => {
                  if (next && autoReview && next !== autoReview.mode) {
                    const nextMode = next as ApprovalMode;
                    change.run({
                      kind: "mode",
                      mode: nextMode,
                      awayMode: nextAwayModeForModeChange(
                        autoReview.mode,
                        autoReview.awayMode,
                        nextMode,
                        autoReview.checkerAvailable,
                      ),
                    });
                  }
                }}
                disabled={loading || saving || !autoReview}
                spacing={1}
                variant="segmented"
                size="sm"
              >
                {modes.map(({ mode, label }) => (
                  <ToggleGroupItem key={mode} value={mode}>
                    {label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            }
          >
            {modeDetail ? (
              <p className="mt-1 text-body-sm text-muted-foreground">{modeDetail}</p>
            ) : null}
          </SettingsRow>
          {awayChoices.length > 0 ? (
            <SettingsRow
              label={<Trans>When you’re away</Trans>}
              control={
                <ToggleGroup
                  aria-label={t`When you’re away`}
                  data-testid="approval-away-mode"
                  value={resolvedAwayMode ? [resolvedAwayMode] : []}
                  onValueChange={([next]) => {
                    if (next && next !== resolvedAwayMode) {
                      change.run({ kind: "awayMode", awayMode: next as ApprovalMode });
                    }
                  }}
                  disabled={loading || saving || !autoReview}
                  spacing={1}
                  variant="segmented"
                  size="sm"
                >
                  {awayChoices.map(({ mode, label }) => (
                    <ToggleGroupItem key={mode} value={mode}>
                      {label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              }
            >
              <p className="mt-1 text-body-sm text-muted-foreground">
                <Trans>Routines, webhooks, and messages from others.</Trans>
              </p>
            </SettingsRow>
          ) : null}
        </SettingsGroup>
      )}
      {/* Spending is the person's own across every Space, so it is set with the account's approvals. */}
      {scope === "account" ? <SpendingLimitSettings /> : null}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <SectionHeading variant={botId ? "label" : "heading"}>
            {botId ? <Trans>Approval rules</Trans> : <Trans>Rules</Trans>}
          </SectionHeading>
          <AddRulePicker
            choices={approvalRulePickerChoices(rules, Boolean(botId))}
            disabled={loading || Boolean(loadFailed) || saving}
            // An app or tool that already has a rule is not offered, so a pick always adds one.
            onPick={({ matchKind, matchValue }) =>
              change.run({
                kind: "rule",
                rule: { effect: "require_approval", matchKind, matchValue },
              })
            }
          />
        </div>
        {botId && !approvalRuleApplies(autoReview?.mode, "always_allow", resolvedAwayMode) ? (
          <p className="text-body-sm text-muted-foreground">
            <Trans>Only Block rules apply in Never ask.</Trans>
          </p>
        ) : null}
        <div className="space-y-6">
          {groups.map(({ effect, title }) => {
            const matching = rules.filter((rule) => rule.effect === effect);
            if (matching.length === 0) return null;
            // Never ask runs everything a block does not stop, unless away runs use Auto or Ask.
            const unused = !approvalRuleApplies(autoReview?.mode, effect, resolvedAwayMode);
            return (
              <div
                key={effect}
                data-unused={unused || undefined}
                className={unused ? "opacity-50" : undefined}
              >
                <SettingsGroup
                  // Each row shows its effect, and the bot's panel has no room for more headings.
                  title={botId ? undefined : title}
                  data-testid={`approval-rules-${effect}`}
                >
                  {matching.map((rule) => {
                    const path = approvalRulePath(rule);
                    return (
                      <SettingsRow
                        key={rule.id}
                        label={approvalRuleTitle(rule)}
                        control={
                          <RuleControls
                            rule={rule}
                            disabled={saving}
                            onEffect={(effect) =>
                              change.run({ kind: "rule", rule: { ...rule, effect } })
                            }
                            onRemove={() => change.run({ kind: "remove", rule })}
                          />
                        }
                      >
                        {path ? (
                          <p className="break-all text-body-sm text-muted-foreground">{path}</p>
                        ) : null}
                      </SettingsRow>
                    );
                  })}
                </SettingsGroup>
              </div>
            );
          })}
        </div>
      </section>
      {loadFailed ? (
        <Notice tone="error">{errorText(loadFailed, t`Could not load approval rules`)}</Notice>
      ) : null}
    </div>
  );
}

/** A searchable list of tools and shell commands a rule can name. */
function AddRulePicker({
  choices,
  disabled,
  onPick,
}: {
  choices: ApprovalRuleChoice[];
  disabled: boolean;
  onPick: (choice: ApprovalRuleChoice) => void;
}) {
  const { t } = useLingui();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const { query, setQuery, visible } = useListSearch(choices, {
    text: (choice) => [choice.label, choice.matchValue],
  });
  const groups = approvalRuleChoiceGroups(visible);
  const headings: Record<ApprovalRuleChoice["matchKind"], string | undefined> = {
    site: undefined,
    command: t`Shell commands`,
    tool: t`Tools`,
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={<Button variant="secondary" disabled={disabled} />}
        data-testid="approval-rule-add"
      >
        <Plus aria-hidden data-icon="inline-start" />
        <Trans>Add rule</Trans>
      </PopoverTrigger>
      <PopoverContent initialFocus={searchRef} className="w-72 gap-0 p-0" align="end">
        <Command label={t`Search tools or commands`} shouldFilter={false}>
          <ListSearchInput
            command
            inputRef={searchRef}
            query={query}
            setQuery={setQuery}
            label={t`Search tools or commands`}
            placeholder={t`Search tools or commands`}
          />
          <CommandList label={t`Tools and commands`}>
            {groups.length === 0 ? (
              <p className="py-6 text-center text-body-sm text-muted-foreground">
                <Trans>No matches</Trans>
              </p>
            ) : null}
            {groups.map((group) => (
              <CommandGroup key={group.kind} heading={headings[group.kind]}>
                {group.choices.map((choice) => {
                  const key = `${choice.matchKind}:${choice.matchValue}`;
                  return (
                    <CommandItem
                      key={key}
                      value={key}
                      onSelect={() => {
                        setOpen(false);
                        setQuery("");
                        onPick(choice);
                      }}
                    >
                      {choice.label}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** The effects a rule can take, side by side, then remove. */
function RuleControls({
  rule,
  disabled,
  onEffect,
  onRemove,
}: {
  rule: ActionApprovalRule;
  disabled: boolean;
  onEffect: (effect: ActionApprovalRule["effect"]) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const label = approvalRuleTitle(rule);
  const effects = approvalRuleEffectChoices(rule);
  const options: Record<ActionApprovalRule["effect"], string> = {
    always_allow: t`Allow`,
    require_approval: t`Ask`,
    deny: t`Block`,
  };
  return (
    <>
      {effects.length === 0 ? null : (
        <ToggleGroup
          aria-label={label}
          value={[rule.effect]}
          onValueChange={([next]) => {
            const effect = effects.find((option) => option === next);
            if (effect && effect !== rule.effect) onEffect(effect);
          }}
          disabled={disabled}
          spacing={1}
          variant="segmented"
          size="sm"
        >
          {effects.map((effect) => (
            <ToggleGroupItem key={effect} value={effect}>
              {options[effect]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      <Button
        variant="destructive-ghost"
        size="icon"
        aria-label={t`Remove ${label}`}
        disabled={disabled}
        onClick={onRemove}
      >
        <Trash2 />
      </Button>
    </>
  );
}
