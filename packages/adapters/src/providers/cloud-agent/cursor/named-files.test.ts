import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { expect, it } from "vitest";
import { namedFiles } from "./named-files.js";

const list = (...paths: string[]) => paths.map((path) => ({ path: `artifacts/${path}` }));

const listed = [
  "a.png",
  "a&b.png",
  "after fix.png",
  "after_fix.png",
  "demo.mp4",
  "demo.mp4.png",
  "summary",
  "Übersicht.png".normalize("NFD"),
  "мой.png",
  "登录页面.png",
  "desktop/home.png",
  "mobile/home.png",
  "screens/my shot.png",
  "screens/wide.png",
  "login page(new).png",
  "a+b.png",
  "C#.png",
  "100%.png",
];

it.each([
  ["All done.", []],
  ["Here is the summary", []],
  ["Saved **a.png**.", ["a.png"]],
  ["See /opt/cursor/artifacts/a.png", ["a.png"]],
  ["See https://files.example.test/artifacts/a.png?x=1", ["a.png"]],
  ["See artifacts/screens/wide.png", ["screens/wide.png"]],
  ["保存为demo.mp4", ["demo.mp4"]],
  ["请查看登录页面.png。", ["登录页面.png"]],
  ["録画はdemo.mp4です", ["demo.mp4"]],
  ["녹화본demo.mp4를 확인하세요", ["demo.mp4"]],
  ["انظر a.png وdemo.mp4", ["a.png", "demo.mp4"]],
  ["Open `screens/wide.png`", ["screens/wide.png"]],
  ["Phone: mobile/home.png", ["mobile/home.png"]],
  ["[demo](./demo.mp4)", ["demo.mp4"]],
  ["[demo](../demo.mp4) and ../../a.png", ["a.png", "demo.mp4"]],
  ["[demo](../artifacts/demo.mp4)", ["demo.mp4"]],
  ["![](after%20fix.png)", ["after fix.png"]],
  ["![](screens/my%20shot.png)", ["screens/my shot.png"]],
  ["![](%E7%99%BB%E5%BD%95%E9%A1%B5%E9%9D%A2.png)", ["登录页面.png"]],
  ["Siehe Übersicht.png".normalize("NFC"), ["Übersicht.png".normalize("NFD")]],
  ["_demo.mp4_", ["demo.mp4"]],
  ["after\\_fix.png", ["after_fix.png"]],
  ["<img alt='a&amp;b.png'>", ["a&b.png"]],
  ["demo.mp4.png", ["demo.mp4.png"]],
  ["/opt/cursor/artifacts/demo.mp4.png", ["demo.mp4.png"]],
  ["data.png, a.png.bak, my-a.png and немой.png", ["a.png", "мой.png"]],
  ["src/a.png, src/../a.png and src./a.png", ["a.png"]],
  ["Die demo.mp4-Datei zeigt es.", ["demo.mp4"]],
  ["Compare a.png/demo.mp4 and a.png-demo.mp4", ["a.png", "demo.mp4"]],
  ["https://files.example.test/?path=%2Fopt%2Fcursor%2Fartifacts%2Fdemo.mp4", ["demo.mp4"]],
  ["ເບິ່ງdemo.mp4ນີ້", ["demo.mp4"]],
  [
    "![](login%20page%28new%29.png) and a%2Bb.png and C%23.png",
    ["login page(new).png", "a+b.png", "C#.png"],
  ],
  ["C:\\out\\demo.mp4", ["demo.mp4"]],
  ["See DEMO.MP4", ["demo.mp4"]],
  ["See artifacts/demo and `a`", ["a.png", "demo.mp4"]],
  ["It is in `summary`", ["summary"]],
  ["Here is a demo of the home page", []],
  ["100%.png and 100%25.png", ["100%.png"]],
])("reads the files named by %j", (report, expected) => {
  expect(namedFiles(report, list(...listed))).toEqual(list(...expected));
});

it("does not choose between files that share a name, unless a path does", () => {
  const files = list("one/a.png", "two/a.png");
  expect(namedFiles("See a.png and a.png", files)).toEqual([{ ...files[0], ambiguous: true }]);
  expect(namedFiles("See a.png at artifacts/two/a.png", files)).toEqual([files[1]]);
  expect(namedFiles("See a.png at two/a.png", files)).toEqual([files[1]]);
});

it("shows both files whose names differ only in letter case", () => {
  const files = list("A.png", "a.png");
  expect(namedFiles("See a.png", files)).toEqual(files);
});

it("reads a crafted report in linear time, or says it cannot", () => {
  const files = list("a.png");
  const many = list(
    ...Array.from({ length: 20_000 }, (_, index) => `${"a/".repeat(10)}${index}.png`),
  );
  const deep = list("a/".repeat(500_000));
  for (const report of ["xa.png".repeat(170_000), "%a.png\\".repeat(140_000)])
    expectLinearTime(() => expect(namedFiles(report, files)).toEqual(files));
  const accents = `a${"\u0301\u0316".repeat(200_000)}`;
  expectLinearTime(() => expect(namedFiles(accents, files)).toEqual([]));
  expectLinearTime(() => expect(namedFiles("a/".repeat(500_000), many)).toBeUndefined());
  expectLinearTime(() => expect(namedFiles("See a.png", deep)).toBeUndefined());
});
