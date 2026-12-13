import type { BotAvatarSet } from "@rakazo/contracts";
import { BotAvatarSetSchema } from "@rakazo/contracts";
import { avatarPackSamples as samples } from "@rakazo/core/illustrated-avatar";
import { avatarLabel } from "@rakazo/i18n/avatar-label";
import { BotAvatar } from "@rakazo/ui-web";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web/components/ui/popover";
import { Check, ChevronsUpDown } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
export function AvatarPackPicker({
  value,
  onChange,
  children,
  label,
}: {
  value?: BotAvatarSet;
  onChange: (set: BotAvatarSet) => void;
  children?: ReactNode;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="bot-style-select"
        aria-label={label}
        className="flex items-center gap-2 rounded-lg px-2 py-1 text-label font-medium hover:bg-accent"
      >
        <BotAvatar size={30} avatarSet={value} color={samples[0]!} identity="portrait-0" />
        {avatarLabel(value ?? "organic")}
        <ChevronsUpDown size={14} className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-72 gap-1 rounded-xl p-1.5"
        data-testid="avatar-packs"
        aria-label={label}
      >
        {BotAvatarSetSchema.options.map((set) => (
          <button
            type="button"
            key={set}
            aria-pressed={value === set}
            aria-label={avatarLabel(set)}
            onClick={() => {
              setOpen(false);
              if (set !== value) onChange(set);
            }}
            className="flex items-center gap-2 rounded-lg p-2 text-label font-medium hover:bg-accent aria-pressed:bg-secondary"
          >
            <div className="flex gap-1">
              {samples.map((color, i) => (
                <BotAvatar
                  key={color}
                  size={36}
                  color={color}
                  avatarSet={set}
                  identity={`portrait-${i}`}
                />
              ))}
            </div>
            {avatarLabel(set)}
            {set === value ? <Check size={16} className="ml-auto" /> : null}
          </button>
        ))}
        {children}
      </PopoverContent>
    </Popover>
  );
}
