import { afterEach, describe, expect, it } from "vitest";
import {
  declaredSources,
  pageCollectionBindings,
  pageLiveBindings,
  pageViewerCode,
  pageWidget,
  replaceSourceData,
  widgetValues,
} from "./compile.js";

/** Runs viewer code the way the runtime's factory does, with only `exports` and `require`. */
function run(code: string) {
  const exports: { default?: () => unknown } = {};
  new Function("exports", "require", "React", code)(exports, () => ({}), {
    createElement: (type: unknown, props: unknown) => ({ type, props }),
  });
  return exports;
}

const sources = (globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources;
afterEach(() => {
  (globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources = sources;
});

describe("pageViewerCode", () => {
  it("declares the page's sources before it runs, keeping its line numbers and strict mode", () => {
    const code = pageViewerCode(
      '/* page-sources\n{"sales":{"rows":[1,2]}}\n*/\nexport default function App() {\n  undeclared = 1;\n}\n',
    );
    const exports = run(code);
    expect((globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources).toEqual({
      sales: { rows: [1, 2] },
    });
    // Strict like the source's own module code: the stray assignment throws, from line 5.
    expect(() => exports.default!()).toThrow(ReferenceError);
    expect(code.split("\n")[4]).toContain("undeclared = 1");
  });

  it("reads live bindings from the stored source and leaves only the interval to the viewer", () => {
    const source =
      '/* page-sources\n{"a":{"snapshot":1,"live":{"tool":"x.read","args":{"k":1},"refreshSeconds":60}},"b":{"snapshot":2}}\n*/\nexport default 1;';
    expect(pageLiveBindings(source)).toEqual({
      a: { tool: "x.read", args: { k: 1 }, refreshSeconds: 60 },
    });
    expect(pageLiveBindings("export default 1;")).toEqual({});
    run(pageViewerCode(source));
    expect((globalThis as { __rakazoPageSources?: unknown }).__rakazoPageSources).toEqual({
      a: { snapshot: 1, live: { refreshSeconds: 60 } },
      b: { snapshot: 2 },
    });
  });

  it("turns a page it cannot run into code that throws the reason", () => {
    const badSources = pageViewerCode("/* page-sources\n{oops}\n*/\nexport default 1;");
    const badSyntax = pageViewerCode("export default function App( {");
    expect(() => run(badSources)).toThrow(
      "The page-sources comment at the top of the page is not valid JSON.",
    );
    expect(() => run(badSyntax)).toThrow(/Unexpected token/);
  });
});

describe("page widgets", () => {
  const sales = {
    snapshot: { rows: [{ total: 0, note: "internal" }] },
    widget: {
      layout: "metrics",
      fields: [
        { label: "Month", path: ["rows", "0", "total"] },
        { label: "Missing", path: ["constructor"] },
        { label: "Object", path: ["rows", "0"] },
      ],
    },
    live: { tool: "read_sales", args: { region: "north" } },
  };
  const declare = (sources: object) => `/* page-sources\n${JSON.stringify(sources)}\n*/`;
  it("uses the same bounded projection for a saved snapshot and a fresh reading", () => {
    const source = declare({ sales });
    const widget = pageWidget(source)!;
    expect(widgetValues(widget, widget.snapshot).map((item) => item.value)).toEqual([
      "0",
      "—",
      "—",
    ]);
    expect(widgetValues(widget, { rows: [{ total: 43 }] })[0]).toEqual({
      label: "Month",
      value: "43",
    });
    expect(declaredSources(source)).not.toContain("north");
    expect(declaredSources(source)).not.toContain("read_sales");
  });
  it("rejects ambiguous widget definitions before saving the page", () => {
    expect(() => declaredSources(declare({ sales, another: sales }))).toThrow(/Only one/);
  });
});

describe("page lists", () => {
  const lists = { deals: { collection: "list-secret-id", fields: ["title"], allow: ["create"] } };
  it.each([" ", "\n"])(
    "reads them declared after %j and shows the page only their names",
    (gap) => {
      const source = `/* page-sources${gap}${JSON.stringify(lists)} */\nexport default 1;`;
      expect(pageCollectionBindings(source)).toEqual(lists);
      const code = pageViewerCode(source);
      expect(code).toContain('"deals":{"collection":true}');
      expect(code).not.toContain("list-secret-id");
    },
  );
  it("refuses a declaration it does not understand", () => {
    const source = `/* page-sources {"deals":{"collection":"a","allow":["drop"]}} */`;
    expect(() => pageCollectionBindings(source)).toThrow('Source "deals"');
  });
});

describe("replaceSourceData", () => {
  const layout = 'export default function App() {\n  return <Page title="Sales" />;\n}\n';
  const asOf = "2026-11-02T09:00:00.000Z";
  const live = { tool: "x.read", args: { k: 1 }, refreshSeconds: 60 };

  it.each(["\n", " "])("replaces only the data and its date when declared after %j", (gap) => {
    const count = 43;
    const other = { snapshot: 2, asOf: "2026-01-02" };
    const sales = { value: "old", snapshot: "older", asOf: "2026-01-02", live };
    const next = replaceSourceData(
      `/* page-sources${gap}${JSON.stringify({ sales, count, other }, null, 2)} */\n${layout}`,
      { sales: "$& **/*.ts", count: 44 },
      asOf,
    );
    expect(next.endsWith(`*/\n${layout}`)).toBe(true);
    expect(pageLiveBindings(next)).toEqual({ sales: live });
    const { live: _live, ...shown } = JSON.parse(declaredSources(next).slice(31, -1)).sales;
    expect(shown).toEqual({ snapshot: "$& **/*.ts", asOf });
    expect(next).toContain(`"count":{"snapshot":44,"asOf":"${asOf}"}`);
    expect(next).toContain(`"other":${JSON.stringify(other)}`);
  });

  it.each(["missing", "constructor", "__proto__"])("refuses undeclared source %s", (id) => {
    const data = JSON.parse(`{"${id}":1}`);
    const declared = `/* page-sources\n{"sales":{"snapshot":1}}\n*/\n${layout}`;
    expect(() => replaceSourceData(declared, data, asOf)).toThrow(`no source "${id}"`);
    expect(() => replaceSourceData(layout, data, asOf)).toThrow(`no source "${id}"`);
  });
});
