import { ph } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import { MAX_MODEL_CONNECTION_LABEL } from "@rakazo/contracts";
import {
  connectableProviderKey,
  daysUntilSignInExpiry,
  MAIN_MODEL_PROVIDER_OPTIONS,
  modelMark,
} from "@rakazo/core";
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  Input,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { ModelMarkIcon } from "../../components/models/ModelMarkIcon";
import { SettingsGroup, SettingsListRow } from "../../components/settings/SettingsRows";
import type { ModelCredential } from "../../lib/models/model-auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { ConnectableProvider } from "./role-model-picker";

/** Every connection the member has, with the way to add another, even for a connected provider. */
export function ProvidersSection({
  credentials,
  providers,
  name: nameOf,
  disabled,
  onAdd,
  onOpen,
  panel,
}: {
  credentials: ModelCredential[];
  /** Every provider that can be connected, connected ones included. */
  providers: ConnectableProvider[];
  /** A connection's name, such as "OpenAI" or "OpenAI (Work)". */
  name: (credential: ModelCredential) => string;
  disabled?: boolean;
  onAdd: (provider: ConnectableProvider) => void;
  /** Opens a connection's page. */
  onOpen: (credential: ModelCredential) => void;
  /** The form for a new connection, shown after the list. */
  panel?: ReactNode;
}) {
  const { t } = useLingui();
  const expiryStatus = (expiresAt: string) => {
    const days = daysUntilSignInExpiry(expiresAt);
    if (days <= 0) return t`Ends today`;
    if (days === 1) return t`Ends tomorrow`;
    return t`Ends in ${ph({ days })} days`;
  };
  return (
    <div className="mb-8" data-testid="model-providers">
      <SettingsGroup as="ul" title={<Trans>Providers</Trans>}>
        {[...credentials]
          // Saving a key reorders the account's connections; this list stays put.
          .sort((left, right) => nameOf(left).localeCompare(nameOf(right)))
          .map((credential) => (
            <li key={credential.id} data-testid={`model-provider-${credential.id}`}>
              <SettingsListRow
                disabled={disabled}
                onClick={() => onOpen(credential)}
                leading={
                  <ModelMarkIcon
                    mark={modelMark({
                      provider: credential.provider,
                      providerName: credential.endpointName,
                    })}
                    className="size-4 shrink-0 text-foreground"
                  />
                }
                label={nameOf(credential)}
                labelTestId="provider-row-name"
              >
                {credential.reconnectRequired ? (
                  <span className="shrink-0 text-body-sm text-warning">
                    <Trans>Sign in again</Trans>
                  </span>
                ) : credential.signInExpiresAt ? (
                  <span className="shrink-0 text-body-sm text-warning">
                    {expiryStatus(credential.signInExpiresAt)}
                  </span>
                ) : null}
              </SettingsListRow>
            </li>
          ))}
        <li>
          <AddProvider providers={providers} disabled={disabled} onPick={onAdd} />
        </li>
      </SettingsGroup>
      {panel}
    </div>
  );
}

/** Renames a connection: a button that opens its name field, saved on its own. */
export function ConnectionNameField({
  credential,
  disabled,
}: {
  credential: ModelCredential;
  /** Another save on the connection is in flight. */
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [name, setName] = useState<string | null>(null);
  const rename = useSave({
    failed: t`Could not rename connection`,
    save: (label: string, rpc) => rpc.models.rename({ credentialId: credential.id, label }),
    stale: [queries.models.credentials.key()],
    onSaved: () => setName(null),
  });
  const saving = rename.pending;
  if (name === null)
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => setName(credential.label)}
      >
        <Trans>Rename</Trans>
      </Button>
    );
  const trimmed = name.trim();
  return (
    <form
      className="w-80 max-w-full"
      onSubmit={(event) => {
        event.preventDefault();
        if (!trimmed || trimmed === credential.label) return setName(null);
        rename.run(trimmed);
      }}
    >
      <div className="flex gap-2">
        <Input
          aria-label={t`Name`}
          autoFocus
          maxLength={MAX_MODEL_CONNECTION_LABEL}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setName(null);
          }}
          size="sm"
          className="text-foreground"
        />
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          disabled={saving || disabled || !trimmed}
        >
          {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </Button>
      </div>
    </form>
  );
}

const MAIN_PROVIDER_IDS = new Set(MAIN_MODEL_PROVIDER_OPTIONS.map((option) => option.provider));

function AddProvider({
  providers,
  disabled,
  onPick,
}: {
  providers: ConnectableProvider[];
  disabled?: boolean;
  onPick: (provider: ConnectableProvider) => void;
}) {
  const { t } = useLingui();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const {
    query,
    setQuery,
    showSearch,
    visible: matching,
  } = useListSearch(providers, { text: (provider) => provider.name });
  const mainMatching =
    showSearch && !query.trim() && !showAll
      ? matching.filter((provider) => MAIN_PROVIDER_IDS.has(provider.id))
      : [];
  const hasMore = mainMatching.length > 0 && mainMatching.length < matching.length;
  const shown = hasMore ? mainMatching : matching;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setQuery("");
        setShowAll(false);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-b-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Plus className="size-4" aria-hidden />
            <Trans>Add provider</Trans>
          </button>
        }
      />
      <PopoverContent
        align="start"
        sideOffset={6}
        initialFocus={showSearch ? searchRef : undefined}
        className="w-[min(360px,var(--available-width))] gap-0 overflow-hidden p-0 motion-reduce:animate-none"
      >
        <Command
          tabIndex={showSearch ? undefined : 0}
          label={t`Add provider`}
          shouldFilter={false}
          loop
        >
          {showSearch ? (
            <ListSearchInput
              command
              inputRef={searchRef}
              query={query}
              setQuery={setQuery}
              label={t`Add provider`}
              placeholder={t`Search`}
            />
          ) : null}
          <CommandList className="rk-scroll max-h-76">
            <CommandEmpty>
              <Trans>No results</Trans>
            </CommandEmpty>
            <CommandGroup>
              {shown.map((provider) => (
                <CommandItem
                  key={connectableProviderKey(provider)}
                  value={connectableProviderKey(provider)}
                  onSelect={() => {
                    setOpen(false);
                    onPick(provider);
                  }}
                >
                  <ModelMarkIcon
                    mark={modelMark({ provider: provider.id, providerName: provider.name })}
                    className="size-4 shrink-0 text-foreground"
                  />
                  <span className="min-w-0 truncate">{provider.name}</span>
                </CommandItem>
              ))}
              {hasMore ? (
                <CommandItem
                  value="more-providers"
                  className="text-muted-foreground"
                  onSelect={() => setShowAll(true)}
                >
                  {t`More providers`}
                </CommandItem>
              ) : null}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
