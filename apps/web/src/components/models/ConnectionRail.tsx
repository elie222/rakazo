import { useLingui } from "@lingui/react/macro";
import type { ModelMark } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { IconTooltip } from "../IconTooltip";
import { ModelMarkIcon } from "./ModelMarkIcon";

/** A group of a model list, named by its heading; `values` are its rows' cmdk values. */
export type RailConnection = { name: string; mark?: ModelMark; values: readonly string[] };

/**
 * One mark per connection in a row above a model list that has more than one. Picking a mark
 * scrolls the list to that connection's group (the `CommandGroup` with `data-connection` set to
 * its name) and hands its first row to `onJump`; the mark of the active row's group is underlined.
 */
export function ConnectionRail({
  connections,
  active,
  listRef,
  onJump,
}: {
  connections: readonly RailConnection[];
  active: string;
  listRef: RefObject<HTMLElement | null>;
  onJump: (value: string) => void;
}) {
  const { t } = useLingui();
  if (connections.length < 2) return null;
  return (
    <nav
      aria-label={t`Connections`}
      className="rk-scroll flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-1.5 pt-1.5 pb-1"
    >
      {connections.map((connection) => (
        <IconTooltip key={connection.name} label={connection.name} side="top">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={connection.name}
            aria-current={connection.values.includes(active) || undefined}
            className="relative shrink-0 after:absolute after:inset-x-2 after:-bottom-1 after:h-0.5 after:rounded-full after:bg-foreground after:opacity-0 aria-[current=true]:after:opacity-100"
            // Keys on a mark are the mark's: the list around it would take Enter as picking its
            // active model. Escape still reaches the popup, to close it.
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
            onClick={() => {
              const list = listRef.current;
              const group = [...(list?.querySelectorAll<HTMLElement>("[cmdk-group]") ?? [])].find(
                (element) => element.dataset.connection === connection.name,
              );
              if (list && group) {
                list.scrollTop +=
                  group.getBoundingClientRect().top - list.getBoundingClientRect().top;
              }
              const first = connection.values[0];
              if (first !== undefined) onJump(first);
            }}
          >
            {connection.mark ? (
              <ModelMarkIcon mark={connection.mark} className="size-4 text-foreground" />
            ) : (
              <span aria-hidden="true" className="text-label text-muted-foreground">
                {connection.name.slice(0, 1).toUpperCase()}
              </span>
            )}
          </Button>
        </IconTooltip>
      ))}
    </nav>
  );
}
