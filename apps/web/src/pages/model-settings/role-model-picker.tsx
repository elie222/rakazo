import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import { canonicalPiProviderId } from "@rakazo/contracts";
import type { ChatModelChoice, ConnectableModelProvider, ModelPickerPath } from "@rakazo/core";
import {
  buildModelPickerView,
  connectableProviderKey,
  modelCatalogSearchText,
  modelMark,
} from "@rakazo/core";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ModelMarkIcon } from "../../components/models/ModelMarkIcon";
import type { ModelCatalogEntry } from "../../lib/models/model-auth";

/** `baseUrl` presets an OpenAI-compatible server, such as a hosted preset. */
export type ConnectableProvider = ConnectableModelProvider;

/** A model on one connection; `providerName` is that connection's name. */
export type RoleModelOption = ModelCatalogEntry & {
  credentialId?: string;
  creditOfferingId?: string;
  modelRouter?: boolean;
};

/** The row that opens a role's picker: the model's mark and name, and what runs it beside. */
export function rolePickerTrigger(label: string, sub?: string, leading?: ReactNode) {
  return (
    <button
      type="button"
      className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-start outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {leading}
      <span className="min-w-0 wrap-anywhere text-body-lg text-foreground">{label}</span>
      {sub ? (
        <span className="min-w-0 wrap-anywhere text-body-sm text-muted-foreground">{sub}</span>
      ) : null}
    </button>
  );
}

const optionValue = (option: RoleModelOption) =>
  `${option.provider}:${option.id}:${option.creditOfferingId ? `credits:${option.creditOfferingId}` : (option.credentialId ?? "")}`;

/**
 * One picker for every model a role can use: connected models pick directly, and
 * providers that still need a connection hand off to the connect dialog.
 */
