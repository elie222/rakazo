import { CalendarOperation, CalendarResults, isReminderOperation } from "@rakazo/contracts";
import { desktopLocale, t } from "../i18n.js";
import type { MacAppHandler } from "./mac-apps.js";
import {
  accountLabel,
  cut,
  helperFailure,
  ok,
  oneLine,
  previewField,
  UNAVAILABLE,
} from "./mac-apps.js";

const ReminderListInfo = CalendarResults.list_reminders.shape.lists.element;
const ReminderInfo = CalendarResults.list_reminders.shape.reminders.unwrap().element;

const withCut = (entry: unknown, ...keys: string[]) => {
  const fields = (entry ?? {}) as Record<string, unknown>;
  return { ...fields, ...Object.fromEntries(keys.map((key) => [key, cut(fields[key])])) };
};

/** Lists in the Mac's Reminders app. */
export const remindersHandler: MacAppHandler = {
  async prepare(input, { helper, confirm }) {
    const parsed = CalendarOperation.safeParse(input);
    if (!parsed.success) return UNAVAILABLE;
    const operation = parsed.data;
    if (!isReminderOperation(operation)) return { status: "unsupported" };

    const { list } = operation.input;
    if (!list) {
      if (
        !(await confirm({ title: t("Share reminder list names?"), detail: "", action: t("Allow") }))
      )
        return { status: "cancelled" };
    }
    const access = await helper("access");
    if (!access.ok) return helperFailure(access);
    const listed = await helper("lists");
    if (!listed.ok) return helperFailure(listed);
    const lists = (Array.isArray(listed.data) ? listed.data : []).flatMap((entry) => {
      const info = ReminderListInfo.safeParse(withCut(entry, "name", "accountName"));
      return info.success ? [info.data] : [];
    });

    if (!list) {
      return {
        perform: async () => ok({ lists: lists.slice(0, 200), truncated: lists.length > 200 }),
      };
    }
    const info = lists.find(
      (entry) => entry.accountId === list.accountId && entry.listId === list.listId,
    );
    if (!info || !oneLine(info.name)) return UNAVAILABLE;
    const target = { accountId: list.accountId, listId: list.listId };

    if (operation.action === "list_reminders") {
      if (
        !(await confirm({
          title: t("Read reminders?"),
          detail: accountLabel(info),
          action: t("Allow"),
        }))
      )
        return { status: "cancelled" };
      return {
        perform: async () => {
          const reminders = await helper("reminders", { target });
          if (!reminders.ok) return helperFailure(reminders);
          // One reminder the server would refuse must not void the list.
          const fetched = Array.isArray(reminders.data) ? reminders.data : [];
          const items = fetched.flatMap((entry) => {
            const item = ReminderInfo.safeParse(withCut(entry, "title"));
            return item.success ? [item.data] : [];
          });
          return ok({
            lists: [info],
            reminders: items.slice(0, 100),
            truncated: fetched.length > 100,
          });
        },
      };
    }

    if (!info.writable) return { status: "denied" };
    if (operation.action === "create_reminder") {
      const { title, notes, due } = operation.input;
      const when =
        due &&
        new Intl.DateTimeFormat(desktopLocale(), {
          dateStyle: "medium",
          timeStyle: "long",
          timeZone: due.timeZone,
        }).format(new Date(due.at));
      const detail = [
        previewField(title),
        accountLabel(info),
        when,
        due?.timeZone,
        previewField(notes),
      ]
        .filter(Boolean)
        .join("\n");
      if (!(await confirm({ title: t("Add reminder?"), detail, action: t("Add") })))
        return { status: "cancelled" };
      return {
        perform: async () => {
          const saved = await helper("create-reminder", { target, title, notes, due });
          if (!saved.ok) return helperFailure(saved, true);
          return typeof saved.data === "string"
            ? ok({ id: saved.data, list: target })
            : { status: "uncertain" };
        },
      };
    }

    const { reminderId } = operation.input;
    const found = await helper("reminder", { target, id: reminderId });
    if (!found.ok) return helperFailure(found);
    // Only list previews are clipped. EventKit checks the full approved title before saving.
    const reminder = found.data;
    if (
      !reminder ||
      typeof reminder !== "object" ||
      !("id" in reminder) ||
      reminder.id !== reminderId ||
      !("title" in reminder) ||
      typeof reminder.title !== "string" ||
      !oneLine(reminder.title)
    )
      return UNAVAILABLE;
    const { title } = reminder;
    if (
      !(await confirm({
        title: t("Complete reminder?"),
        detail: `${oneLine(title)}\n${accountLabel(info)}`,
        action: t("Complete"),
      }))
    )
      return { status: "cancelled" };
    return {
      perform: async () => {
        const done = await helper("complete-reminder", {
          target,
          id: reminderId,
          title,
        });
        if (!done.ok) return helperFailure(done, true);
        return done.data === reminderId
          ? ok({ id: reminderId, list: target })
          : { status: "uncertain" };
      },
    };
  },
};
