import { expect, it } from "vitest";
import {
  addTaskDraftFiles,
  appendTaskDraftText,
  beginTaskDraftSend,
  clearTaskDraft,
  failTaskDraftSend,
  setTaskDraftText,
} from "./task-drafts";

it("submits only the unsent words and files when dictation arrives during a send", () => {
  const key = "success";
  const first = new File(["1"], "one.txt");
  const next = new File(["2"], "two.txt");
  setTaskDraftText(key, "sent");
  addTaskDraftFiles(key, [first]);
  const submitted = beginTaskDraftSend(key)!;
  appendTaskDraftText(key, "late words");
  addTaskDraftFiles(key, [next]);
  expect(beginTaskDraftSend(key)).toBeNull();
  clearTaskDraft(key, submitted);

  const remaining = beginTaskDraftSend(key)!;
  expect(remaining.text).toBe("late words");
  expect(remaining.files).toEqual([next]);
  expect(remaining.nonce).not.toBe(submitted.nonce);
  clearTaskDraft(key, remaining);
  expect(beginTaskDraftSend(key)).toBeNull();
});

it("retries an unchanged refusal with its nonce, but keeps later input under a new nonce", () => {
  const key = "failure";
  const file = new File(["1"], "one.txt");
  setTaskDraftText(key, "first");
  addTaskDraftFiles(key, [file]);
  const original = beginTaskDraftSend(key)!;
  failTaskDraftSend(key, original, "send as file");
  const retry = beginTaskDraftSend(key)!;
  expect(retry).toEqual(original);

  setTaskDraftText(key, "next");
  failTaskDraftSend(key, retry, null);
  const edited = beginTaskDraftSend(key)!;
  expect(edited.text).toBe("first next");
  expect(edited.files).toEqual([file]);
  expect(edited.nonce).not.toBe(original.nonce);
  clearTaskDraft(key, edited);
});
