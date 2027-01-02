import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type {
  ChatModelChoice,
  ConnectableCliProvider,
  ModelMark,
  ModelPickerPath,
} from "@rakazo/core";
import {
  buildModelPickerView,
  connectableCliChoices,
  connectableCliProviderId,
  modelChoiceSearchText,
  modelMark,
} from "@rakazo/core";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@rakazo/ui-web";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useMemo, useState } from "react";
import { ModelMarkIcon } from "../../../components/models/ModelMarkIcon";
import { TextOnlyMark } from "../../../components/models/TextOnlyMark";

/**
 * A bot's model as one settings row, or as a small button in the message box (`compact`): either
 * names the model in use and opens the list.
 */
export function ChatModelPicker({
  id,
  choices,
  value,
  onChange,
  compact = false,
  selectedLabel,
  mark,
  detail,
  aside,
  staysOpen,
  onConnect,
  connectLabel,
  connectProviders,
  onConnectProvider,
  disabled,
  open: openProp,
  onOpenChange,
  hint,
  keyShortcuts,
  recommended,
}: {
  id?: string;
  choices: readonly ChatModelChoice[];
  value: string;
  onChange: (key: string) => void;
  compact?: boolean;
  /** What the button calls the selected choice, when that differs from its row in the list. */
  selectedLabel?: string;
  /** The selected model's maker, marked on the compact button. */
  mark?: ModelMark;
  /** Shown after the model on the compact button, such as its thinking level. */
  detail?: string;
  /** More of the model's settings beside the list (`compact` only); `close` shuts the panel. */
  aside?: (close: () => void) => ReactNode;
  /** Whether picking this model leaves the panel open, so its other settings can be changed next. */
  staysOpen?: (key: string) => boolean;
  /** Offered at the end of the list, to connect a provider's models. */
  onConnect?: () => void;
  /** Label for the connect action; defaults to "Connect a model". */
  connectLabel?: string;
  /** Unconnected local CLI providers the server offers, listed to jump straight to their setup. */
  connectProviders?: readonly ConnectableCliProvider[];
  onConnectProvider?: (provider: string) => void;
  disabled?: boolean;
  /** Controls whether the list is open, for a caller that also opens it from the keyboard. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Shown on hover over the compact button, such as its keyboard shortcuts. */
  hint?: ReactNode;
  /** The compact button's shortcuts, in `aria-keyshortcuts` form. */
  keyShortcuts?: string;
  /** Choices listed first under Recommended, in this order, until a search narrows the list. */
  recommended?: readonly string[];
}) {
  const { t } = useLingui();
  const imagesHintId = useId();
  const [openState, setOpen] = useState(false);
  const open = openProp ?? openState;
  const connectChoices = useMemo(() => connectableCliChoices(connectProviders), [connectProviders]);
  const rows = useMemo(
    () => [
      ...choices.map((choice) => ({ choice, connect: false as const })),
      ...connectChoices.map((choice) => ({ choice, connect: true as const })),
    ],
    [choices, connectChoices],
  );
  const {
    query,
    setQuery,
    showSearch: searchable,
    visible,
  } = useListSearch(rows, {
    text: (row) => modelChoiceSearchText(row.choice),
  });
  // Keep the focused field mounted when a refresh shortens the list.
  const [hadSearch, setHadSearch] = useState(false);
  const showSearch = searchable || hadSearch;
  if (hadSearch !== (open && showSearch)) setHadSearch(open && showSearch);

  // Older versions and excess models wait behind Show more, one provider at a time;
  // multi-vendor routers sit behind drill-down rows. Searching reveals all matches in scope.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [showAllProviders, setShowAllProviders] = useState(false);
  const [path, setPath] = useState<ModelPickerPath>({});
  const searching = Boolean(query.trim());
  const view = useMemo(
    () =>
      buildModelPickerView(
        visible.flatMap((row) => (row.connect ? [] : [row.choice])),
        {
          selectedKey: value,
          path,
          searching,
          latestOnly: true,
          expanded,
          showAllProviders,
        },
      ),
    [visible, value, path, searching, expanded, showAllProviders],
  );
  const isDrilledIn = Boolean(view.parentPath);
  const recommendedChoices =
    searching || isDrilledIn
      ? []
      : (recommended ?? []).flatMap((key) => choices.find((choice) => choice.key === key) ?? []);
  const visibleConnectProviders = useMemo(
    () => (isDrilledIn ? [] : visible.flatMap((row) => (row.connect ? [row.choice] : []))),
    [visible, isDrilledIn],
  );
  const selected = choices.find((choice) => choice.key === value);
  const textOnly = selected?.images === false;
  const model = selectedLabel ?? selected?.label ?? t`Choose a model`;

  // A list closed by its owner (a keyboard shortcut) starts unfiltered next time too.
  if (!open && query) setQuery("");
  if (!open && expanded.size) setExpanded(new Set());
  if (!open && showAllProviders) setShowAllProviders(false);
  if (!open && (path.router || path.vendor)) setPath({});

  function openChange(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
  }
  const sidePanel = compact && open ? aside?.(() => openChange(false)) : null;
  const compactTrigger = (
    <PopoverTrigger
      id={id}
      disabled={disabled}
      aria-label={detail ? t`Model: ${model}, ${detail}` : t`Model: ${model}`}
      aria-describedby={textOnly ? imagesHintId : undefined}
      aria-keyshortcuts={keyShortcuts}
      className="flex h-8 min-w-0 max-w-64 items-center gap-1.5 rounded-full px-2.5 text-body-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
    >
      <ModelMarkIcon mark={mark} className="size-3.5 shrink-0 text-foreground" />
      <span className="min-w-0 truncate text-foreground">{model}</span>
      {detail ? <span className="shrink-0 whitespace-nowrap">{detail}</span> : null}
      {textOnly ? <TextOnlyMark /> : null}
      <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={openChange}>
      <span id={imagesHintId} hidden>{t`Can't read images`}</span>
      {compact ? (
        hint ? (
          // The tooltip stays mounted so the button keeps its focus, and hides while the list is open.
          <Tooltip>
            <TooltipTrigger render={compactTrigger} />
            {open ? null : <TooltipContent>{hint}</TooltipContent>}
          </Tooltip>
        ) : (
          compactTrigger
        )
      ) : (
        <PopoverTrigger
          id={id}
          disabled={disabled}
          aria-describedby={textOnly ? imagesHintId : undefined}
          className="flex min-h-12 w-full items-center justify-between gap-3 text-start text-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="shrink-0 whitespace-nowrap">
            <Trans>Model</Trans>
          </span>
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span className="min-w-0 wrap-anywhere">{model}</span>
            {textOnly ? <TextOnlyMark /> : null}
            <ChevronRightIcon className="size-4 shrink-0 rtl:rotate-180" aria-hidden="true" />
          </span>
        </PopoverTrigger>
      )}
      {open ? (
        <PopoverContent
          align={compact ? "end" : "start"}
          side={compact ? "top" : "bottom"}
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
          className={`${
            !compact
              ? "w-(--anchor-width)"
              : sidePanel
                ? "w-[min(40rem,calc(100vw-2rem))] flex-col sm:flex-row"
                : "w-80"
          } max-h-(--available-height) gap-0 overflow-hidden bg-popover p-0 opacity-100 animate-none! backdrop-filter-none`}
        >
          <Command
            tabIndex={showSearch ? -1 : 0}
            shouldFilter={false}
            className={`h-auto min-h-0 max-h-(--available-height) rounded-none bg-popover *:data-[slot=command-input-wrapper]:shrink-0 ${sidePanel ? "sm:flex-1" : ""}`}
          >
            {showSearch ? (
              <ListSearchInput
                command
                query={query}
                setQuery={setQuery}
                label={t`Search models`}
                placeholder={t`Search`}
              />
            ) : null}
            {view.parentPath ? (
              <div className="shrink-0 border-b border-border p-1">
                <button
                  type="button"
                  onClick={() => setPath(view.parentPath!)}
                  // cmdk would take this Enter and pick the highlighted model instead.
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.stopPropagation();
                  }}
                  className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-start text-body-sm font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronLeftIcon
                    className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{view.title}</span>
                </button>
              </div>
            ) : null}
            <CommandList
              className={`min-h-0 flex-1 overflow-y-auto ${compact ? "max-h-[min(28rem,60vh)]" : "max-h-80"}`}
            >
              <CommandEmpty>
                <Trans>No matching models</Trans>
              </CommandEmpty>
              {recommendedChoices.length ? (
                <CommandGroup heading={t`Recommended`}>
                  {recommendedChoices.map((choice) => (
                    <CommandItem
                      key={choice.key}
                      value={`recommended:${choice.key}`}
                      data-checked={choice.key === value}
                      onSelect={() => {
                        onChange(choice.key);
                        openChange(false);
                      }}
                    >
                      <ModelMarkIcon mark={modelMark(choice)} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 wrap-anywhere">{choice.label}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {view.sections.map((section) => (
                <CommandGroup
                  key={section.key}
                  heading={
                    section.heading ? (
                      <span className="flex items-center gap-1.5">
                        {sectionMark(section.data) ? (
                          <ModelMarkIcon mark={sectionMark(section.data)} className="size-3" />
                        ) : null}
                        {section.heading}
                      </span>
                    ) : undefined
                  }
                >
                  {section.data.map((choice) => (
                    <CommandItem
                      key={choice.key}
                      aria-label={choice.label}
                      value={choice.key || "space-default"}
                      data-checked={choice.key === value}
                      aria-describedby={choice.images === false ? imagesHintId : undefined}
                      onSelect={() => {
                        onChange(choice.key);
                        if (!staysOpen?.(choice.key)) openChange(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 wrap-anywhere">
                        {choice.title ?? choice.label}
                      </span>
                      {choice.images === false ? (
                        <span className="shrink-0 text-muted-foreground">
                          <TextOnlyMark />
                        </span>
                      ) : null}
                    </CommandItem>
                  ))}
                  {section.collapsed ? (
                    <CommandItem
                      value={`more:${section.key}`}
                      className="text-muted-foreground"
                      onSelect={() => setExpanded(new Set(expanded).add(section.key))}
                    >
                      {t`Show more`}
                    </CommandItem>
                  ) : null}
                </CommandGroup>
              ))}
              {view.drillRows.length ? (
                <CommandGroup>
                  {view.drillRows.map((drill) => {
                    const drillMark = modelMark(drill.markSource);
                    return (
                      <CommandItem
                        key={drill.key}
                        value={drill.key}
                        aria-label={
                          drill.selectedLabel
                            ? `${drill.label}, ${drill.selectedLabel}`
                            : drill.label
                        }
                        onSelect={() => setPath(drill.nextPath)}
                      >
                        {drillMark ? (
                          <ModelMarkIcon mark={drillMark} className="size-3.5 shrink-0" />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate">{drill.label}</span>
                        {drill.selectedLabel ? (
                          <span className="max-w-32 shrink-0 truncate text-body-xs text-muted-foreground">
                            {drill.selectedLabel}
                          </span>
                        ) : null}
                        <ChevronRightIcon
                          className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180"
                          aria-hidden="true"
                        />
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : null}
              {view.hasMoreProviders ? (
                <CommandGroup>
                  <CommandItem
                    value="more-providers"
                    className="text-muted-foreground"
                    onSelect={() => setShowAllProviders(true)}
                  >
                    {t`More providers`}
                  </CommandItem>
                </CommandGroup>
              ) : null}
              {visibleConnectProviders.length && onConnectProvider ? (
                <CommandGroup>
                  {visibleConnectProviders.map((item) => {
                    const provider = connectableCliProviderId(item) ?? "";
                    const itemMark = modelMark({ provider, modelLabel: item.label });
                    return (
                      <CommandItem
                        key={item.key}
                        value={item.key}
                        aria-label={`${item.label}, ${t`Connect`}`}
                        onSelect={() => {
                          openChange(false);
                          if (provider) onConnectProvider(provider);
                        }}
                      >
                        {itemMark ? (
                          <ModelMarkIcon mark={itemMark} className="size-3.5 shrink-0" />
                        ) : (
                          <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        <span className="shrink-0 text-body-xs text-muted-foreground">
                          <Trans>Connect</Trans>
                        </span>
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : null}
              {!compact && onConnect ? (
                <CommandGroup>
                  <CommandItem
                    value="connect-a-model"
                    onSelect={() => {
                      openChange(false);
                      onConnect();
                    }}
                  >
                    <PlusIcon aria-hidden="true" className="size-4" />
                    {connectLabel ?? t`Connect a model`}
                  </CommandItem>
                </CommandGroup>
              ) : null}
            </CommandList>
            {compact && onConnect ? (
              <div className="mt-1 shrink-0 border-t border-border pt-1">
                <button
                  type="button"
                  onClick={() => {
                    openChange(false);
                    onConnect();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.stopPropagation();
                  }}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start text-body-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
                  {connectLabel ?? t`Connect a model`}
                </button>
              </div>
            ) : null}
          </Command>
          {sidePanel ? (
            <div className="shrink-0 border-t border-border sm:w-52 sm:border-s sm:border-t-0">
              {sidePanel}
            </div>
          ) : null}
        </PopoverContent>
      ) : null}
    </Popover>
  );
}

/** A provider section's maker, when its models share one. */
function sectionMark(models: readonly ChatModelChoice[]) {
  const first = models[0] ? modelMark(models[0]) : undefined;
  return first && models.every((model) => modelMark(model) === first) ? first : undefined;
}
