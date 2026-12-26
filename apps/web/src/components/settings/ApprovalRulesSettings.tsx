import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type {
  ActionApprovalRule,
  ActionAutoReviewSettings,
  ApprovalMode,
  ApprovalRuleScope,
} from "@rakazo/contracts";
import { ANY_SITE_RULE_VALUE } from "@rakazo/contracts";
import type { ApprovalRuleChoice } from "@rakazo/core";
import {
  APPROVAL_RULE_EFFECTS,
  approvalRuleApplies,
  approvalRuleChoiceGroups,
  approvalRuleEffectChoices,
  approvalRulePath,
  awayModeChoices,
  effectiveAwayMode,
  initialRuleEffect,
  nextAwayModeForModeChange,
  withSavedApprovalRule,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { approvalRulePickerChoices, approvalRuleTitle } from "@rakazo/i18n/approval-settings";
import {
  Button,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  cn,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SectionHeading,
  Skeleton,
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
import { PanelSection, SettingsCard } from "../../pages/shell/bots/bot-settings-sections";
import { SpendingLimitSettings } from "../billing/SpendingLimitSettings";
import { Notice } from "../Notice";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

type Change =
  | { kind: "mode"; mode: ApprovalMode; awayMode?: ApprovalMode }
  | { kind: "awayMode"; awayMode: ApprovalMode }
  | { kind: "rule"; rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue"> }
  | { kind: "remove"; rule: ActionApprovalRule };

/** Approvals for the account, for the bound Space when it customizes them, or rules for one bot. */
export function ApprovalRulesSettings({
  scope,
  open = true,
}: {
  scope: ApprovalRuleScope;
  open?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const forBot = typeof scope === "object";
  const input = { scope };
  // A bot has no mode of its own; the one that applies in the Space decides which rules count.
  const modeInput = forBot ? {} : { scope };
  const section = useRef<HTMLDivElement>(null);
  const rulesQuery = useQuery(queries.approvalRules.list.queryOptions({ input, enabled: open }));
  const autoReviewQuery = useQuery(
    queries.autoReview.get.queryOptions({ input: modeInput, enabled: open }),
  );
  const rules = rulesQuery.data ?? [];
  const autoReview = autoReviewQuery.data ?? null;
  const loading = rulesQuery.isPending || autoReviewQuery.isPending;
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
          await rpc.autoReview.set({ ...modeInput, mode: next.mode, awayMode: next.awayMode }),
        );
      }
      if (next.kind === "awayMode") {
        return setAutoReview(await rpc.autoReview.set({ ...modeInput, awayMode: next.awayMode }));
      }
      if (next.kind === "rule") return putRule(next.rule, rpc);
      await rpc.approvalRules.remove({ scope, id: next.rule.id });
      const buttons = section.current?.querySelectorAll<HTMLButtonElement>("[data-rule-action]");
      if (buttons) {
        const index = [...buttons].findIndex(
          (button) =>
            button === document.activeElement && button.dataset.ruleAction === next.rule.id,
        );
        if (index >= 0) (buttons[index + 1] ?? buttons[index - 1])?.focus();
      }
      await setRules((current) => current.filter((other) => other.id !== next.rule.id));
    },
  });
  if (!open) return null;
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
  const applies = (effect: ActionApprovalRule["effect"]) =>
    approvalRuleApplies(autoReview?.mode, effect, resolvedAwayMode);
  const awayChoices = autoReview
    ? awayModeChoices(autoReview.mode, autoReview.checkerAvailable, resolvedAwayMode).map(
        (mode) => ({ mode, label: modeLabels[mode] }),
      )
    : [];

  function setRules(update: (current: ActionApprovalRule[]) => ActionApprovalRule[]) {
    return writeSaved(queryClient, queries.approvalRules.list.queryKey({ input }), (current) =>
      update(current ?? []),
    );
  }

  function setAutoReview(next: ActionAutoReviewSettings) {
    return writeSaved(
      queryClient,
      queries.autoReview.get.queryKey({ input: modeInput }),
      () => next,
    );
  }

  async function putRule(
    rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue">,
    rpc: RpcClient,
  ) {
    if (rule.matchKind === "category") return;
    const saved = await rpc.approvalRules.set({
      scope,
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
  const addRule = (
    <AddRulePicker
      choices={approvalRulePickerChoices(rules, forBot)}
      disabled={!rulesQuery.isSuccess || saving}
      small={forBot}
      // An app or tool that already has a rule is not offered, so a pick always adds one.
      onPick={(choice) =>
        change.run({ kind: "rule", rule: { ...choice, effect: initialRuleEffect(choice) } })
      }
    />
  );
  const controls = (rule: ActionApprovalRule) => (
    <RuleControls
      rule={rule}
      saving={saving}
      onEffect={(effect) => change.run({ kind: "rule", rule: { ...rule, effect } })}
      onRemove={() => change.run({ kind: "remove", rule })}
    />
  );
  const loadError = rulesQuery.error ?? autoReviewQuery.error;
  const loadFailure = loadError ? (
    <Notice tone="error">
      {errorText(
        loadError,
        rulesQuery.error ? t`Could not load approval rules` : t`Could not load the approval mode`,
      )}
      <Button
        variant="secondary"
        size="xs"
        className="ms-2"
        onClick={() => {
          void rulesQuery.refetch();
          void autoReviewQuery.refetch();
        }}
      >
        <Trans>Retry</Trans>
      </Button>
    </Notice>
  ) : null;

  if (forBot) {
    return (
      <div ref={section} data-testid="approval-settings">
        <PanelSection label={<Trans>Approval rules</Trans>} action={addRule}>
          <div className="space-y-2">
            {!applies("require_approval") ? (
              <p className="text-body-sm text-muted-foreground">
                <Trans>Only Block rules apply in Never ask.</Trans>
              </p>
            ) : null}
            {rulesQuery.isPending ? (
              <SettingsCard>
                <Skeleton className="my-1.5 h-9 w-full" />
              </SettingsCard>
            ) : rules.length > 0 ? (
              <SettingsCard>
                {inBotOrder(rules).map((rule) => {
                  const path = approvalRulePath(rule);
                  const unused = !applies(rule.effect);
                  return (
                    <div
                      // A switched rule is saved as a new one; its row stays.
                      key={ruleKey(rule)}
                      data-unused={unused || undefined}
                      className={cn(
                        "flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-body text-foreground",
                        unused && "opacity-50",
                      )}
                    >
                      <div className="min-w-0 flex-1 basis-20 break-words">
                        {approvalRuleTitle(rule)}
                        {path ? (
                          <p className="break-all text-body-sm text-muted-foreground">{path}</p>
                        ) : null}
                      </div>
                      <div className="ms-auto -me-2 flex shrink-0 items-center gap-1">
                        {controls(rule)}
                      </div>
                    </div>
                  );
                })}
              </SettingsCard>
            ) : null}
            {loadFailure}
          </div>
        </PanelSection>
      </div>
    );
  }

  return (
    <div ref={section} data-testid="approval-settings" className="space-y-8">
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
      {/* Spending is the person's own across every Space, so it is set with the account's approvals. */}
      {scope === "account" ? <SpendingLimitSettings /> : null}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <SectionHeading variant="heading">
            <Trans>Rules</Trans>
          </SectionHeading>
          {addRule}
        </div>
        <div className="space-y-6">
          {groups.map(({ effect, title }) => {
            const matching = rules.filter((rule) => rule.effect === effect);
            if (matching.length === 0) return null;
            // Never ask runs everything a block does not stop, unless away runs use Auto or Ask.
            const unused = !applies(effect);
            return (
              <div
                key={effect}
                data-unused={unused || undefined}
                className={unused ? "opacity-50" : undefined}
              >
                <SettingsGroup title={title} data-testid={`approval-rules-${effect}`}>
                  {matching.map((rule) => {
                    const path = approvalRulePath(rule);
                    return (
                      <SettingsRow
                        key={rule.id}
                        label={approvalRuleTitle(rule)}
                        control={controls(rule)}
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
      {loadFailure}
    </div>
  );
}

const ruleKey = (rule: ActionApprovalRule) => `${rule.matchKind}:${rule.matchValue}`;

/** Every site, then by name. What a rule does never moves its row. */
function inBotOrder(rules: ActionApprovalRule[]) {
  const everySite = (rule: ActionApprovalRule) => rule.matchValue === ANY_SITE_RULE_VALUE;
  return rules.toSorted(
    (a, b) =>
      Number(everySite(b)) - Number(everySite(a)) ||
      approvalRuleTitle(a).localeCompare(approvalRuleTitle(b)) ||
      ruleKey(a).localeCompare(ruleKey(b)),
  );
}

/** A searchable list of tools and shell commands a rule can name. */
function AddRulePicker({
  choices,
  disabled,
  small,
  onPick,
}: {
  choices: ApprovalRuleChoice[];
  disabled: boolean;
  /** Beside a panel section's small label. */
  small: boolean;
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
        render={
          <Button
            variant="secondary"
            size={small ? "xs" : "default"}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            disabled={disabled}
            focusableWhenDisabled
          />
        }
        data-testid="approval-rule-add"
        data-rule-action=""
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
  saving,
  onEffect,
  onRemove,
}: {
  rule: ActionApprovalRule;
  saving: boolean;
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
            if (saving) return;
            const effect = effects.find((option) => option === next);
            if (effect && effect !== rule.effect) onEffect(effect);
          }}
          spacing={1}
          variant="segmented"
          size="sm"
        >
          {effects.map((effect) => (
            <ToggleGroupItem
              key={effect}
              value={effect}
              aria-disabled={saving}
              onPointerDown={saving ? (event) => event.preventDefault() : undefined}
              className="aria-disabled:opacity-50"
            >
              {options[effect]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      <Button
        variant="destructive-ghost"
        size="icon"
        aria-label={t`Remove ${label}`}
        disabled={saving}
        focusableWhenDisabled
        className="aria-disabled:opacity-50"
        data-rule-action={rule.id}
        onClick={onRemove}
      >
        <Trash2 />
      </Button>
    </>
  );
}
