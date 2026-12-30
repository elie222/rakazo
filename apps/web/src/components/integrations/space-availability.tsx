import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { AvailabilityKind, SpaceAvailability } from "@rakazo/contracts";
import { DropdownMenuCheckboxItem, DropdownMenuSeparator } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { AccessPicker } from "./access-picker";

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
  options?: Array<{ id: string; name: string }>;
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
  if (
    !availability ||
    !spaces.length ||
    (spaces.length < 2 && (!options || availability.allSpaces))
  )
    return null;
  return (
    <>
      <AvailabilityPicker
        label={
          options ? (
            <span className="sr-only">
              <Trans>Available in</Trans>
            </span>
          ) : kind === "skill" ? (
            t`Available in`
          ) : (
            t`Spaces`
          )
        }
        spaces={spaces}
        availability={availability}
        saving={change.pending}
        save={(next) =>
          change.run(
            options && next.allSpaces ? { allSpaces: true, spaceIds: [spaces[0]!.id] } : next,
          )
        }
      />
      {change.error ? (
        <span role="alert" className="text-body-sm text-destructive">
          {errorText(change.error, t`Could not change where this is available`)}
        </span>
      ) : null}
    </>
  );
}

export function AvailabilityPicker({
  spaces,
  availability,
  saving,
  save,
  requiredSpaceId,
  label,
}: {
  spaces: Array<{ id: string; name: string }>;
  availability: SpaceAvailability;
  saving: boolean;
  save: (next: SpaceAvailability) => void;
  requiredSpaceId?: string;
  label?: import("react").ReactNode;
}) {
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
    <AccessPicker
      label={label ?? <Trans>Spaces</Trans>}
      summary={<span className="max-w-40 truncate">{summary}</span>}
      disabled={saving}
      testId="availability"
    >
      <DropdownMenuCheckboxItem
        checked={availability.allSpaces}
        onCheckedChange={(checked) =>
          save(
            checked
              ? { allSpaces: true, spaceIds: availability.spaceIds }
              : {
                  allSpaces: false,
                  spaceIds: availability.spaceIds.length ? availability.spaceIds : chosen,
                },
          )
        }
      >
        <Trans>All spaces</Trans>
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      {spaces.map((space) => (
        <DropdownMenuCheckboxItem
          key={space.id}
          disabled={space.id === requiredSpaceId}
          checked={chosen.includes(space.id)}
          onCheckedChange={() => toggle(space.id)}
        >
          {space.name}
        </DropdownMenuCheckboxItem>
      ))}
    </AccessPicker>
  );
}
