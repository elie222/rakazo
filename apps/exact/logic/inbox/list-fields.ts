import type { CollectionField } from "@rakazo/contracts";
import {
  CollectionFieldSchema,
  CreateCollectionInput,
  defaultCollectionFields,
} from "@rakazo/contracts/collections";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

export const fieldSources: Pick<Sources, "createList" | "saveListField"> = {
  createList: async ([space, name, withStatus], store) => {
    let id = "";
    const answer = await reply(async () => {
      const fields = defaultCollectionFields(
        {
          title: "Title",
          status: "Status",
          open: "Open",
          inProgress: "In progress",
          done: "Done",
          notes: "Notes",
        },
        withStatus,
      );
      const input = CreateCollectionInput.safeParse({ name, fields });
      if (!input.success) throw new Refusal("Enter a shorter list name.");
      id = (await rpc(store, "collections/create", input.data, { space })).id;
    });
    return { id, ...answer };
  },
  saveListField: ([space, collectionId, version, id, name, kind, required, choices, more], store) =>
    reply(async () => {
      // The update endpoint replaces the entire schema. Preserve hidden fields and option metadata.
      const list = await rpc(store, "collections/get", { collectionId }, { space });
      if (list.archivedAt || list.kind === "calendar" || list.updatedAt !== version)
        throw new Refusal("This list changed. Cancel to see the latest fields.");
      const previous = list.fields.find((f) => f.id === id);
      if ((id && !previous) || previous?.type === "relation" || kind === "relation")
        throw new Refusal("This field can’t be edited here.");
      if (
        list.fields.some((f) => f.id !== id && f.name.toLowerCase() === name.trim().toLowerCase())
      )
        throw new Refusal("A field already has this name.");
      const candidate = previous ?? { id: crypto.randomUUID(), type: kind };
      const field = {
        ...candidate,
        name: name.trim(),
        required,
        options: previous?.options,
      };
      const options = previous?.options ?? [];
      if (
        (field.type === "select" || field.type === "multi_select") &&
        (!previous || options.length)
      ) {
        const labels = more
          .split(",")
          .map((label) => label.trim())
          .filter(Boolean);
        const updated = [
          ...options.map((o) => ({
            ...o,
            label: choices.find((c) => c.key === o.id)?.label.trim() ?? o.label,
          })),
          ...labels.map((label) => ({ id: crypto.randomUUID(), label })),
        ];
        if (!updated.length) throw new Refusal("Enter at least one choice.");
        if (new Set(updated.map((o) => o.label.toLowerCase())).size !== updated.length)
          throw new Refusal("Give each choice a different name.");
        field.options = updated;
      }
      const parsed = CollectionFieldSchema.safeParse(field);
      if (!parsed.success)
        throw new Refusal("Use names of 1 to 80 characters and up to 50 choices.");
      const fields: CollectionField[] = previous
        ? list.fields.map((f) => (f.id === id ? parsed.data : f))
        : [...list.fields, parsed.data];
      await rpc(
        store,
        "collections/update",
        { collectionId, fields, expectedUpdatedAt: version },
        { space },
      );
    }),
};
