import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { avatarPackSamples as samples } from "@rakazo/core/illustrated-avatar";
import { avatarPackOptions } from "@rakazo/i18n/avatar-label";
import { BotAvatar } from "@rakazo/ui-web";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web/components/ui/popover";
import { Check, ChevronsUpDown } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useState } from "react";

const CUSTOM_AVATAR_SAMPLES = [
  "/avatar-custom/pixar.webp",
  "/avatar-custom/anime.webp",
  "/avatar-custom/pixel.webp",
] as const;
export function AvatarPackPicker({
  value,
  onChange,
  children,
  disabled,
  label,
}: {
  value?: BotAvatarSet;
  onChange: (set: BotAvatarSet) => void;
  children?: ReactNode;
  disabled?: boolean;
  label: string;
}) {
  const packs = avatarPackOptions(value, onChange);
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        data-testid="bot-style-select"
        aria-label={`${label} ${packs.label}`}
        className="flex items-center gap-2 rounded-lg px-2 py-1 text-label font-medium hover:bg-accent"
      >
        <BotAvatar size={30} avatarSet={value} {...samples[0]!} />
        {packs.label}
        <ChevronsUpDown size={14} className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-(--available-height) w-72 gap-1 overflow-y-auto rounded-xl p-1.5 *:shrink-0"
        data-testid="avatar-packs"
        aria-label={label}
      >
        {packs.choices.map(({ key: set, label }) => (
          <button
            type="button"
            key={set}
            aria-pressed={packs.value === set}
            aria-label={label}
            onClick={() => {
              setOpen(false);
              packs.select(set);
            }}
            className="flex items-center gap-2 rounded-lg p-2 text-label font-medium hover:bg-accent aria-pressed:bg-secondary"
          >
            <div className="flex gap-1">
              {samples.map(({ color, identity }) => (
                <BotAvatar
                  key={color}
                  size={36}
                  color={color}
                  avatarSet={set}
                  identity={identity}
                />
              ))}
            </div>
            {label}
            {set === packs.value ? <Check size={16} className="ml-auto" /> : null}
          </button>
        ))}
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function CustomAvatarAction({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  const description = useId();
  return (
    <button
      type="button"
      aria-label={t`Custom`}
      aria-describedby={description}
      disabled={disabled}
      onClick={onClick}
      className="flex items-center gap-2 rounded-lg p-2 text-left text-label font-medium hover:bg-accent disabled:opacity-50"
    >
      <div className="flex shrink-0 gap-1" aria-hidden="true">
        {CUSTOM_AVATAR_SAMPLES.map((src) => (
          <img
            key={src}
            src={src}
            alt=""
            width={36}
            height={36}
            className="size-9 rounded-full border border-border bg-secondary object-cover"
          />
        ))}
      </div>
      <span className="min-w-0">
        <Trans>Custom</Trans>
        <span id={description} className="block text-caption font-normal text-muted-foreground">
          {children}
        </span>
      </span>
    </button>
  );
}
