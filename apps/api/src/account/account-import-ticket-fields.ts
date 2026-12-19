import type { AccountExportRecord, TicketField } from "@rakazo/contracts";
import {
  CreateTicketFieldInput,
  parseTicketFieldValue,
  TICKET_FIELDS_MAX,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { ticketFieldValueColumns } from "@rakazo/db";
import { missingRecord, unreadable } from "./account-import-archive.js";

type Records = AccountExportRecord;
type FieldRecord = Extract<Records, { type: "ticket_field" }>;
type TicketRecord = Extract<Records, { type: "ticket" }>;

/** A board's imported fields by their id in the archive, to check each ticket's values. */
export class ImportedTicketFields {
  private readonly fields = new Map<string, TicketField>();

  /** Creates an archived field. Required values are not enforced: the app only exports archives
   * that satisfy them. */
  async write(
    prisma: Pick<PrismaClient, "ticketField">,
    record: FieldRecord,
    id: string,
    boardId: string | null,
    spaceId: string,
  ) {
    if (!boardId) throw missingRecord();
    const checked = CreateTicketFieldInput.safeParse({
      name: record.name,
      type: record.fieldType,
      required: record.required,
      choices: record.choices,
    });
    const taken = [...this.fields.values()].some((field) => field.name === checked.data?.name);
    if (!checked.success || taken || this.fields.size >= TICKET_FIELDS_MAX) throw unreadable();
    const field = { id, boardId, ...checked.data, choices: checked.data.choices ?? [] };
    this.fields.set(record.id, field);
    await prisma.ticketField.create({
      data: {
        id: field.id,
        boardId,
        spaceId,
        name: field.name,
        type: field.type,
        required: field.required,
        choices: field.choices,
        createdAt: new Date(record.createdAt),
      },
    });
  }

  /** A ticket's value rows, each checked against its imported field. */
  values(record: TicketRecord, spaceId: string) {
    return record.fields.map(({ fieldId, value }, index) => {
      if (record.fields.findIndex((other) => other.fieldId === fieldId) !== index)
        throw unreadable();
      const field = this.fields.get(fieldId);
      const parsed = field && parseTicketFieldValue(field, value);
      if (!field || !parsed || "error" in parsed) throw unreadable();
      return { fieldId: field.id, spaceId, ...ticketFieldValueColumns(field.type, parsed.value) };
    });
  }
}
