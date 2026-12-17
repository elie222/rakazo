import { i18n } from "@lingui/core";
import { beforeAll, expect, it } from "vitest";
import { englishModelRefreshNotice } from "./model-refresh.js";
import { modelRefreshNotice } from "./models/model-provider.js";

beforeAll(() => i18n.activate("en"));

it.each([{ names: [] }, { names: ["Bot A", "Bot $&"] }])(
  "uses the same refresh notice in Exact for %j",
  ({ names }) => {
    expect(englishModelRefreshNotice(names)).toBe(modelRefreshNotice(names));
  },
);
