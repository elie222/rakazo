import { Trans, useLingui } from "@lingui/react/macro";
import type { AuditEventFilter } from "@rakazo/contracts";
import { AUDIT_OUTCOMES } from "@rakazo/contracts";
import type { AuditFilterDraft } from "@rakazo/core";
import { auditFilter } from "@rakazo/core";
import { Button, Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { useState } from "react";

export function AuditFilters({ onApply }: { onApply: (filter: AuditEventFilter) => void }) {
  const { t } = useLingui();
  const [draft, setDraft] = useState<AuditFilterDraft>({});
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(false);
  return (
    <>
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        {active ? t`Edit filters` : t`Filters`}
      </Button>
      {open ? (
        <form
          className="space-y-2 text-body-sm"
          onSubmit={(event) => {
            event.preventDefault();
            const filter = auditFilter(draft);
            setActive(Object.keys(filter).length > 0);
            onApply(filter);
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <Field className="w-fit">
              <FieldLabel htmlFor="audit-Actor">
                <Trans>Actor</Trans>
              </FieldLabel>
              <Input
                id="audit-Actor"
                maxLength={200}
                value={draft.actorLabel ?? ""}
                onChange={(e) => setDraft({ ...draft, actorLabel: e.target.value })}
              />
            </Field>
            <Field className="w-fit">
              <FieldLabel htmlFor="audit-Action">
                <Trans>Action</Trans>
              </FieldLabel>
              <Input
                id="audit-Action"
                maxLength={128}
                value={draft.action ?? ""}
                onChange={(e) => setDraft({ ...draft, action: e.target.value })}
              />
            </Field>
            <Field className="w-fit">
              <FieldLabel>
                <Trans>Outcome</Trans>
              </FieldLabel>
              <OptionSelect
                aria-label={t`Outcome`}
                value={draft.outcome ?? "all"}
                options={[
                  { value: "all", label: t`All` },
                  { value: "success", label: t`Success` },
                  { value: "failure", label: t`Failure` },
                  { value: "denied", label: t`Denied` },
                ]}
                onValueChange={(value) =>
                  setDraft({ ...draft, outcome: AUDIT_OUTCOMES.find((item) => item === value) })
                }
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field className="w-fit">
              <FieldLabel htmlFor="audit-From">
                <Trans>From</Trans>
              </FieldLabel>
              <Input
                id="audit-From"
                type="date"
                max={draft.through || "9999-12-30"}
                value={draft.from ?? ""}
                onChange={(e) => setDraft({ ...draft, from: e.target.value })}
              />
            </Field>
            <Field className="w-fit">
              <FieldLabel htmlFor="audit-Through">
                <Trans>Through</Trans>
              </FieldLabel>
              <Input
                id="audit-Through"
                type="date"
                min={draft.from}
                max="9999-12-30"
                value={draft.through ?? ""}
                onChange={(e) => setDraft({ ...draft, through: e.target.value })}
              />
            </Field>
            <Button type="submit">
              <Trans>Apply</Trans>
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setDraft({});
                setActive(false);
                onApply({});
              }}
            >
              <Trans>Clear</Trans>
            </Button>
          </div>
        </form>
      ) : null}
    </>
  );
}
