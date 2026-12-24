import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import { Checkbox, cn, Label } from "@rakazo/ui-web";

export function AskCheckbox({
  label,
  checked,
  disabled,
  dimmed,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  dimmed?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  return (
    <Label
      className={cn(
        "-mx-2 gap-3 rounded-lg px-2 py-2.5 text-body-lg font-normal leading-normal text-foreground",
        !disabled && "cursor-pointer hover:bg-accent",
        dimmed && "text-muted-foreground",
      )}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="size-5 data-disabled:opacity-100"
        aria-label={label}
      />
      <span dir={majorityDirection(label)}>{label}</span>
    </Label>
  );
}
