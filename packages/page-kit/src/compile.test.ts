import { createContext, runInContext } from "node:vm";
import {
  PAGE_LIBRARIES,
  PAGE_RUNTIME_PATH,
  pageLibraryPath,
  pageScriptPaths,
} from "@rakazo/core/page-viewer";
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
import { buildPageLibrary } from "./runtime-build.js";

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

describe("page libraries", () => {
  it("asks for the libraries a page imports, not ones its text mentions", () => {
    const paths = (imports: string) =>
      pageScriptPaths(pageViewerCode(`${imports}\nexport default () => "import d3 from 'd3'";`));
    expect(paths("import React from 'react';")).toEqual([PAGE_RUNTIME_PATH]);
    expect(paths("import * as THREE from 'three';\nimport { scaleLinear } from \"d3\";")).toEqual([
      pageLibraryPath("d3"),
      pageLibraryPath("three"),
      PAGE_RUNTIME_PATH,
    ]);
  });

  it("builds libraries that run in a browser whose policy refuses code made from text", async () => {
    const viewer = createContext({}, { codeGeneration: { strings: false, wasm: false } });
    for (const name of PAGE_LIBRARIES) runInContext(await buildPageLibrary(name), viewer);
    const result = runInContext(
      `const { d3, three } = RakazoPageLibraries;
      const rows = d3.csvParse("x,y\\n1,2\\n,4\\n5", (row) => (row.x ? { x: +row.x, y: row.y } : null));
      JSON.stringify({
        rows,
        columns: rows.columns,
        tsv: d3.tsvParse("a\\tb\\n1\\t2", null),
        custom: d3.dsvFormat(";").parse("a;b\\n1;2"),
        empty: d3.csvParse(""),
        length: new three.Vector3(3, 4, 0).length(),
      })`,
      viewer,
    );
    expect(JSON.parse(result)).toEqual({
      rows: [
        { x: 1, y: "2" },
        { x: 5, y: "" },
      ],
      columns: ["x", "y"],
      tsv: [{ a: "1", b: "2" }],
      custom: [{ a: "1", b: "2" }],
      empty: [],
      length: 5,
    });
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

  it.each([
    ["\n", 0],
    [" ", 0],
    ["\n", 2],
    [" ", 2],
  ])("replaces only the data and its date after %j at indent %i", (gap, indent) => {
    const page = (sources: object) =>
      `/* page-sources${gap}${JSON.stringify(sources, null, indent)}\n*/\n${layout}`;
    const other = { snapshot: [1, 2], asOf: "2026-01-02" };
    const sales = { value: "old", snapshot: "older", asOf: "2026-01-02", live };
    const next = replaceSourceData(
      page({ sales, count: 43, other }),
      { sales: "$& **/*.ts", count: 44 },
      asOf,
    );
    const refreshed = {
      sales: { snapshot: "$& **/*.ts", asOf, live },
      count: { snapshot: 44, asOf },
    };
    expect(next).toBe(page({ ...refreshed, other }).replace("**/*.ts", "**\\/*.ts"));
    expect(pageLiveBindings(next)).toEqual({ sales: live });
  });

  it.each(["missing", "constructor", "__proto__"])("refuses undeclared source %s", (id) => {
    const data = JSON.parse(`{"${id}":1}`);
    const declared = `/* page-sources\n{"sales":{"snapshot":1}}\n*/\n${layout}`;
    expect(() => replaceSourceData(declared, data, asOf)).toThrow(`no source "${id}"`);
    expect(() => replaceSourceData(layout, data, asOf)).toThrow(`no source "${id}"`);
  });
});
