// The Exact client draws with the product's tokens: `apps/exact/app.forma` (generated from
// `@rakazo/ui-tokens`) names its corner radii, control heights and colours, and `iconRoles` its
// icons. A screen that writes one of those values by hand drifts from the other clients unseen,
// so this fails on it without needing a screenshot.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const exact = path.join(root, "apps/exact");

// The token values are read from their source text: this check lives in the root package, which
// imports no workspace package.
const tokenSource = (file) => readFileSync(path.join(root, "packages/ui-tokens/src", file), "utf8");
const layout = tokenSource("layout.ts");
function numbers(name) {
  const body = new RegExp(`export const ${name} = \\{([^}]*)\\}`).exec(layout)?.[1];
  assert.ok(body, `packages/ui-tokens/src/layout.ts has no ${name}`);
  return Object.fromEntries(
    [...body.matchAll(/(\w+): (\d+)/g)].map(([, key, px]) => [key, Number(px)]),
  );
}
const controlHeight = numbers("controlHeight");
const rowHeight = numbers("rowHeight");
const radius = numbers("radius");
const touchTarget = Number(/export const touchTarget = (\d+)/.exec(layout)?.[1]);
const symbolRoles = new Set(
  [...tokenSource("icons.ts").matchAll(/\bexact: "([^"]+)"/g)].map(([, role]) => role),
);

/** Values a token covers that one element writes on purpose: its file, and a snippet only it has. */
const ALLOWED = [
  // The app icon's corners belong to its artwork, not to a surface.
  [
    "src/auth/sign-in.contract",
    'image "assets/logo.png" alt="" width=72 height=72 border-radius=18',
  ],
  // A member's avatar, sized as the avatar, not as a control.
  ["src/ui/person.contract", 'box width=36 height=36 border-radius="radius.full"'],
  // The Settings window's own title row, as tall as the window's title bar rather than a list row.
  ["src/settings/settings.contract", 'row height=52 flex-shrink=0 padding="0 32px"'],
];

const ELEMENTS = new Set(["box", "button", "column", "input", "link", "row", "select", "textarea"]);

const LENGTHS = {
  control: { ...controlHeight, touch: touchTarget },
  row: rowHeight,
  radius,
};

/** A token's name by the value it holds, the first name where two hold one value. */
function byValue(prefix) {
  const names = new Map();
  for (const [name, px] of Object.entries(LENGTHS[prefix])) {
    if (!names.has(String(px))) names.set(String(px), `${prefix}.${name}`);
  }
  return names;
}

function contractFiles() {
  const files = ["app.contract"];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(exact, dir), { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".contract")) files.push(file);
    }
  };
  walk("src");
  return files;
}

/** Each hand-written token value or unknown icon in `text`, as `line: problem`. */
function findDrift(file, text) {
  const radii = byValue("radius");
  const heights = new Map([...byValue("row"), ...byValue("control")]);
  const allowed = ALLOWED.filter(([at]) => at === file).map(([, snippet]) => snippet);
  const problems = [];
  let element = "";
  text.split("\n").forEach((line, index) => {
    const at = `${file}:${index + 1}`;
    if (allowed.some((snippet) => line.includes(snippet))) return;
    const code = line.replace(/^\s*\/\/.*$/, "");
    const first = code.trim().split(/\s/)[0] ?? "";
    if (first && !first.includes("=") && !first.startsWith(":")) element = first;
    for (const [, px] of code.matchAll(/(?<![\w-])border-radius=(\d+)(?![\w.])/g)) {
      if (radii.has(px)) {
        problems.push(`${at}: write border-radius="${radii.get(px)}", not ${px}`);
      }
    }
    if (ELEMENTS.has(element)) {
      for (const [, , px] of code.matchAll(/(?<![\w-])(min-)?height=(\d+)(?=\s|$)/g)) {
        if (heights.has(px)) {
          problems.push(`${at}: write the height token "${heights.get(px)}", not ${px}`);
        }
      }
    }
    for (const [colour] of code.matchAll(/"#[0-9a-f]{3,8}"|\b(?:rgba?|hsla?)\(/gi)) {
      problems.push(`${at}: name a colour token from app.forma, not ${colour}`);
    }
    for (const [, role] of code.matchAll(/"symbol:([^"]+)"/g)) {
      if (!symbolRoles.has(role)) {
        problems.push(
          `${at}: symbol:${role} is no icon role's; add it to iconRoles in packages/ui-tokens/src/icons.ts`,
        );
      }
    }
  });
  return problems;
}

if (existsSync(path.join(exact, "app.forma"))) {
  test("Exact screens use the shared radius, control height, colour and icon tokens", () => {
    const problems = contractFiles().flatMap((file) =>
      findDrift(file, readFileSync(path.join(exact, file), "utf8")),
    );
    assert.deepEqual(
      problems,
      [],
      `Use the tokens in apps/exact/app.forma:\n${problems.join("\n")}`,
    );
  });

  test("app.forma and the drawn icons hold the current @rakazo/ui-tokens", () => {
    const run = spawnSync(
      process.execPath,
      [path.join(exact, "tools/sync-tokens.mjs"), "--check"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(run.status, 0, run.stderr);
  });
}

test("a hand-written radius, height, colour or icon is caught", () => {
  const screen = [
    '  column border-radius=14 background-color="#ff0000"',
    "    button min-height=48",
    '      padding="0 12px" height=28',
    '      image "symbol:sf/paperclip"',
    "  rect height=24",
    '  SmallButton(height=28, label="Wake")',
    "  row min-height=40",
  ].join("\n");
  assert.deepEqual(
    findDrift("src/example.contract", screen).map((problem) => problem.split(": ")[0]),
    [
      "src/example.contract:1",
      "src/example.contract:1",
      "src/example.contract:2",
      "src/example.contract:3",
      "src/example.contract:4",
      "src/example.contract:7",
    ],
  );
});

test("an allowed literal is allowed only on its own element", () => {
  const screen = [
    '            image "assets/logo.png" alt="" width=72 height=72 border-radius=18 align-self="center"',
    "          column border-radius=18",
  ].join("\n");
  assert.deepEqual(
    findDrift("src/auth/sign-in.contract", screen).map((problem) => problem.split(": ")[0]),
    ["src/auth/sign-in.contract:2"],
  );
});
