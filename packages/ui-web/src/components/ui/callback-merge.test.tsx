import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Button } from "./button.js";
import { Tabs, TabsList, TabsTrigger } from "./tabs.js";

it("merges disabled button classes with the chosen size", () => {
  const html = renderToStaticMarkup(
    <Button disabled size="sm" className={(state) => (state.disabled ? "h-12" : undefined)} />,
  );
  expect(html).toContain("h-12");
  expect(html).not.toContain("h-7");
});

it("applies classes only to the active tab", () => {
  const html = renderToStaticMarkup(
    <Tabs value="second">
      <TabsList>
        {["first", "second"].map((value) => (
          <TabsTrigger
            key={value}
            value={value}
            className={(state) => (state.active ? "selected-tab" : undefined)}
          >
            {value}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>,
  );
  expect(html.match(/selected-tab/g)).toHaveLength(1);
  expect(html.indexOf("selected-tab")).toBeGreaterThan(html.indexOf(">first<"));
});
