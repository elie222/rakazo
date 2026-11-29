import { useLingui } from "@lingui/react/macro";
import type { ModelMark } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { IconTooltip } from "../IconTooltip";
import { ModelMarkIcon } from "./ModelMarkIcon";

/** A group of a model list, named by its heading; `values` are its rows' cmdk values. */
export type RailConnection = { name: string; mark?: ModelMark; values: readonly string[] };

/**
 * One mark per connection beside a model list that has more than one. Picking a mark scrolls
 * the list to that connection's group (the `CommandGroup` with `data-connection` set to its
 * name) and hands its first row to `onJump`; the mark of the active row's group is highlighted.
 */
export function ConnectionRail({
  connections,
  active,
  listRef,
  onJump,
  className,
}: {
  connections: readonly RailConnection[];
  active: string;
  listRef: RefObject<HTMLElement | null>;
  onJump: (value: string) => void;
  className?: string;
}) {
  const { t } = useLingui();
  if (connections.length < 2) return null;
  return (
    <nav
      aria-label={t`Connections`}
      className={`rk-scroll flex shrink-0 flex-col gap-1 overflow-y-auto border-e border-border p-1.5 ${className ?? ""}`}
    >
      {connections.map((connection) => (
        <IconTooltip key={connection.name} label={connection.name} side="left">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={connection.name}
            aria-current={connection.values.includes(active) || undefined}
            className="shrink-0 aria-[current=true]:bg-accent"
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
