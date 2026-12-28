import { useLingui } from "@lingui/react/macro";
import type { ResponseStyle } from "@rakazo/contracts";
import { OptionSelect } from "@rakazo/ui-web";

type Props = { disabled: boolean } & (
  | { scope: "space"; value: ResponseStyle; onChange: (style: ResponseStyle) => void }
  | { scope: "bot"; value: ResponseStyle | null; onChange: (style: ResponseStyle | null) => void }
);

export function ResponseStyleSelect(props: Props) {
  const { t } = useLingui();
  const options = [
    { value: "concise", label: t`Concise` },
    { value: "normal", label: t`Normal` },
    { value: "detailed", label: t`Detailed` },
  ] as const;
  return (
    <OptionSelect<ResponseStyle | "inherit">
      aria-label={props.scope === "bot" ? t`Response style` : t`Default response style`}
      value={props.value ?? "inherit"}
      disabled={props.disabled}
      options={
        props.scope === "bot"
          ? [{ value: "inherit", label: t`Use Space default` }, ...options]
          : options
      }
      onValueChange={(value) => {
        if (value !== "inherit") props.onChange(value);
        else if (props.scope === "bot") props.onChange(null);
      }}
    />
  );
}
