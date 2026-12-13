import { Trans, useLingui } from "@lingui/react/macro";
import type { Ticket, TicketField, TicketFieldType } from "@rakazo/contracts";
import {
  TICKET_FIELD_NAME_MAX_LENGTH,
  TICKET_FIELD_TYPES,
  TICKET_FIELDS_MAX,
} from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";
import { TicketFieldInput } from "./TicketFieldInput";
import { parseRawTicketFieldValue } from "./ticket-field-values";

const DEFAULT_REQUIRED = "ticket_field.default_required";

function useFieldTypeLabels(): Record<TicketFieldType, string> {
  const { t } = useLingui();
  return { text: t`Text`, number: t`Number`, date: t`Date` };
}

function parseChoices(text: string) {
  return [...new Set(text.split("\n").flatMap((line) => (line.trim() ? [line.trim()] : [])))];
}

export function BoardFieldsDialog({
  fields,
  tickets,
  onClose,
}: {
  fields: TicketField[];
  tickets: Ticket[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const types = useFieldTypeLabels();
  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const editing = editingId === "new" ? "new" : fields.find((field) => field.id === editingId);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {editing === "new" ? t`New field` : editing ? editing.name : t`Fields`}
          </DialogTitle>
        </DialogHeader>
        {editing ? (
          <FieldEditor
            key={editingId}
            field={editing === "new" ? null : editing}
            tickets={tickets}
            onDone={() => setEditingId(null)}
          />
        ) : (
          <div className="space-y-3">
            {fields.length ? (
              <ul className="space-y-1">
                {fields.map((field) => (
                  <li key={field.id}>
                    <Button
                      variant="ghost"
                      className="w-full justify-between"
                      onClick={() => setEditingId(field.id)}
                    >
                      <span className="truncate">{field.name}</span>
                      <span className="flex shrink-0 gap-2 font-normal text-muted-foreground">
                        {field.required ? (
                          <span>
                            <Trans>Required</Trans>
                          </span>
                        ) : null}
                        <span>{types[field.type]}</span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex justify-end">
              <Button
                variant="secondary"
                disabled={fields.length >= TICKET_FIELDS_MAX}
                onClick={() => setEditingId("new")}
              >
                <Plus />
                <Trans>Add field</Trans>
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function FieldEditor({
  field,
  tickets,
  onDone,
}: {
  field: TicketField | null;
  tickets: Ticket[];
  onDone: () => void;
}) {
  const { t } = useLingui();
  const formId = useId();
  const types = useFieldTypeLabels();
  const queries = useSpaceQueries();
  // Changes are judged against the field as it was opened, so a teammate's later edit is kept.
  const [opened] = useState(field);
  const [name, setName] = useState(field?.name ?? "");
  const [type, setType] = useState<TicketFieldType>(field?.type ?? "text");
  const [choicesText, setChoicesText] = useState(field?.choices.join("\n") ?? "");
  const [required, setRequired] = useState(field?.required ?? false);
  const [defaultRaw, setDefaultRaw] = useState("");
  const [serverAsksDefault, setServerAsksDefault] = useState(false);
  const [removing, setRemoving] = useState(false);

  const choices = type === "text" ? parseChoices(choicesText) : [];
  const choicesChanged = choices.join("\n") !== opened?.choices.join("\n");
  // The server checks a default against the choices it will keep: these, or the live ones.
  const defaultChoices = field && !choicesChanged ? field.choices : choices;
  const lacksValue = field
    ? tickets.some((ticket) => ticket.fields[field.id] === undefined)
    : tickets.length > 0;
  // Only a save that turns required on, against both the opened and the live field, fills tasks.
  const asksDefault =
    required && !opened?.required && !field?.required && (lacksValue || serverAsksDefault);
  const parsedDefault = asksDefault
    ? parseRawTicketFieldValue({ name, type, choices: defaultChoices }, defaultRaw)
    : null;
  const defaultValue = parsedDefault && "value" in parsedDefault ? parsedDefault.value : null;
  const changed =
    !opened || name.trim() !== opened.name || required !== opened.required || choicesChanged;
  const canSave = Boolean(name.trim()) && changed && (!asksDefault || defaultValue !== null);

  const saving = useSave({
    save: async (_input, rpc) => {
      const withDefault = defaultValue === null ? {} : { defaultValue };
      if (!field)
        await rpc.ticketFields.create({
          name,
          type,
          required,
          ...(choices.length ? { choices } : {}),
          ...withDefault,
        });
      else
        await rpc.ticketFields.update({
          id: field.id,
          ...(name.trim() !== opened?.name ? { name } : {}),
          ...(required !== opened?.required ? { required } : {}),
          ...(type === "text" && choicesChanged ? { choices } : {}),
          ...withDefault,
        });
    },
    stale: [queries.tickets.list.key()],
    closesScreen: true,
    onSaved: onDone,
    onFailed: (error) => {
      if (errorCode(error) === DEFAULT_REQUIRED) setServerAsksDefault(true);
      else toast.error(errorText(error));
    },
  });
  const removal = useSave({
    save: async (_input, rpc) => {
      if (field) await rpc.ticketFields.remove({ id: field.id });
    },
    stale: [queries.tickets.list.key()],
    closesScreen: true,
    onSaved: onDone,
    onFailed: (error) => {
      setRemoving(false);
      toast.error(errorText(error));
    },
  });
  const busy = saving.pending || removal.pending;

  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || !canSave) return;
          saving.run();
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${formId}-name`}>
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              id={`${formId}-name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={TICKET_FIELD_NAME_MAX_LENGTH}
              disabled={busy}
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${formId}-type`}>
              <Trans>Type</Trans>
            </FieldLabel>
            <OptionSelect<TicketFieldType>
              id={`${formId}-type`}
              value={type}
              onValueChange={setType}
              disabled={busy || Boolean(field)}
              options={TICKET_FIELD_TYPES.map((value) => ({ value, label: types[value] }))}
            />
          </Field>
          {type === "text" ? (
            <Field>
              <FieldLabel htmlFor={`${formId}-choices`}>
                <Trans>Choices</Trans>
              </FieldLabel>
              <Textarea
                id={`${formId}-choices`}
                value={choicesText}
                onChange={(event) => setChoicesText(event.target.value)}
                placeholder={t`One per line`}
                disabled={busy}
              />
            </Field>
          ) : null}
          <Field orientation="horizontal">
            <Checkbox
              id={`${formId}-required`}
              checked={required}
              onCheckedChange={(checked) => setRequired(checked)}
              disabled={busy}
            />
            <FieldLabel htmlFor={`${formId}-required`}>
              <Trans>Required</Trans>
            </FieldLabel>
          </Field>
          {asksDefault ? (
            <Field>
              <FieldLabel htmlFor={`${formId}-default`}>
                <Trans>Value for existing tasks</Trans>
              </FieldLabel>
              <TicketFieldInput
                id={`${formId}-default`}
                field={{ name, type, choices: defaultChoices }}
                value={defaultRaw}
                onChange={setDefaultRaw}
                disabled={busy}
                required
              />
            </Field>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            {field ? (
              <Button
                type="button"
                variant="destructive-secondary"
                disabled={busy}
                onClick={() => setRemoving(true)}
              >
                <Trash2 />
                <Trans>Delete</Trans>
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button type="button" variant="secondary" disabled={busy} onClick={onDone}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" disabled={busy || !canSave}>
                {field ? <Trans>Save</Trans> : <Trans>Add field</Trans>}
              </Button>
            </div>
          </div>
        </FieldGroup>
      </form>
      {removing && field ? (
        <ConfirmDialog
          title={t`Delete ${field.name}?`}
          description={t`Its values are removed from every task.`}
          confirmLabel={t`Delete`}
          busy={removal.pending}
          onCancel={() => setRemoving(false)}
          onConfirm={() => removal.run()}
        />
      ) : null}
    </>
  );
}
