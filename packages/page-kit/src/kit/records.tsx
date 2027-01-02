import type { PageCollectionField, PageRecord } from "@rakazo/contracts";
import { PAGE_COLLECTION_RECORDS_MAX } from "@rakazo/contracts";
import { createLatestGate } from "@rakazo/core";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import type { PageCollection } from "./collection.js";
import { dayText, titleField, useLinkedCollection } from "./collection.js";
import { Button, Input, Select, TextArea, TextLink, Toggle } from "./controls.js";
import { CheckMark, cellText, Properties, Status, Table } from "./data.js";
import { Dialog } from "./dialog.js";
import { useWords } from "./labels.js";

type Values = Record<string, unknown>;
type Format = Record<string, (value: unknown, record: PageRecord) => ReactNode>;

/** Text past this length, or with line breaks, is edited in a taller box. */
const LONG_TEXT = 40;
const BOARD_CARDS = 100;

/** What `useCollection` returns; anything else a page passes draws nothing. */
function asList(list: unknown): PageCollection | null {
  const value = list as Partial<PageCollection> | null | undefined;
  return value && typeof value === "object" && Array.isArray(value.fields) && value.create
    ? (value as PageCollection)
    : null;
}

function shownFields(list: PageCollection, ids: unknown): PageCollectionField[] {
  if (!Array.isArray(ids)) return list.fields;
  return ids.flatMap((id) => list.fields.find((field) => field.id === id) ?? []);
}

const shownRecords = (list: PageCollection, records: unknown): PageRecord[] =>
  (Array.isArray(records) ? records : list.records).filter(
    (record): record is PageRecord => Boolean(record?.values) && typeof record.id === "string",
  );

/** Whether this list is readable yet, with what to say while it is not. */
function ListNotice({ list }: { list: PageCollection }) {
  const words = useWords();
  if (list.status === "unavailable") return <p className="rk-note">{words.t("listElsewhere")}</p>;
  if (list.status === "loading") return <p className="rk-note">{words.t("loading")}</p>;
  if (list.status !== "error") return null;
  return (
    <p className="rk-note" role="alert">
      {words.t("listFailed")}{" "}
      <button type="button" className="rk-note-action" onClick={list.refresh}>
        {words.t("tryAgain")}
      </button>
    </p>
  );
}

function CutOff({ list }: { list: PageCollection }) {
  const words = useWords();
  return list.truncated ? (
    <p className="rk-note">{words.t("newestOnly", { count: PAGE_COLLECTION_RECORDS_MAX })}</p>
  ) : null;
}

const textOf = (value: unknown) =>
  value === undefined || value === null || typeof value === "object" ? "" : String(value);
const listOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === "string");

