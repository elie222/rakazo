import { useLingui } from "@lingui/react/macro";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@rakazo/ui-web";
import { ArrowDown, ArrowUp, ChevronDown, Globe, Lock, Settings, Users } from "lucide-react";
import type { ReactNode } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";

/** Moves the listed Spaces by drag, keyboard or menu. */
export function useSpaceMoves(
  spaceIds: readonly string[],
  moveSpace: (sourceId: string, targetId: string, visibleSpaceIds: readonly string[]) => void,
) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  // A repeated key press can arrive before the last move has rendered.
  const latestIds = useRef(spaceIds);
  latestIds.current = spaceIds;
  // The browser drops focus from a heading whose block moves in the list.
  const movedHeading = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    movedHeading.current?.focus({ preventScroll: true });
    movedHeading.current = null;
  }, [spaceIds.join()]);
  return {
    enabled: spaceIds.length > 1,
    draggedId,
    setDraggedId,
    dropId,
    setDropId,
    canStep: (spaceId: string, step: -1 | 1) =>
      spaceIds[spaceIds.indexOf(spaceId) + step] !== undefined,
    step: (spaceId: string, step: -1 | 1, heading?: HTMLElement) => {
      const ids = latestIds.current;
      const index = ids.indexOf(spaceId);
      const targetId = ids[index + step];
      if (!targetId) return false;
      latestIds.current = ids.with(index, targetId).with(index + step, spaceId);
      movedHeading.current = heading ?? null;
      moveSpace(spaceId, targetId, ids);
      return true;
    },
    drop: (targetId: string) => {
      if (draggedId) moveSpace(draggedId, targetId, spaceIds);
      setDraggedId(null);
      setDropId(null);
    },
  };
}

export function SidebarSpace({
  spaceId,
  name,
  hasGuests,
  shared,
  empty,
  collapsed,
  onToggle,
  onOpen,
  onSettings,
  moves,
  children,
}: {
  spaceId: string;
  name: string;
  hasGuests: boolean;
  shared: boolean;
  empty: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onSettings: () => void;
  moves: ReturnType<typeof useSpaceMoves>;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const label = empty ? t`Open ${name}` : collapsed ? t`Expand ${name}` : t`Collapse ${name}`;
  const settingsLabel = t`Settings for ${name}`;
  const SpaceIcon = hasGuests ? Globe : shared ? Users : Lock;
  const heading = (
    <>
      <SpaceIcon size={13} strokeWidth={2} aria-hidden="true" className="shrink-0" />
      <span className={`min-w-0 flex-1 truncate ${empty ? "" : "pe-6"}`}>{name}</span>
      {empty ? null : (
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-muted-foreground motion-safe:transition-transform ${collapsed ? "-rotate-90 rtl:rotate-90" : ""}`}
        />
      )}
    </>
  );
  const triggerClass = `col-start-1 row-start-1 flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-body-sm font-semibold text-foreground hover:bg-sidebar-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${empty ? "pe-8" : ""}`;
  return (
    <Collapsible
      open={empty || !collapsed}
      onOpenChange={onToggle}
      data-sidebar-space={spaceId}
      className="flex flex-col gap-0.5"
      onDragOver={(event) => {
        if (!moves.enabled || !moves.draggedId || moves.draggedId === spaceId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        moves.setDropId(spaceId);
      }}
      onDragLeave={(event) => {
        if (moves.dropId !== spaceId) return;
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        moves.setDropId(null);
      }}
      onDrop={(event) => {
        if (!moves.draggedId || moves.dropId !== spaceId) return;
        event.preventDefault();
        moves.drop(spaceId);
      }}
    >
      <div
        className={`group/space mt-2 grid rounded-lg ${moves.dropId === spaceId ? "bg-sidebar-accent" : ""}`}
      >
        <ContextMenu disabled={!moves.enabled}>
          <ContextMenuTrigger
            render={empty ? <button type="button" /> : <CollapsibleTrigger />}
            className={triggerClass}
            aria-label={hasGuests ? `${label}, ${t`Shared with guests`}` : label}
            aria-keyshortcuts={moves.enabled ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
            onClick={empty ? onOpen : undefined}
            draggable={moves.enabled}
            onDragStart={(event) => {
              moves.setDraggedId(spaceId);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", spaceId);
            }}
            onDragEnd={() => {
              moves.setDraggedId(null);
              moves.setDropId(null);
            }}
            onKeyDown={(event) => {
              if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
              if (moves.step(spaceId, event.key === "ArrowUp" ? -1 : 1, event.currentTarget))
                event.preventDefault();
            }}
            // Focus the heading so closing the menu returns focus here.
            onContextMenu={moves.enabled ? (event) => event.currentTarget.focus() : undefined}
          >
            {heading}
          </ContextMenuTrigger>
          {moves.enabled ? (
            <ContextMenuContent aria-label={t`Actions for ${name}`} className="w-[220px]">
              <ContextMenuItem
                disabled={!moves.canStep(spaceId, -1)}
                onClick={() => moves.step(spaceId, -1)}
              >
                <ArrowUp />
                {t`Move space up`}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!moves.canStep(spaceId, 1)}
                onClick={() => moves.step(spaceId, 1)}
              >
                <ArrowDown />
                {t`Move space down`}
              </ContextMenuItem>
            </ContextMenuContent>
          ) : null}
        </ContextMenu>
        <IconTooltip label={settingsLabel}>
          <Button
            variant="ghost"
            size="icon-xs"
            className={`col-start-1 row-start-1 self-center justify-self-end text-muted-foreground group-hover/space:pointer-events-auto group-hover/space:opacity-100 group-has-focus-visible/space:pointer-events-auto group-has-focus-visible/space:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 ${empty ? "me-1" : "me-7"}`}
            aria-label={settingsLabel}
            onClick={onSettings}
          >
            <Settings className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
          </Button>
        </IconTooltip>
      </div>
      <CollapsibleContent className="flex flex-col gap-0.5 ps-2">{children}</CollapsibleContent>
    </Collapsible>
  );
}
