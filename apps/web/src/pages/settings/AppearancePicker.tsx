import { useLingui } from "@lingui/react/macro";
import { ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { lazy, Suspense, useState } from "react";
import type { AppearancePreference } from "../../lib/preferences/ui-appearance";
import { getUiAppearancePreference, setUiAppearance } from "../../lib/preferences/ui-appearance";
import type { AppearanceItem } from "./AppearanceAgentPilot";

const AppearanceAgentPilot = lazy(() => import("./AppearanceAgentPilot"));

export function AppearancePicker() {
  const { t } = useLingui();
  const [value, setValue] = useState(getUiAppearancePreference);
  const label = t`Appearance`;
  const items: AppearanceItem[] = [
    { value: "system", label: t`System` },
    { value: "light", label: t`Light` },
    { value: "dark", label: t`Dark` },
  ];

  function onValueChange(next: AppearancePreference) {
    setValue(next);
    setUiAppearance(next);
  }

  const picker = (
    <ToggleGroup
      aria-label={label}
      data-testid="ui-appearance-select"
      value={[value]}
      onValueChange={([next]) => {
        const item = items.find((item) => item.value === next);
        if (item) onValueChange(item.value);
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
      <AppearanceAgentPilot label={label} value={value} items={items} onValueChange={onValueChange}>
        {picker}
      </AppearanceAgentPilot>
    </Suspense>
  );
}
