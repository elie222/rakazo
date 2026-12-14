import { createChange, definePrimitive } from "@ui-sdk/core";
import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { createParts } from "@ui-sdk/react/primitive";
import type { ReactElement } from "react";
import { useEffect } from "react";
import type { AppearancePreference } from "../../lib/preferences/ui-appearance";

export type AppearanceItem = { value: AppearancePreference; label: string };
type AppearanceOptions = {
  value: AppearancePreference;
  items: AppearanceItem[];
  onValueChange: (value: AppearancePreference) => void;
};

const appearanceControl = definePrimitive({
  name: "autobots-appearance",
  options: { value: "string", items: "value", onValueChange: "callback" },
  controlled: ["value"],
  state: ({ value }: AppearanceOptions) => ({ value }),
  sync: ({ value }) => ({ value }),
  api: (context) => {
    const change = createChange(context);
    return {
      items: () => context.options().items,
      setValue: (value: AppearancePreference) => {
        if (context.options().items.some((item) => item.value === value)) {
          return change("value", value, { reason: "programmatic" });
        }
      },
    };
  },
  agent: { actions: ["setValue"], closed: true, items: (api) => api.items() },
  slots: (slot) => ({ root: slot({}) }),
});

const { Root: AgentAppearanceControl } = createParts(appearanceControl, { root: "div" });

export default function AppearanceAgentPilot({
  label,
  children,
  ...options
}: AppearanceOptions & { label: string; children: ReactElement }) {
  useEffect(() => {
    const agent = createAgent({
      allow: ({ action, component, confirm }) =>
        component === appearanceControl.name && action === "setValue" && !confirm,
    });
    return registerTools(agent, { allow: ({ confirm }) => !confirm });
  }, []);

  return <AgentAppearanceControl {...options} aria-label={label} render={children} />;
}
