import { useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import { modelMenuLabels } from "@rakazo/contracts";
import { compatibleModelLabel, compatibleModelSearchText } from "@rakazo/core";
import {
  Button,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";

export function FoundModelPicker({
  id,
  models,
  labels: serverLabels,
  value,
  onChange,
  otherValue,
  disabled,
}: {
  id?: string;
  models: readonly string[];
  labels?: Record<string, string>;
  value: string;
  onChange: (value: string) => void;
  otherValue: string;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const manual = t`Other model…`;
  const labels = modelMenuLabels(models, serverLabels, manual);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const { query, setQuery, showSearch, visible } = useListSearch(models, {
    text: (id) => compatibleModelSearchText(labels, id),
  });
  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
    setQuery("");
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        id={id}
        disabled={disabled}
        render={
          <Button
            type="button"
            variant="outline"
            className="mt-2 h-auto w-full justify-between py-2 text-start whitespace-normal"
          />
        }
        aria-label={value ? t`Models from server` : t`Choose a model`}
      >
        <span className={`min-w-0 wrap-anywhere ${value ? "" : "text-muted-foreground"}`}>
          {compatibleModelLabel(labels, value) || t`Choose a model`}
        </span>
        <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        initialFocus={showSearch ? searchRef : undefined}
        className="gap-0 p-0"
        align="start"
      >
        <Command
          label={t`Search models`}
          tabIndex={showSearch ? undefined : 0}
          shouldFilter={false}
        >
          {showSearch ? (
            <ListSearchInput
              command
              inputRef={searchRef}
              query={query}
              setQuery={setQuery}
              label={t`Search models`}
              placeholder={t`Search`}
            />
          ) : null}
          <CommandList label={t`Model options`}>
            <CommandGroup className="wrap-anywhere">
              {visible.map((id) => (
                <CommandItem key={id} value={`model:${id}`} onSelect={() => pick(id)}>
                  {compatibleModelLabel(labels, id)}
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandGroup className="wrap-anywhere">
              <CommandItem value="manual" onSelect={() => pick(otherValue)}>
                {manual}
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
