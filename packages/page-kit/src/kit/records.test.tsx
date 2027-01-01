// @vitest-environment ctrl-dom
import type { PageCollectionField, PageRecord } from "@rakazo/contracts";
import type { ReactElement } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCollection } from "./collection.js";
import { Page } from "./layout.js";
import { RecordBoard, RecordForm, RecordTable } from "./records.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Request = {
  type: string;
  id: string;
  source: string;
  read?: { cursor?: string };
  change?: { kind: string; recordId?: string; values?: Record<string, unknown> };
};
const FIELDS: PageCollectionField[] = [
  { id: "name", name: "Name", type: "text", primary: true, required: true },
  { id: "amount", name: "Amount", type: "number" },
  {
    id: "stage",
    name: "Stage",
    type: "select",
    options: [
      { id: "lead", label: "Lead" },
      { id: "won", label: "Won" },
    ],
  },
  { id: "due", name: "Due", type: "date" },
];
const record = (id: string, values: Record<string, unknown>): PageRecord => ({
  id,
  values,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

let host: HTMLDivElement;
let unmount: (() => void) | undefined;
let posted: Request[];
let counter = 0;

/** A source id of its own per test, since a page's lists live as long as its document. */
function declare(): string {
  const id = `list${++counter}`;
  const globals = globalThis as { __rakazoPageSources?: Record<string, unknown> };
  globals.__rakazoPageSources = { ...globals.__rakazoPageSources, [id]: { collection: true } };
  return id;
}
function render(element: ReactElement) {
  const root = createRoot(host);
  act(() => root.render(<Page title="Test">{element}</Page>));
  unmount = () => act(() => root.unmount());
}
async function send(data: object) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data, source: window }));
  });
}
const answer = (request: Request | undefined, result: object | { error: string }) =>
  send({
    type: "rakazo-page:list-answer",
    id: request?.id,
    ...("error" in result ? { ok: false, ...result } : { ok: true, result }),
  });
const page = (records: PageRecord[], over: object = {}) => ({
  name: "Deals",
  fields: FIELDS,
  records,
  nextCursor: null,
  can: ["create", "update", "delete"],
  ...over,
});
const last = () => posted.at(-1);
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (item) => item.textContent === name || item.getAttribute("aria-label") === name,
  );
