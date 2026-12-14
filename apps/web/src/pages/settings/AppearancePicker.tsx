import { ToggleGroup, ToggleGroupItem } from "@autobots/ui-web";
import { useLingui } from "@lingui/react/macro";
import { lazy, Suspense } from "react";
import { uiAppearancePreference } from "../../lib/preferences/ui-appearance";
import type { AppearanceItem } from "./AppearanceAgentPilot";

const AppearanceAgentPilot = lazy(() => import("./AppearanceAgentPilot"));

export function AppearancePicker() {
  const { t } = useLingui();
  const value = uiAppearancePreference.use();
  const label = t`Appearance`;
  const items: AppearanceItem[] = [
    { value: "system", label: t`System` },
    { value: "light", label: t`Light` },
    { value: "dark", label: t`Dark` },
  ];

  const picker = (
    <ToggleGroup
      aria-label={label}
      data-testid="ui-appearance-select"
      value={[value]}
      onValueChange={([next]) => {
        const item = items.find((item) => item.value === next);
        if (item) uiAppearancePreference.set(item.value);
      }}
      spacing={1}
      variant="segmented"
      className="grid min-w-0 grid-cols-3"
    >
      {items.map((item) => (
        <ToggleGroupItem
          key={item.value}
          value={item.value}
          data-testid={`ui-appearance-${item.value}`}
        >
          {item.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );

  if (new URLSearchParams(window.location.search).get("ui-sdk-pilot") !== "1") return picker;

  return (
    <Suspense fallback={picker}>
      <AppearanceAgentPilot
        label={label}
        value={value}
        items={items}
        onValueChange={uiAppearancePreference.set}
      >
        {picker}
      </AppearanceAgentPilot>
    </Suspense>
  );
}