/** Several choices: each chosen one with a way to take it out, then a picker for the next. */
function Choices({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const words = useWords();
  const rest = options.filter((option) => !value.includes(option.value));
  return (
    <div className="rk-choices">
      <Select
        label={label}
        placeholder={words.t("choose")}
        options={rest}
        disabled={rest.length === 0}
        onChange={(next) => onChange([...value, next])}
      />
      {value.length ? (
        <div className="rk-chips">
          {value.map((id) => {
            const name = options.find((option) => option.value === id)?.label ?? "";
            // A linked record the page cannot see keeps its place without a name.
            return name ? (
              <button
                key={id}
                type="button"
                className="rk-chip"
                aria-label={words.t("removeItem", { name })}
                onClick={() => onChange(value.filter((item) => item !== id))}
              >
                {name}
                <svg viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M3 3l6 6M9 3l-6 6" />
                </svg>
              </button>
            ) : null;
          })}
        </div>
      ) : null}
    </div>
  );
}

function LinkedChoices({
  field,
  value,
  onChange,
}: {
  field: PageCollectionField;
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const linked = useLinkedCollection(field);
  if (!linked) return null;
  const options = linked.records.map((record) => ({
    value: record.id,
    label: linked.title(record),
  }));
  options.sort((a, b) => a.label.localeCompare(b.label));
  return <Choices label={field.name} options={options} value={value} onChange={onChange} />;
}

/** One line or a taller box, by the text it opened with: swapping while typing would lose the cursor. */
function TextValue({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: unknown) => void;
}) {
  const [tall] = useState(() => value.length > LONG_TEXT || value.includes("\n"));
  const Control = tall ? TextArea : Input;
  return <Control label={label} value={value} onChange={onChange} />;
}

const INPUT_TYPES = { number: "number", date: "date", url: "url", email: "email", phone: "tel" };

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: PageCollectionField;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const words = useWords();
  const options = (field.options ?? []).map(({ id, label }) => ({ value: id, label }));
  switch (field.type) {
    case "boolean":
      return <Toggle label={field.name} value={value === true} onChange={onChange} />;
    case "select":
      if (!options.length)
        return <Input label={field.name} value={textOf(value)} onChange={onChange} />;
      return (
        <Select
          label={field.name}
          placeholder={words.t("choose")}
          options={field.required ? options : [{ value: "", label: words.t("none") }, ...options]}
          value={textOf(value)}
          onChange={onChange}
        />
      );
    case "multi_select":
      if (!options.length)
        return (
          <Input
            label={field.name}
            value={listOf(value).join(",")}
            onChange={(text: string) => onChange(text ? text.split(",") : [])}
          />
        );
      return (
        <Choices label={field.name} options={options} value={listOf(value)} onChange={onChange} />
      );
    case "relation":
      return <LinkedChoices field={field} value={listOf(value)} onChange={onChange} />;
    case "text":
      return <TextValue label={field.name} value={textOf(value)} onChange={onChange} />;
    default:
      return (
        <Input
          label={field.name}
          type={INPUT_TYPES[field.type] as "number"}
          value={field.type === "date" ? dayText(textOf(value)).slice(0, 10) : textOf(value)}
          onChange={onChange}
        />
      );
  }
}

/** Fields to add a record to a list, or to change one; draws nothing for a reader who may not. */
type RecordFormProps = {
  list?: PageCollection;
  record?: PageRecord;
  fields?: string[];
  /** Values a new record starts with, by field id. */
  defaults?: Values;
  submitLabel?: string;
  onSaved?: (record: PageRecord) => void;
};

export function RecordForm(props: RecordFormProps) {
  return <RecordEditor key={JSON.stringify([props.list?.id, props.record?.id])} {...props} />;
}

