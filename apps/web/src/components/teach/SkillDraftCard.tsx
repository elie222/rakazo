import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { SkillPlaybook } from "@rakazo/contracts";
import { formatSkillRunPrompt } from "@rakazo/core";
import { Button, Field, FieldGroup, FieldLabel, Input, Textarea } from "@rakazo/ui-web";
import { useEffect, useId, useRef, useState } from "react";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { BuiCard } from "../ai/primitives";

type SkillDraftBlock = {
  kind: "skill_draft";
  skillId: string;
  name: string;
  goal: string;
  playbook: SkillPlaybook;
  status: "draft" | "saved";
};

/** The summary lists this many steps and counts the rest. */
const VISIBLE_STEPS = 5;

function fieldsOf(block: SkillDraftBlock): string {
  return JSON.stringify({ name: block.name, playbook: block.playbook });
}

function savedSnapshot(block: SkillDraftBlock): string | null {
  return block.status === "saved" ? fieldsOf(block) : null;
}

export function SkillDraftCard({
  block,
  onRefresh,
  onAddRoutine,
}: {
  block: SkillDraftBlock;
  onRefresh: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [name, setName] = useState(block.name);
  const [playbook, setPlaybook] = useState(block.playbook);
  // What the server last saved; "Saved" shows only while the fields still match it.
  const [savedFields, setSavedFields] = useState(savedSnapshot(block));
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = savedFields === JSON.stringify({ name, playbook });

  // The fields last loaded from the server, and whether this card has written since. A later
  // update to the same skill never replaces fields this card wrote or the user edited, so a
  // late or out-of-order saved status cannot bring back older values.
  const synced = useRef({ skillId: block.skillId, fields: fieldsOf(block), wrote: false });

  useEffect(() => {
    const sameSkill = synced.current.skillId === block.skillId;
    if (sameSkill && synced.current.wrote) {
      if (block.status === "saved") setSavedFields((current) => current ?? fieldsOf(block));
      return;
    }
    setSavedFields(savedSnapshot(block));
    if (sameSkill && synced.current.fields !== JSON.stringify({ name, playbook })) return;
    // A different skill opens as its summary, not in the previous skill's editor.
    if (!sameSkill) setEditing(false);
    synced.current = { skillId: block.skillId, fields: fieldsOf(block), wrote: false };
    setName(block.name);
    setPlaybook(block.playbook);
  }, [block.skillId, block.status]);

  async function persist(then: (sent: string) => Promise<unknown>, failure?: string) {
    const sent = JSON.stringify({ name, playbook });
    setBusy(true);
    setError(null);
    try {
      await rpc.skills.updateDraft({ skillId: block.skillId, name, playbook });
      synced.current.wrote = true;
      // A saved skill stays saved with the fields just written.
      if (savedFields !== null) setSavedFields(sent);
      await then(sent);
    } catch (err) {
      setError(errorText(err, failure));
      setBusy(false);
      return;
    }
    // The write already succeeded, so a failed thread refresh is not reported as its failure.
    await onRefresh().catch(() => undefined);
    setBusy(false);
  }

  const saveDraft = () =>
    persist(async (sent) => {
      await rpc.skills.save({ skillId: block.skillId, name });
      setSavedFields(sent);
    }, t`Could not save skill`);

  const testDraft = () => persist(() => rpc.skills.testRun({ skillId: block.skillId }));

  // A blank name keeps the saved one, as the server does.
  const skillName = name.trim() || block.name || block.goal.slice(0, 80);
  const steps = playbook.steps.filter((step) => step.trim() !== "");
  const moreSteps = steps.length - VISIBLE_STEPS;
  const when = playbook.whenToUse.trim();

  const textFields: { key: keyof SkillPlaybook; label: React.ReactNode }[] = [
    { key: "whenToUse", label: <Trans>When to use it</Trans> },
    { key: "inputs", label: <Trans>What it needs</Trans> },
    { key: "steps", label: <Trans>Steps</Trans> },
    { key: "howToCheck", label: <Trans>How to know it worked</Trans> },
    { key: "whatToReturn", label: <Trans>What you get back</Trans> },
    { key: "approvalBoundaries", label: <Trans>Check with me before</Trans> },
    { key: "failureHandling", label: <Trans>If something goes wrong</Trans> },
  ];

  return (
    <BuiCard data-testid="skill-draft-card" className="w-[520px] max-w-full px-5 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-body-lg font-medium text-foreground wrap-anywhere">{skillName}</div>
          <div className="mt-0.5 text-body text-muted-foreground">{block.goal}</div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => setEditing(!editing)}>
          {editing ? <Trans>Done</Trans> : <Trans>Edit</Trans>}
        </Button>
      </div>
      {editing ? (
        <FieldGroup className="mt-4 gap-4">
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id={`${id}-name`}
              disabled={busy}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          {textFields.map(({ key, label }) => {
            const value = playbook[key];
            const list = Array.isArray(value);
            return (
              <Field key={key}>
                <FieldLabel htmlFor={`${id}-${key}`}>{label}</FieldLabel>
                <Textarea
                  id={`${id}-${key}`}
                  disabled={busy}
                  value={list ? value.join("\n") : value}
                  onChange={(event) =>
                    setPlaybook({
                      ...playbook,
                      [key]: list ? event.target.value.split("\n") : event.target.value,
                    })
                  }
                  rows={key === "steps" ? 5 : 2}
                />
              </Field>
            );
          })}
        </FieldGroup>
      ) : (
        <>
          {steps.length > 0 ? (
            <ol className="mt-3 list-decimal space-y-1 ps-5 text-body text-foreground marker:text-muted-foreground">
              {steps.slice(0, VISIBLE_STEPS).map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          ) : null}
          {moreSteps > 0 ? (
            <div className="mt-1 ps-5 text-body-sm text-muted-foreground">
              <Plural value={moreSteps} one="and # more" other="and # more" />
            </div>
          ) : null}
          {when ? (
            <p className="mt-3 text-body-sm text-muted-foreground">
              <Trans>Use it when: {when}</Trans>
            </p>
          ) : null}
        </>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void saveDraft()}>
          {saved ? <Trans>Saved</Trans> : busy ? <Trans>Saving…</Trans> : <Trans>Save skill</Trans>}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => void testDraft()}>
          <Trans>Try it</Trans>
        </Button>
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => onAddRoutine(skillName, formatSkillRunPrompt(skillName, playbook))}
        >
          <Trans>Add to routine</Trans>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-label text-destructive">
          {error}
        </p>
      ) : null}
    </BuiCard>
  );
}
