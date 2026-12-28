import { readFileSync } from "node:fs";
import {
  isValidOutgoingDraftValues,
  OutgoingDraft,
  OutgoingDraftValues,
  outgoingDraftAnswer,
} from "@rakazo/contracts";

// The app owns the chat target. This process receives only the draft and edits.
function review() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const draft = OutgoingDraft.parse(input.draft);
  const values = OutgoingDraftValues.parse(input.values);
  if (values.kind !== draft.values.kind || !isValidOutgoingDraftValues(draft, values)) return {};
  if (
    values.kind === "post" &&
    draft.values.kind === "post" &&
    values.replyTo !== draft.values.replyTo
  )
    return {};
  return { answer: outgoingDraftAnswer(values, { always: input.always === true }) };
}
try {
  process.stdout.write(JSON.stringify(review()));
} catch {
  process.stdout.write("{}");
}
