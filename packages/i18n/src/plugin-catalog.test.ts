import { i18n } from "@lingui/core";
import { PLUGIN_CATEGORIES } from "@rakazo/core";
import { expect, it } from "vitest";
import { pluginCategoryLabel } from "./plugin-catalog";

it("names every plugin category and passes unknown names through", () => {
  i18n.activate("en");
  expect(pluginCategoryLabel("sales")).toBe("Sales & CRM");
  expect(pluginCategoryLabel("code")).toBe("Developer");
  expect(pluginCategoryLabel("other")).toBe("Other");
  expect(pluginCategoryLabel("unknown")).toBe("unknown");
  for (const name of PLUGIN_CATEGORIES) expect(pluginCategoryLabel(name)).not.toBe(name);
});
