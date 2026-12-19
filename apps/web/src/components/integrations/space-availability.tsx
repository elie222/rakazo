import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { AvailabilityKind, SpaceAvailability } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export { reachesOtherSpaces } from "@rakazo/core";

/** The user's spaces; choosing where something is available only matters with two or more. */
export function useOwnSpaces(): Array<{ id: string; name: string }> {
  const queries = useSpaceQueries();
  const spaces = useQuery(queries.spaces.list.queryOptions());
  return spaces.data?.spaces ?? [];
}

/** A muted note for list rows on items that are not available everywhere. */
export function AvailabilityLabel({ availability }: { availability?: SpaceAvailability }) {
  const spaces = useOwnSpaces();
  if (spaces.length < 2 || !availability || availability.allSpaces) return null;
  const only =
    availability.spaceIds.length === 1
      ? spaces.find((s) => s.id === availability.spaceIds[0])
      : null;
  return (
    <span className="shrink-0 text-body-sm text-muted-foreground">
      {only ? (
        only.name
      ) : (
        <Plural value={availability.spaceIds.length} one="# space" other="# spaces" />
      )}
    </span>
  );
}

/** "Available in" for one of the user's items, shown only to someone with several spaces. */
export function AvailabilityControl({
  kind,
  id,
  availability,
  options,
  onChanged,
}: {
  kind: AvailabilityKind;
  id: string;
  availability?: SpaceAvailability;
  /** Offer only these spaces, such as an organization's for its own item. */
  options?: readonly { id: string; name: string }[];
  onChanged: () => Promise<unknown> | unknown;
}) {
  const { t } = useLingui();
  const own = useOwnSpaces();
  const spaces = options ?? own;
  const change = useSave({
    save: async (next: SpaceAvailability, rpc) => {
      await rpc.availability.set({ kind, id, ...next });
      await onChanged();
    },
  });
  const saving = change.pending;
  if (
    !availability ||
    !spaces.length ||
    (spaces.length < 2 && (!options || availability.allSpaces))
  )
    return null;
  const save = change.run;

  const chosen = availability.allSpaces ? spaces.map((space) => space.id) : availability.spaceIds;
  const summary = availability.allSpaces ? (
    <Trans>All spaces</Trans>
  ) : chosen.length === 1 ? (
    (spaces.find((space) => space.id === chosen[0])?.name ?? <Trans>1 space</Trans>)
  ) : (
    <Plural value={chosen.length} one="# space" other="# spaces" />
  );
  const toggle = (spaceId: string) => {
    const next = chosen.includes(spaceId)
      ? chosen.filter((other) => other !== spaceId)
      : [...chosen, spaceId];
    // At least one space keeps it; none would be removing it, which has its own action.
    if (!next.length) return;
    save({ allSpaces: false, spaceIds: next });
  };

  return (
    <div data-testid="availability" className="flex flex-wrap items-center gap-1 text-label">
      {options ? null : (
        <span className="text-muted-foreground">
          <Trans>Available in</Trans>
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size={options ? "sm" : "xs"}
              disabled={saving}
              className="max-w-48 gap-1 px-1.5 text-label font-medium text-foreground"
            />
          }
        >
          {options ? (
            <span className="sr-only">
              <Trans>Available in</Trans>{" "}
            </span>
          ) : null}
          <span className="truncate">{summary}</span>
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align={options ? "end" : "start"}
          className="max-h-72 w-56 overflow-y-auto"
        >
          <DropdownMenuCheckboxItem
            checked={availability.allSpaces}
            onCheckedChange={(checked) =>
              save(
                checked
                  ? { allSpaces: true, spaceIds: options ? [spaces[0]!.id] : availability.spaceIds }
                  : { allSpaces: false, spaceIds: options ? chosen : availability.spaceIds },
              )
            }
          >
            <Trans>All spaces</Trans>
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          {spaces.map((space) => (
            <DropdownMenuCheckboxItem
              key={space.id}
              checked={chosen.includes(space.id)}
              onCheckedChange={() => toggle(space.id)}
            >
              <span className="truncate">{space.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {change.error ? (
        <span role="alert" className="text-body-sm text-destructive">
          {errorText(change.error, t`Could not change where this is available`)}
        </span>
      ) : null}
    </div>
  );
}