export function RoleModelPicker({
  trigger,
  label,
  options,
  providers,
  defaultOption,
  current,
  disabled,
  onPick,
  onConnect,
  reopen,
  onReopened,
}: {
  trigger: ReactElement;
  label: string;
  options: RoleModelOption[];
  providers: ConnectableProvider[];
  /** The deployment's model, offered to clear the slot back to it; `included` when it pays. */
  defaultOption?: { label: string; included?: boolean };
  /** The model in use; its row is checked and active when the picker opens, and picking it only closes. */
  current?: { provider: string; modelId: string; credentialId?: string; creditOfferingId?: string };
  disabled?: boolean;
  onPick: (option: RoleModelOption | null) => void;
  onConnect: (provider: ConnectableProvider) => void;
  /** Opens the picker searching for `query`, e.g. a provider that just connected. */
  reopen?: { query: string; key: number };
  /**
   * Called when a picker opened by `reopen` closes. Until then the request stands, so a row
   * that is replaced while its picker is open (a reload settling) reopens in its new row.
   */
  onReopened?: () => void;
}) {
  const { t } = useLingui();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [showAllProviders, setShowAllProviders] = useState(false);
  const [path, setPath] = useState<ModelPickerPath>({});
  const rows = [
    ...options.map((option) => ({ option, provider: undefined })),
    ...providers.map((provider) => ({ option: undefined, provider })),
  ];
  // Set when the search changes, until cmdk's own answer to it (or the next key) is handled.
  const searched = useRef(false);
  const {
    query,
    setQuery: setSearch,
    showSearch,
    visible,
  } = useListSearch(rows, {
    text: (row) => (row.option ? modelCatalogSearchText(row.option) : row.provider!.name),
  });
  const setQuery = (next: string) => {
    searched.current = true;
    setSearch(next);
  };
  const needle = query.trim();
  // The model in use is the row with the same connection or credit offering; no connection
  // matches only a row with none, so an included model never marks someone's own connection.
  // Provider ids compare canonically, so a choice saved under a provider's older id still matches.
  const currentOption =
    current &&
    options.find(
      (option) =>
        canonicalPiProviderId(option.provider) === canonicalPiProviderId(current.provider) &&
        option.id === current.modelId &&
        option.credentialId === current.credentialId &&
        option.creditOfferingId === current.creditOfferingId,
    );
  const currentValue = currentOption ? optionValue(currentOption) : undefined;
  const view = useMemo(() => {
    const byKey = new Map<string, RoleModelOption>();
    const choices: ChatModelChoice[] = [];
    for (const row of visible) {
      if (!row.option) continue;
      const option = row.option;
      const key = optionValue(option);
      byKey.set(key, option);
      choices.push({
        key,
        label: option.label,
        provider: option.provider,
        modelId: option.id,
        providerLabel: option.providerName ?? option.provider,
        modelLabel: option.label,
        ...(option.modelRouter !== undefined
          ? { modelRouter: option.modelRouter }
          : option.creditOfferingId
            ? { modelRouter: false }
            : {}),
      });
    }
    const built = buildModelPickerView(choices, {
      selectedKey: currentValue ?? "",
      path,
      searching: Boolean(needle),
      latestOnly: true,
      expanded,
      showAllProviders,
    });
    return {
      title: built.title,
      parentPath: built.parentPath,
      drillRows: built.drillRows,
      hasMoreProviders: built.hasMoreProviders,
      sections: built.sections.map((section) => ({
        key: section.key,
        heading: section.heading,
        collapsed: section.collapsed,
        entries: section.data.flatMap((choice) => {
          const option = byKey.get(choice.key);
          return option ? [{ option, title: choice.title ?? option.label }] : [];
        }),
      })),
    };
  }, [visible, needle, currentValue, path, expanded, showAllProviders]);
  const isDrilledIn = Boolean(view.parentPath);
  const matchingProviders = isDrilledIn
    ? []
    : visible.flatMap((row) => (row.provider ? [row.provider] : []));
  const values = [
    ...(defaultOption && !needle && !isDrilledIn ? ["default"] : []),
    ...view.sections.flatMap((section) => section.entries.map(({ option }) => optionValue(option))),
    ...view.drillRows.map((drill) => drill.key),
    ...matchingProviders.map((provider) => `connect:${connectableProviderKey(provider)}`),
  ];
  // The model in use is active when opened, else the first row, so Enter always picks something;
  // searching moves it to the first match.
  const [activeValue, setActiveValue] = useState("");
  const startValue =
    (!needle && currentValue && values.includes(currentValue) ? currentValue : "") ||
    values[0] ||
    "";
  useEffect(() => {
    if (open) setActiveValue(startValue);
  }, [startValue, open]);
  const fromReopen = useRef(false);
  const close = () => {
    setOpen(false);
    setExpanded(new Set());
    setShowAllProviders(false);
    setPath({});
    if (!fromReopen.current) return;
    fromReopen.current = false;
    reopened.current?.();
  };
  // Keyed on the request, so later renders of the same request do not reopen it.
  const reopenKey = reopen?.key;
  const reopenQuery = useRef(reopen?.query);
  reopenQuery.current = reopen?.query;
  const reopened = useRef(onReopened);
  reopened.current = onReopened;
  useEffect(() => {
    if (reopenKey === undefined) return;
    setQuery(reopenQuery.current ?? "");
    setOpen(true);
    fromReopen.current = true;
  }, [reopenKey]);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) return close();
        setQuery("");
        setOpen(true);
      }}
    >
      <PopoverTrigger render={trigger} aria-label={label} disabled={disabled} />
      <PopoverContent
        align="start"
        sideOffset={6}
        initialFocus={showSearch ? searchRef : undefined}
        className="w-[min(360px,var(--available-width))] gap-0 overflow-hidden p-0 motion-reduce:animate-none"
      >
        <Command
          tabIndex={showSearch ? undefined : 0}
          ref={(command) => {
            if (!command || !searchRef.current) return;
            // cmdk can keep a stale selected item when the controlled value changes before
            // filtered rows commit, so the input names the committed active row itself.
            const active = [...command.querySelectorAll<HTMLElement>("[cmdk-item]")].find(
              (item) => item.dataset.value === activeValue,
            );
            if (active) searchRef.current.setAttribute("aria-activedescendant", active.id);
            else searchRef.current.removeAttribute("aria-activedescendant");
          }}
          label={t`Search models`}
          shouldFilter={false}
          loop
          value={activeValue}
          onKeyDown={() => {
            searched.current = false;
          }}
          onValueChange={(value) => {
            // cmdk moves the active row to its first row after a search changes, which would
            // lose the model in use when the box is cleared; the first answer is ours to replace.
            const settled = searched.current;
            searched.current = false;
            setActiveValue(settled ? startValue : value);
          }}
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
          <CommandList label={t`Model options`} className="rk-scroll max-h-80">
            <CommandEmpty>
              <Trans>No matching models</Trans>
            </CommandEmpty>
            {defaultOption && !needle && !isDrilledIn ? (
              <CommandGroup>
                <CommandItem
                  value="default"
                  onSelect={() => {
                    onPick(null);
                    close();
                  }}
                >
                  <span className="min-w-0 truncate">{defaultOption.label}</span>
                  <CommandShortcut className="text-body-sm tracking-normal">
                    {defaultOption.included ? <Trans>Included</Trans> : <Trans>Default</Trans>}
                  </CommandShortcut>
                </CommandItem>
              </CommandGroup>
            ) : null}
            {view.sections.map((section) => (
              <CommandGroup key={section.key} heading={section.heading}>
                {section.entries.map(({ option, title }) => (
                  <CommandItem
                    key={optionValue(option)}
                    value={optionValue(option)}
                    data-checked={optionValue(option) === currentValue}
                    onSelect={() => {
                      // The model in use is already saved; picking it again changes nothing.
                      if (optionValue(option) !== currentValue) onPick(option);
                      close();
                    }}
                  >
                    <span className="min-w-0 wrap-anywhere">{title}</span>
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
                        drill.selectedLabel ? `${drill.label}, ${drill.selectedLabel}` : drill.label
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
            {matchingProviders.length && (view.sections.length || view.drillRows.length) ? (
              <CommandSeparator />
            ) : null}
            {matchingProviders.length ? (
              <CommandGroup>
                {matchingProviders.map((provider) => (
                  <CommandItem
                    key={connectableProviderKey(provider)}
                    value={`connect:${connectableProviderKey(provider)}`}
                    onSelect={() => {
                      close();
                      onConnect(provider);
                    }}
                  >
                    <ModelMarkIcon
                      mark={modelMark({ provider: provider.id, providerName: provider.name })}
                      className="size-4 shrink-0 text-foreground"
                    />
                    <span className="min-w-0 truncate">{provider.name}</span>
                    <CommandShortcut className="text-body-sm tracking-normal">
                      <Trans>Connect</Trans>
                    </CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