const click = (name: string) => act(async () => button(name)?.click());
function type(label: string, value: string) {
  const id = [...document.querySelectorAll("label")].find(
    (item) => item.textContent === label,
  )?.htmlFor;
  const input = document.getElementById(id ?? "") as HTMLInputElement;
  act(() => {
    const proto = input instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(
      new Event(proto === HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
  return input;
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  document.documentElement.setAttribute("data-lists", "");
  posted = [];
  vi.spyOn(window, "postMessage").mockImplementation((message: unknown) => {
    if ((message as Request).type === "rakazo-page:list") posted.push(message as Request);
  });
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  host.remove();
  document.documentElement.removeAttribute("data-lists");
  vi.restoreAllMocks();
});

function Names({ id }: { id: string }) {
  const list = useCollection(id);
  return (
    <p>
      {list.status}: {list.records.map((item) => list.title(item)).join(", ")}
    </p>
  );
}

describe("useCollection", () => {
  it("shows a list only once every batch is in, and reads again when the host says so", async () => {
    render(<Names id={declare()} />);
    expect(posted).toMatchObject([{ read: {} }]);
    await answer(last(), page([record("a", { name: "Acme" })], { nextCursor: "next" }));
    expect(host.textContent).toContain("loading:");
    expect(last()).toMatchObject({ read: { cursor: "next" } });
    await answer(last(), page([record("b", { name: "Globex" })]));
    expect(host.textContent).toContain("ready: Acme, Globex");

    await send({ type: "rakazo-page:lists-changed" });
    await answer(last(), page([record("b", { name: "Globex Inc" })]));
    expect(host.textContent).toContain("ready: Globex Inc");
  });

  it("keeps a saved change when a read that began before it comes back older", async () => {
    const id = declare();
    let list: ReturnType<typeof useCollection> | undefined;
    function Probe() {
      list = useCollection(id);
      return <Names id={id} />;
    }
    render(<Probe />);
    await answer(last(), page([record("a", { name: "Old" })]));
    await send({ type: "rakazo-page:lists-changed" });
    const stale = last();
    const saving = list?.update("a", { name: "New" });
    await answer(last(), { record: record("a", { name: "New" }) });
    await saving;
    await answer(stale, page([record("a", { name: "Old" })]));
    expect(host.textContent).toContain("ready: New");
    // The older answer is dropped and the list read once more.
    expect(last()).toMatchObject({ read: {} });
    expect(last()?.id).not.toBe(stale?.id);
  });

  it("catches up after the whole page stopped listening to changes", async () => {
    const id = declare();
    render(<Names id={id} />);
    await answer(last(), page([record("a", { name: "Old" })]));
    unmount?.();
    posted = [];
    await send({ type: "rakazo-page:lists-changed" });
    expect(posted).toHaveLength(0);
    render(<Names id={id} />);
    await answer(
      posted.find((request) => request.source === id),
      page([record("a", { name: "New" })]),
    );
    expect(host.textContent).toContain("ready: New");
  });

  it("names linked records from the page's own source for that list", async () => {
    const [deals, contacts] = [declare(), declare()];
    function Linked() {
      const list = useCollection(deals);
      return <p>{list.records.map((item) => list.text(item, "contact")).join()}</p>;
    }
    render(<Linked />);
    await answer(
      last(),
      page([record("a", { name: "Acme", contact: ["c1"] })], {
        fields: [...FIELDS, { id: "contact", name: "Contact", type: "relation", source: contacts }],
      }),
    );
    expect(last()?.source).toBe(contacts);
    await answer(last(), page([record("c1", { name: "Dana" })]));
    expect(host.textContent).toContain("Dana");
  });

  it("asks nothing where the host serves no lists", () => {
    document.documentElement.removeAttribute("data-lists");
    const id = declare();
    function Shown() {
      return <RecordTable list={useCollection(id)} />;
    }
    render(<Shown />);
    expect(posted).toEqual([]);
    expect(host.textContent).toContain("Open this page in Rakazo to see this list.");
  });
});

describe("record components", () => {
  function App({ id }: { id: string }) {
    const list = useCollection(id);
    return (
      <>
        <RecordForm list={list} fields={["name", "amount"]} defaults={{ stage: "lead" }} />
        <RecordTable list={list} add={false} />
        <RecordBoard list={list} fields={["amount"]} add={false} />
      </>
    );
  }

  it("adds a record on Enter with its defaults, and says why one was refused", async () => {
    render(<App id={declare()} />);
    await answer(last(), page([]));
    type("Amount", "12.5");
    const name = type("Name", "Acme");
    await act(async () => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(last()?.change).toMatchObject({
      kind: "create",
      values: { name: "Acme", amount: "12.5", stage: "lead" },
    });
    await answer(last(), { error: '"Amount" must be a number' });
    expect(host.querySelector("[role=alert]")?.textContent).toBe('"Amount" must be a number');
    expect(name.value).toBe("Acme");
    await click("Add");
    await answer(last(), { record: record("a", { name: "Acme", amount: 12.5, stage: "lead" }) });
    expect(name.value).toBe("");
    expect(host.querySelector(".rk-table")?.textContent).toContain("Acme12.5Lead");
  });

  it("keeps newer records first when undoing a deletion", async () => {
    render(<App id={declare()} />);
    const newer = { ...record("b", { name: "New" }), createdAt: "2026-02-01T00:00:00.000Z" };
    const older = record("a", { name: "Old" });
    await answer(last(), page([newer, older]));
    act(() => host.querySelector<HTMLElement>("tbody tr:last-child")?.click());
    await click("Delete");
    expect(last()?.change).toEqual({ kind: "delete", recordId: "a" });
    await answer(last(), { record: null });
    await click("Undo");
    await answer(last(), { record: older });
    expect(host.querySelector("tbody tr")?.textContent).toContain("New");
  });

  it("shows a timestamp on the reader's day and a plain date as written", async () => {
    vi.stubEnv("TZ", "America/New_York");
    render(<App id={declare()} />);
    await answer(
      last(),
      page([
        record("a", { name: "Acme", due: "2025-03-01T02:00:00Z" }),
        record("b", { name: "Bolt", due: "2025-03-01" }),
      ]),
    );
    const rows = [...host.querySelectorAll("tbody tr")].map((row) => row.textContent);
    expect(rows[0]).toContain("Feb 28, 2025");
    expect(rows[1]).toContain("Mar 1, 2025");

    const due = [...host.querySelectorAll<HTMLElement>("thead button")].find((button) =>
      button.textContent?.includes("Due"),
    );
    act(() => due?.click());
    expect(host.querySelector("tbody tr")?.textContent).toContain("Acme");
    act(() => host.querySelector<HTMLElement>("tbody tr")?.click());
    expect(document.querySelector<HTMLInputElement>("dialog input[type=date]")?.value).toBe(
      "2025-02-28",
    );
  });

  it("opens a row, saves only what changed, and brings back what was deleted", async () => {
    render(<App id={declare()} />);
    await answer(
      last(),
      page([record("a", { name: "Acme", amount: 5, stage: "lead", due: "2025-03-01" })]),
    );
    expect(host.querySelector("table")?.textContent).toContain("Mar 1, 2025");
    act(() => host.querySelector<HTMLElement>("tbody tr")?.click());
    const dialog = document.querySelector("dialog");
    const stage = [...(dialog?.querySelectorAll("select") ?? [])][0] as HTMLSelectElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        stage,
        "won",
      );
      stage.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Save");
    expect(last()?.change).toEqual({ kind: "update", recordId: "a", values: { stage: "won" } });
    await answer(last(), { record: record("a", { name: "Acme", amount: 5, stage: "won" }) });
    expect(document.querySelector("dialog")).toBeNull();

    act(() => host.querySelector<HTMLElement>("tbody tr")?.click());
    await click("Delete");
    await answer(last(), { record: null });
    expect(host.querySelector("table")).toBeNull();
    await click("Undo");
    expect(last()?.change).toEqual({ kind: "restore", recordId: "a" });
    await answer(last(), { record: record("a", { name: "Acme", amount: 5, stage: "won" }) });
    expect(host.querySelector("table")?.textContent).toContain("Acme");
    expect(host.querySelector(".rk-undo")).toBeNull();
  });

  it("does not bring back a rejected edit when the next edit also fails", async () => {
    render(<App id={declare()} />);
    const fields = [{ id: "done", name: "Done", type: "boolean" }, ...FIELDS];
    await answer(last(), page([record("a", { name: "Item", done: false })], { fields }));
    const box = host.querySelector<HTMLInputElement>("tbody input[type=checkbox]")!;
    await act(async () => box.click());
    const first = last();
    await act(async () => box.click());
    const second = last();
    expect(first?.change?.values).toEqual({ done: true });
    expect(second?.change?.values).toEqual({ done: false });
    await answer(first, { error: "failed" });
    await answer(second, { error: "failed" });
    expect(box.checked).toBe(false);
  });

  it("ticks a yes or no in place at once, and takes it back when that was refused", async () => {
    render(<App id={declare()} />);
    const fields = [{ id: "done", name: "Done", type: "boolean" }, ...FIELDS];
    await answer(last(), page([record("a", { name: "Acme" })], { fields }));
    const box = host.querySelector<HTMLInputElement>("tbody input[type=checkbox]");
    await act(async () => box?.click());
    expect(last()?.change).toEqual({ kind: "update", recordId: "a", values: { done: true } });
    expect(box?.checked).toBe(true);
    expect(box?.closest("button")).toBeNull();
    expect(host.querySelector(".rk-open")?.textContent).toBe("Acme");
    expect(document.querySelector("dialog")).toBeNull();
    await answer(last(), { error: "failed" });
    expect(box?.checked).toBe(false);
    expect(host.querySelector("tbody [role=alert]")).not.toBeNull();
  });

  it.each(["table", "board"])(
    "keeps the next %s dialog open when a dismissed save finishes",
    async (kind) => {
      function List({ id }: { id: string }) {
        const list = useCollection(id);
        return kind === "table" ? <RecordTable list={list} /> : <RecordBoard list={list} />;
      }
      render(<List id={declare()} />);
      await answer(
        last(),
        page([
          record("a", { name: "First", stage: "lead" }),
          record("b", { name: "Second", stage: "lead" }),
        ]),
      );
      const open = (index: number) =>
        act(() =>
          host
            .querySelectorAll<HTMLElement>(kind === "table" ? "tbody tr" : ".rk-board-card")
            [index]!.click(),
        );
      open(0);
      type("Name", "Updated");
      await click("Save");
      const pending = last();
      await click("Close");
      open(1);
      const next = type("Name", "Unsent");
      await answer(pending, { record: record("a", { name: "Updated", stage: "lead" }) });
      expect(next.isConnected).toBe(true);
      expect(next.value).toBe("Unsent");
    },
  );

  it("starts a record added under a filtered table with that table's values", async () => {
    const id = declare();
    function Won() {
      return <RecordTable list={useCollection(id)} records={[]} defaults={{ stage: "won" }} />;
    }
    render(<Won />);
    await answer(last(), page([]));
    await click("Add");
    const add = [...document.querySelectorAll<HTMLElement>("dialog button")].at(-1);
    await act(async () => add?.click());
    expect(last()?.change).toMatchObject({ kind: "create", values: { stage: "won" } });
  });

  it("moves a dropped card to its new column", async () => {
    render(<App id={declare()} />);
    await answer(last(), page([record("a", { name: "Acme", stage: "lead" })]));
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.assign(drop, { dataTransfer: { getData: () => "a" } });
    await act(async () => {
      host.querySelectorAll(".rk-board-column")[1]?.dispatchEvent(drop);
    });
    expect(last()?.change).toEqual({ kind: "update", recordId: "a", values: { stage: "won" } });
  });

  it("does not move a failed tick to another row after a list refresh", async () => {
    function List({ id }: { id: string }) {
      return <RecordTable list={useCollection(id)} />;
    }
    render(<List id={declare()} />);
    const fields = [...FIELDS, { id: "done", name: "Done", type: "boolean" }];
    const first = record("a", { name: "First" });
    await answer(last(), page([first], { fields }));
    await act(async () => host.querySelector<HTMLInputElement>("tbody input")!.click());
    await answer(last(), { error: "failed" });
    expect(host.querySelector("tbody [role=alert]")).not.toBeNull();
    await send({ type: "rakazo-page:lists-changed" });
    await answer(last(), page([record("b", { name: "Second" }), first], { fields }));
    expect(host.querySelector("tbody tr:first-child [role=alert]")).toBeNull();
  });

  it("finds rows of a long table by what they show", async () => {
    function Deals({ id }: { id: string }) {
      return <RecordTable list={useCollection(id)} format={{ amount: (value) => `$${value}` }} />;
    }
    render(<Deals id={declare()} />);
    const many = Array.from({ length: 20 }, (_, n) =>
      record(`r${n}`, { name: `Deal ${n}`, amount: 100 + n, stage: n === 7 ? "won" : "lead" }),
    );
    await answer(last(), page(many));
    const filter = host.querySelector<HTMLInputElement>("input[type=search]")!;
    const rowsFor = (text: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          filter,
          text,
        );
        filter.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return [...host.querySelectorAll("tbody tr")].map((row) => row.textContent);
    };
    expect(rowsFor("deal 12")).toEqual(["Deal 12$112Lead"]);
    expect(rowsFor("won")).toEqual(["Deal 7$107Won"]);
    expect(rowsFor("$119")).toEqual(["Deal 19$119Lead"]);
  });

  it("does not take focus back from another input after creating a record", async () => {
    function List({ id }: { id: string }) {
      return (
        <>
          <RecordForm list={useCollection(id)} />
          <input aria-label="Search" />
        </>
      );
    }
    render(<List id={declare()} />);
    await answer(last(), page([]));
    const name = type("Name", "First");
    name.focus();
    await act(async () => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search"]')!;
    search.focus();
    await answer(last(), { record: record("a", { name: "First" }) });
    expect(document.activeElement).toBe(search);
  });

  it("keeps what is typed while a record is being saved", async () => {
    render(<App id={declare()} />);
    await answer(last(), page([]));
    type("Amount", "5");
    const name = type("Name", "Acme");
    await click("Add");
    type("Name", "Globex");
    await answer(last(), { record: record("a", { name: "Acme", amount: 5, stage: "lead" }) });
    expect(name.value).toBe("Globex");
    await click("Add");
    expect(last()?.change?.values).toEqual({ name: "Globex", stage: "lead" });
  });

  it("reaches every card of a long column", async () => {
    render(<App id={declare()} />);
    const many = Array.from({ length: 150 }, (_, n) =>
      record(`r${n}`, { name: `Deal ${n}`, stage: "lead" }),
    );
    await answer(last(), page(many));
    const cards = () => host.querySelectorAll(".rk-board-card").length;
    expect(cards()).toBe(100);
    act(() =>
      [...host.querySelectorAll<HTMLElement>(".rk-board-column button")]
        .find((item) => item.textContent === "Show more")
        ?.click(),
    );
    expect(cards()).toBe(150);
  });

  it.each([0, 8100])("offers another Undo after a restore fails after %i ms", async (delay) => {
    function List({ id }: { id: string }) {
      return <RecordTable list={useCollection(id)} />;
    }
    vi.useFakeTimers();
    try {
      render(<List id={declare()} />);
      await answer(last(), page([record("a", { name: "First" })]));
      act(() => host.querySelector<HTMLElement>("tbody tr")!.click());
      await click("Delete");
      await answer(last(), { record: null });
      await click("Undo");
      const restore = last();
      await act(async () => {
        vi.advanceTimersByTime(delay);
      });
      await answer(restore, { error: "failed" });
      expect(button("Undo")?.disabled).toBe(false);
      await click("Undo");
      expect(last()).not.toBe(restore);
      expect(last()?.change).toEqual({ kind: "restore", recordId: "a" });
      await answer(last(), { record: record("a", { name: "First" }) });
      expect(button("Undo")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes any text for choices without options, however long the text gets", async () => {
    function Form({ id }: { id: string }) {
      return <RecordForm list={useCollection(id)} />;
    }
    render(<Form id={declare()} />);
    const fields: PageCollectionField[] = [
      { id: "name", name: "Name", type: "text", primary: true },
      { id: "source", name: "Source", type: "select" },
      { id: "tags", name: "Tags", type: "multi_select" },
    ];
    await answer(last(), page([], { fields }));
    const name = type("Name", "A".repeat(60));
    expect(name.isConnected).toBe(true);
    type("Source", "Referral");
    type("Tags", "new, big");
    await click("Add");
    expect(last()?.change?.values).toEqual({
      name: "A".repeat(60),
      source: "Referral",
      tags: ["new", " big"],
    });
  });

  it("does not submit a previous record's draft to a newly selected record", async () => {
    function Editor({ id }: { id: string }) {
      const list = useCollection(id);
      const [index, select] = useState(0);
      return (
        <>
          <button type="button" onClick={() => select(1)}>
            Next
          </button>
          <RecordForm list={list} record={list.records[index]} />
        </>
      );
    }
    render(<Editor id={declare()} />);
    await answer(last(), page([record("a", { name: "First" }), record("b", { name: "Second" })]));
    type("Name", "Unsent");
    await click("Next");
    type("Amount", "3");
    await click("Save");
    expect(last()?.change).toEqual({ kind: "update", recordId: "b", values: { amount: "3" } });
  });

  it("only shows records to a reader who may not change them", async () => {
    render(<App id={declare()} />);
    await answer(last(), page([record("a", { name: "Acme", amount: 5 })], { can: [] }));
    expect(host.querySelector(".rk-form")).toBeNull();
    act(() => host.querySelector<HTMLElement>("tbody tr")?.click());
    expect(document.querySelector("dialog")?.textContent).toContain("Amount5");
    expect(document.querySelector("dialog input")).toBeNull();
    expect(button("Delete")).toBeUndefined();
  });
});

it("keeps the editor open for changes typed after Save", async () => {
  function List({ id }: { id: string }) {
    return <RecordTable list={useCollection(id)} />;
  }
  render(<List id={declare()} />);
  await answer(last(), page([record("a", { name: "First" })]));
  act(() => host.querySelector<HTMLElement>("tbody tr")!.click());
  type("Name", "Second");
  await click("Save");
  const name = type("Name", "Third");
  await answer(last(), { record: record("a", { name: "Second" }) });
  expect(name.isConnected).toBe(true);
  expect(name.value).toBe("Third");
  await click("Save");
  expect(last()?.change).toEqual({ kind: "update", recordId: "a", values: { name: "Third" } });
  await answer(last(), { record: record("a", { name: "Third" }) });
  expect(document.querySelector("dialog")).toBeNull();
});