function RecordEditor({
  list: given,
  record,
  fields,
  defaults,
  submitLabel,
  onSaved,
  onFinish,
}: RecordFormProps & { onFinish?: () => void }) {
  const words = useWords();
  const list = asList(given);
  const editing = record?.values ? record : undefined;
  // Only what this reader changed, so an edit by someone else to another field is kept.
  const [draft, setDraft] = useState<Values>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const edits = useRef(createLatestGate());
  const form = useRef<HTMLDivElement>(null);
  if (!list) return null;
  if (list.status !== "ready") return editing ? null : <ListNotice list={list} />;
  if (editing ? !list.canUpdate : !list.canCreate) return null;
  const starting: Values = defaults && typeof defaults === "object" ? defaults : {};
  const shown = shownFields(list, fields).filter(
    (field) => field.type !== "relation" || field.source,
  );

  async function submit() {
    if (!list || saving) return;
    const unchanged = edits.current.begin();
    const from = document.activeElement;
    setSaving(true);
    setError("");
    try {
      const saved = editing
        ? Object.keys(draft).length
          ? await list.update(editing.id, draft)
          : editing
        : await list.create({ ...starting, ...draft });
      // What was typed while this was being saved stays, and so does the cursor.
      setDraft((now) =>
        Object.fromEntries(Object.entries(now).filter(([id, value]) => value !== draft[id])),
      );
      onSaved?.(saved);
      if (unchanged()) onFinish?.();
      // Ready for the next one, without raising a phone's keyboard over what was just added.
      const active = document.activeElement;
      const typing = active instanceof HTMLInputElement;
      const moved = active !== from && active !== document.body;
      if (!editing && !moved && (typing || !matchMedia("(pointer:coarse)").matches))
        form.current?.querySelector<HTMLElement>("input,select,textarea")?.focus({
          preventScroll: true,
        });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "";
      setError(!message || message === "failed" ? words.t("notSaved") : message);
    } finally {
      setSaving(false);
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Enter in a field presses the form's button; the sandbox blocks real form submits.
    <div
      ref={form}
      className="rk-form"
      onKeyDown={(event) => {
        const submits = event.key === "Enter" && event.target instanceof HTMLInputElement;
        if (!submits || event.nativeEvent.isComposing) return;
        event.preventDefault();
        void submit();
      }}
    >
      {shown.map((field) => (
        <FieldInput
          key={field.id}
          field={field}
          value={
            Object.hasOwn(draft, field.id)
              ? draft[field.id]
              : editing
                ? editing.values[field.id]
                : starting[field.id]
          }
          onChange={(value) => {
            edits.current.invalidate();
            setDraft((old) => ({ ...old, [field.id]: value }));
          }}
        />
      ))}
      <div className="rk-form-end">
        <Button
          label={submitLabel || words.t(editing ? "save" : "add")}
          variant="primary"
          disabled={saving}
          onClick={() => void submit()}
        />
        {error ? (
          <p className="rk-form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function DisplayValue({
  list,
  field,
  record,
  format,
}: {
  list: PageCollection;
  field: PageCollectionField;
  record: PageRecord;
  format?: Format;
}) {
  const words = useWords();
  const value = record.values[field.id];
  const custom = format?.[field.id];
  if (typeof custom === "function") return <>{custom(value, record)}</>;
  if (field.type === "boolean") return <>{words.t(value === true ? "yes" : "no")}</>;
  const text = list.text(record, field.id);
  if (!text) return null;
  if (field.type === "select") return <Status>{text}</Status>;
  if (field.type === "date") return <span className="rk-date">{text}</span>;
  if (field.type === "url") return <TextLink href={text}>{text}</TextLink>;
  if (field.type === "email") return <TextLink href={`mailto:${text}`}>{text}</TextLink>;
  return <>{text}</>;
}

/** One record over the page: its fields to change where this reader may, else to read. */
function RecordDialog({
  list,
  record,
  fields,
  defaults,
  format,
  onClose,
}: {
  list: PageCollection;
  /** Absent to add a new one. */
  record?: PageRecord;
  fields?: string[];
  defaults?: Values;
  format?: Format;
  onClose: () => void;
}) {
  const words = useWords();
  const [failed, setFailed] = useState(false);
  const editable = record ? list.canUpdate : list.canCreate;
  return (
    <Dialog
      open
      title={record ? list.title(record) || list.name : words.t("addTo", { name: list.name })}
      onClose={onClose}
    >
      {editable ? (
        <RecordEditor
          key={JSON.stringify([list.id, record?.id])}
          list={list}
          record={record}
          fields={fields}
          defaults={defaults}
          onFinish={onClose}
        />
      ) : record ? (
        <Properties
          items={shownFields(list, fields).map((field) => ({
            label: field.name,
            value: <DisplayValue list={list} field={field} record={record} format={format} />,
          }))}
        />
      ) : null}
      {record && list.canDelete ? (
        <div className="rk-dialog-foot">
          <button
            type="button"
            className="rk-delete"
            onClick={() => {
              setFailed(false);
              list.remove(record.id).then(onClose, () => setFailed(true));
            }}
          >
            {words.t("delete")}
          </button>
          {failed ? (
            <span className="rk-form-error" role="alert">
              {words.t("notSaved")}
            </span>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}

/** Which record a table or board has open: an id, a new one with its starting values, or none. */
type Open = { id: string } | { defaults?: Values } | null;

function OpenRecord({
  list,
  open,
  ...rest
}: {
  list: PageCollection;
  open: Open;
  format?: Format;
  onClose: () => void;
}) {
  if (!open) return null;
  if (!("id" in open)) return <RecordDialog list={list} defaults={open.defaults} {...rest} />;
  const record = list.records.find((item) => item.id === open.id);
  return record ? <RecordDialog list={list} record={record} {...rest} /> : null;
}

/** A yes or no changed in place, without opening the record. */
function Tick({
  list,
  field,
  record,
}: {
  list: PageCollection;
  field: PageCollectionField;
  record: PageRecord;
}) {
  const words = useWords();
  const [failed, setFailed] = useState(false);
  const done = record.values[field.id] === true;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: only keeps the row's own click from opening the record.
    <span className="rk-tick" onClick={(event) => event.stopPropagation()}>
      <label className="rk-check" data-done={done}>
        <input
          type="checkbox"
          aria-label={`${field.name}: ${list.title(record)}`}
          checked={done}
          onChange={() => {
            setFailed(false);
            list.update(record.id, { [field.id]: !done }).catch(() => setFailed(true));
          }}
        />
        <CheckMark done={done} />
      </label>
      {failed ? (
        <span className="rk-form-error" role="alert">
          {words.t("notSaved")}
        </span>
      ) : null}
    </span>
  );
}

/** A list as a table: a row opens its record, and Add makes one where this reader may. */
export function RecordTable({
  list: given,
  records: some,
  fields,
  format,
  defaults,
  add = true,
}: {
  list?: PageCollection;
  /** The records to show, in order, when not all of them. */
  records?: PageRecord[];
  fields?: string[];
  format?: Format;
  /** Values an added record starts with, so it lands among the records shown. */
  defaults?: Values;
  add?: boolean;
}) {
  const words = useWords();
  const [open, setOpen] = useState<Open>(null);
  const list = asList(given);
  if (!list) return null;
  if (list.status !== "ready") return <ListNotice list={list} />;
  const columns = shownFields(list, fields);
  const heading = titleField(list.fields);
  const records = shownRecords(list, some);
  const custom = format && typeof format === "object" ? format : undefined;
  const tickable = (field: PageCollectionField) =>
    field.type === "boolean" && list.canUpdate && !custom?.[field.id];
  return (
    <div className="rk-records">
      {records.length ? (
        <Table
          sortable
          columns={columns.map((field) => field.name)}
          rows={records.map((record) =>
            columns.map((field) => {
              const value = record.values[field.id];
              const own = custom?.[field.id];
              const drawn = typeof own === "function" ? cellText(own(value, record)) : "";
              const text =
                field.type === "url" || field.type === "email" ? list.text(record, field.id) : null;
              return {
                text: tickable(field) ? (
                  <Tick
                    key={JSON.stringify([list.id, record.id, field.id])}
                    list={list}
                    field={field}
                    record={record}
                  />
                ) : (
                  (text ?? (
                    <DisplayValue list={list} field={field} record={record} format={custom} />
                  ))
                ),
                // Dates and numbers sort by what they are, not by how they read.
                sort:
                  typeof value === "number"
                    ? value
                    : field.type === "date"
                      ? dayText(textOf(value))
                      : list.text(record, field.id),
                // As drawn, and a number also without its separators.
                search: `${drawn} ${list.text(record, field.id)} ${typeof value === "number" ? value : ""}`,
              };
            }),
          )}
          align={columns.map((field) => (field.type === "number" ? "end" : "start"))}
          openColumn={Math.max(
            0,
            columns.findIndex((field) => (heading ? field.id === heading.id : !tickable(field))),
          )}
          onOpen={(row) => setOpen({ id: records[row]!.id })}
        />
      ) : (
        <p className="rk-note">{words.t("emptyList")}</p>
      )}
      <CutOff list={list} />
      {add !== false && list.canCreate ? (
        <Button label={words.t("add")} onClick={() => setOpen({ defaults })} />
      ) : null}
      <OpenRecord
        list={list}
        open={open}
        format={custom}
        onClose={() => setOpen((current) => (current === open ? null : current))}
      />
    </div>
  );
}

/** A list as columns, one for each choice of a field; cards open, and drag between columns. */
export function RecordBoard({
  list: given,
  groupBy,
  records: some,
  fields,
  format,
  add = true,
}: {
  list?: PageCollection;
  /** A choice field; the list's first one when absent. */
  groupBy?: string;
  records?: PageRecord[];
  /** Fields under each card's title. */
  fields?: string[];
  format?: Format;
  add?: boolean;
}) {
  const words = useWords();
  const [open, setOpen] = useState<Open>(null);
  const [over, setOver] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** How many cards each column shows, once more were asked for. */
  const [shown, setShown] = useState<Record<string, number>>({});
  const list = asList(given);
  if (!list) return null;
  if (list.status !== "ready") return <ListNotice list={list} />;
  const group =
    list.fields.find((field) => field.id === groupBy && field.type === "select") ??
    list.fields.find((field) => field.type === "select");
  if (!group?.options?.length)
    return <RecordTable list={list} records={some} fields={fields} format={format} add={add} />;
  const records = shownRecords(list, some);
  const custom = format && typeof format === "object" ? format : undefined;
  const heading = titleField(list.fields);
  const details = Array.isArray(fields) ? shownFields(list, fields) : [];
  const known = new Set(group.options?.map((option) => option.id));
  const unset = records.filter((record) => !known.has(textOf(record.values[group.id])));
  const columns = [
    ...(group.options ?? []).map(({ id, label }) => ({
      id,
      label,
      records: records.filter((record) => record.values[group.id] === id),
    })),
    ...(unset.length ? [{ id: "", label: words.t("none"), records: unset }] : []),
  ];

  function move(recordId: string, to: string) {
    const record = list?.records.find((item) => item.id === recordId);
    if (!list || !group || !record || textOf(record.values[group.id]) === to) return;
    setError("");
    list
      .update(recordId, { [group.id]: to || null })
      .catch((reason: unknown) =>
        setError(
          reason instanceof Error && reason.message !== "failed"
            ? reason.message
            : words.t("notSaved"),
        ),
      );
  }

  return (
    <div className="rk-records">
      <section className="rk-board" aria-label={list.name}>
        {columns.map((column) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: dragging is a shortcut; opening the card changes the same field.
          <div
            key={column.id}
            className="rk-board-column"
            data-over={over === column.id || undefined}
            onDragOver={(event) => {
              event.preventDefault();
              setOver(column.id);
            }}
            onDragLeave={() => setOver(null)}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              move(event.dataTransfer.getData("text/plain"), column.id);
            }}
          >
            <div className="rk-board-head">
              <span>{column.label}</span>
              <span className="rk-board-count">{words.number(column.records.length)}</span>
            </div>
            {column.records.slice(0, shown[column.id] ?? BOARD_CARDS).map((record) => (
              <button
                key={record.id}
                type="button"
                className="rk-board-card"
                draggable={list.canUpdate}
                onDragStart={(event) => event.dataTransfer.setData("text/plain", record.id)}
                onClick={() => setOpen({ id: record.id })}
              >
                <span className="rk-board-title">
                  {heading && custom?.[heading.id] ? (
                    <DisplayValue list={list} field={heading} record={record} format={custom} />
                  ) : (
                    list.title(record)
                  )}
                </span>
                {details.map((field) => {
                  const own = Boolean(custom?.[field.id]);
                  const text = own ? "" : list.text(record, field.id);
                  return own || text ? (
                    <span key={field.id} className="rk-board-detail">
                      {own ? (
                        <DisplayValue list={list} field={field} record={record} format={custom} />
                      ) : (
                        text
                      )}
                    </span>
                  ) : null;
                })}
              </button>
            ))}
            {column.records.length > (shown[column.id] ?? BOARD_CARDS) ? (
              <button
                type="button"
                className="rk-board-add"
                onClick={() =>
                  setShown((old) => ({
                    ...old,
                    [column.id]: (old[column.id] ?? BOARD_CARDS) + BOARD_CARDS,
                  }))
                }
              >
                {words.t("showMore")}
              </button>
            ) : null}
            {add !== false && list.canCreate && column.id ? (
              <button
                type="button"
                className="rk-board-add"
                aria-label={words.t("addTo", { name: column.label })}
                onClick={() => setOpen({ defaults: { [group.id]: column.id } })}
              >
                {words.t("add")}
              </button>
            ) : null}
          </div>
        ))}
      </section>
      {error ? (
        <p className="rk-form-error" role="alert">
          {error}
        </p>
      ) : null}
      <CutOff list={list} />
      <OpenRecord
        list={list}
        open={open}
        format={custom}
        onClose={() => setOpen((current) => (current === open ? null : current))}
      />
    </div>
  );
}

// Heights follow the kit's other controls; a finger gets the taller ones.
export const RECORDS_CSS = `
.rk-form{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,13rem),1fr));gap:12px;align-items:end}
.rk-form .rk-field[data-inline]{display:flex;justify-self:stretch}
.rk-form>.rk-toggle{align-self:end;min-height:28px}
.rk-form-end{grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.rk-form-error{margin:0;font-size:14px;line-height:20px;color:var(--rk-danger)}
.rk-choices{display:flex;flex-direction:column;gap:6px;min-width:0;align-self:start}
.rk-chips{display:flex;flex-wrap:wrap;gap:6px}
.rk-chip{appearance:none;display:inline-flex;align-items:center;gap:4px;max-width:100%;min-height:24px;margin:0;padding:2px 8px;border:0;border-radius:9999px;background:var(--rk-control);color:var(--foreground);font:inherit;font-size:13px;line-height:18px;text-align:start;overflow-wrap:anywhere;cursor:pointer}
.rk-chip:hover{background:var(--rk-control-hover)}
.rk-chip svg{flex:none;width:10px;height:10px;fill:none;stroke:var(--rk-secondary);stroke-width:1.5;stroke-linecap:round}
.rk-textarea{display:block;width:100%;min-height:72px;margin:0;padding:6px 8px;border:0;border-radius:8px;background:var(--rk-control);color:var(--foreground);font:inherit;font-size:14px;line-height:20px;resize:vertical;field-sizing:content;max-height:50vh}
.rk-textarea::placeholder{color:var(--rk-secondary);opacity:1}
.rk-records{display:flex;flex-direction:column;gap:.75rem;min-width:0}
.rk-records>.rk-button{align-self:flex-start}
.rk-note{margin:0;font-size:.875rem;line-height:1.25rem;color:var(--rk-secondary)}
.rk-note-action{appearance:none;margin:0;padding:0;border:0;background:none;color:var(--foreground);font:inherit;font-weight:500;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.rk-table tr[data-open]{cursor:pointer}
.rk-open{all:unset;cursor:pointer}
.rk-date{white-space:nowrap}
.rk-tick{display:inline-flex;vertical-align:middle;align-items:center;gap:8px}
.rk-tick .rk-check{margin:-8px;padding:8px;cursor:pointer}
.rk-tick .rk-check-mark{margin-top:0}
.rk-board{display:flex;align-items:flex-start;gap:12px;min-width:0;overflow-x:auto;scroll-snap-type:x proximity;-webkit-overflow-scrolling:touch}
.rk-board-column{flex:1 0 11rem;max-width:22rem;min-width:0;display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:12px;background:var(--rk-fill);scroll-snap-align:start}
.rk-board-column[data-over]{background:var(--rk-control-hover)}
.rk-board-head{display:flex;align-items:baseline;gap:6px;font-size:14px;line-height:20px;font-weight:500;overflow-wrap:anywhere}
.rk-board-count{font-weight:400;color:var(--rk-secondary);font-variant-numeric:tabular-nums}
.rk-board-card{appearance:none;display:flex;flex-direction:column;gap:2px;width:100%;margin:0;padding:10px 12px;border:1px solid var(--rk-hairline);border-radius:10px;background:var(--background);color:var(--foreground);font:inherit;text-align:start;cursor:pointer}
.rk-board-card:hover{border-color:var(--rk-line-strong)}
.rk-board-title{font-size:14px;line-height:20px;font-weight:500;overflow-wrap:anywhere}
.rk-board-detail{font-size:13px;line-height:18px;color:var(--rk-secondary);overflow-wrap:anywhere}
.rk-board-add{appearance:none;align-self:stretch;min-height:28px;margin:0;padding:4px 8px;border:0;border-radius:8px;background:none;color:var(--rk-secondary);font:inherit;font-size:14px;line-height:20px;text-align:start;cursor:pointer}
.rk-board-add:hover{background:var(--rk-control);color:var(--foreground)}
.rk-dialog{box-sizing:border-box;width:min(34rem,calc(100vw - 2rem));max-width:none;max-height:calc(100dvh - 2rem - var(--rk-top-inset,0px) - var(--rk-bottom-inset,0px));margin:auto;padding:1.25rem;border:1px solid var(--rk-hairline);border-radius:16px;outline:none;background:var(--background);color:var(--foreground);box-shadow:var(--rk-card-shadow);overflow:auto;overscroll-behavior:contain}
.rk-dialog::backdrop{background:color-mix(in srgb,var(--background) 65%,transparent)}
.rk-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1rem}
.rk-dialog-title{margin:0;font-size:1.125rem;line-height:1.5rem;font-weight:600;overflow-wrap:anywhere}
.rk-dialog-close{appearance:none;flex:none;display:grid;place-items:center;width:28px;height:28px;margin:-2px -4px 0 0;padding:0;border:0;border-radius:9999px;background:var(--rk-control);cursor:pointer}
.rk-dialog-close svg{width:14px;height:14px;fill:none;stroke:var(--foreground);stroke-width:1.5;stroke-linecap:round}
.rk-dialog-foot{display:flex;align-items:center;gap:12px;margin-top:1rem;padding-top:.75rem;border-top:1px solid var(--rk-hairline)}
.rk-delete{appearance:none;min-height:28px;margin:0;padding:0;border:0;background:none;color:var(--rk-danger);font:inherit;font-size:14px;line-height:20px;font-weight:500;cursor:pointer}
.rk-undo{position:fixed;z-index:50;left:50%;bottom:calc(1rem + var(--rk-bottom-inset,0px));transform:translateX(-50%);display:flex;align-items:center;gap:16px;padding:8px 16px;border-radius:9999px;background:var(--rk-primary);color:var(--rk-primary-ink);font-size:14px;line-height:20px;white-space:nowrap}
.rk-undo button{appearance:none;min-height:28px;margin:0;padding:0;border:0;background:none;color:inherit;font:inherit;font-weight:600;cursor:pointer}
:is(.rk-textarea,.rk-chip,.rk-note-action,.rk-board-card,.rk-board-add,.rk-dialog-close,.rk-delete,.rk-undo button,.rk-open):focus-visible{outline:2px solid var(--ring);outline-offset:2px}
@media (max-width:720px){.rk-dialog{margin-top:calc(1rem + var(--rk-top-inset,0px))}.rk-board-column{flex-basis:78vw}}
@media (pointer:coarse){.rk-textarea{font-size:16px}.rk-form>.rk-toggle,.rk-chip,.rk-board-add,.rk-delete,.rk-undo button{min-height:44px}.rk-dialog-close{width:44px;height:44px;margin:-8px -10px 0 0}}
@media print{.rk-undo,.rk-board-add,.rk-dialog{display:none}}
`;
