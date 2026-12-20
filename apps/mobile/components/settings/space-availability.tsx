import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { AvailabilityKind, SpaceAvailability } from "@rakazo/contracts";
import type { QueryKey } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { announceToScreenReader } from "../../lib/native/announce";
import { useMobileTokens } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { MenuPicker } from "../ui/menu-picker";

export { reachesOtherSpaces } from "@rakazo/core";

type Space = { id: string; name: string };

/** The user's spaces; choosing where something is available only matters with two or more. */
export function useOwnSpaces(): Space[] {
  const { data } = useQuery(rpcQuery("spaces/list"), queryClient);
  return useMemo(() => (data?.spaces ?? []).map(({ id, name }) => ({ id, name })), [data]);
}

/**
 * "Available in" as a native menu: every space, or exactly one. Several chosen spaces, set on
 * the web, show as they are and can be widened or narrowed here.
 */
export function SpaceAvailabilityPicker({
  kind,
  id,
  availability,
  options,
  stale,
}: {
  kind: AvailabilityKind;
  id: string;
  availability?: SpaceAvailability;
  /** Offer only these spaces, such as an organization's for its own item. */
  options?: readonly { id: string; name: string }[];
  /** The reads that show this item's availability. */
  stale: readonly QueryKey[];
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const own = useOwnSpaces();
  const spaces = options ?? own;
  const saveFailure = (failure: Error) =>
    errorText(failure, t`Could not change where this is available`);
  // A refused choice, such as a name already used in another space, says why; choosing again retries.
  const change = useSave({
    save: (next: { allSpaces: boolean; spaceIds: string[] }, send) =>
      send("availability/set", { kind, id, ...next }),
    stale,
    onFailed: (failure) => announceToScreenReader(saveFailure(failure)),
  });
  const error = change.error ? saveFailure(change.error) : null;
  if (
    !availability ||
    !spaces.length ||
    (spaces.length < 2 && (!options || availability.allSpaces))
  )
    return null;
  const several = !availability.allSpaces && availability.spaceIds.length !== 1;
  const value = availability.allSpaces ? "all" : several ? "several" : availability.spaceIds[0]!;
  const severalLabel = t`${plural(availability.spaceIds.length, { one: "# space", other: "# spaces" })}`;
  const choices = [
    { key: "all", label: t`All spaces` },
    ...spaces.map((space) => ({ key: space.id, label: space.name })),
    ...(several ? [{ key: "several", label: severalLabel }] : []),
  ];
  return (
    <View>
      <MenuPicker
        label={kind === "skill" ? t`Available in` : t`Spaces`}
        choices={choices}
        value={value}
        onChange={(key) => {
          if (key === value || key === "several") return;
          const next =
            key === "all"
              ? { allSpaces: true, spaceIds: options ? [spaces[0]!.id] : availability.spaceIds }
              : { allSpaces: false, spaceIds: [key] };
          change.run(next);
        }}
      />
      {error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, fontSize: 13 }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
