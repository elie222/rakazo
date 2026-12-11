import { Trans, useLingui } from "@lingui/react/macro";
import type { SidebarPin } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { FileText, PinOff, Table2 } from "lucide-react";
import { useRef, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { PAGE_PARAM } from "../../../lib/pages/pages";
import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";

function pinLabel(pin: SidebarPin): string {
  if (pin.page) return pin.page.title;
  if (pin.collection) return pin.collection.name;
  return "";
}

export function SidebarPins({
  rpc,
  queries,
  enabled,
  includeCollections = false,
  mini = false,
  onNavigate,
  onOpenPage,
  onCloseMobileSidebar,
}: {
  rpc: RpcClient;
  queries: SpaceQueries;
  enabled: boolean;
  includeCollections?: boolean;
  mini?: boolean;
  onNavigate: (path: string) => void;
  onOpenPage: (pageId: string) => void;
  onCloseMobileSidebar: () => void;
}) {
  const { t } = useLingui();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const editVersionRef = useRef(0);
  const listInput = { includeCollections };
  const query = useQuery({ ...queries.pins.list.queryOptions({ input: listInput }), enabled });
  const pins = (query.data ?? []).filter((pin) => includeCollections || !pin.collectionId);

  if (pins.length === 0) return null;

  const onOpen = (pin: SidebarPin) => {
    onCloseMobileSidebar();
    if (pin.collection) {
      onNavigate(`/app/collections/${encodeURIComponent(pin.collection.id)}`);
      return;
    }
    if (!pin.page) return;
    if (pin.page.groupId || pin.page.botId) {
      const chat = pin.page.groupId ? `/app/g/${pin.page.groupId}` : `/app/${pin.page.botId}`;
      onNavigate(`${chat}?${PAGE_PARAM}=${encodeURIComponent(pin.page.id)}`);
    } else {
      onOpenPage(pin.page.id);
    }
  };

  const onUnpin = (pin: SidebarPin) => {
    const key = queries.pins.list.queryKey({ input: listInput });
    const version = ++editVersionRef.current;
    const previous = queryClient.getQueryData(key);
    queryClient.setQueryData(key, (current) => current?.filter((item) => item.id !== pin.id));
    const target = pin.collectionId
      ? { collectionId: pin.collectionId }
      : pin.pageId
        ? { pageId: pin.pageId }
        : null;
    if (!target) return;
    void bestEffort(
      "unpin sidebar item",
      rpc.pins.unpin(target).catch((error) => {
        if (editVersionRef.current === version) {
          queryClient.setQueryData(key, previous);
        } else {
          void queryClient.invalidateQueries({ queryKey: key });
        }
        throw error;
      }),
    );
  };

  const onReorder = (pinIds: string[]) => {
    const key = queries.pins.list.queryKey({ input: listInput });
    const version = ++editVersionRef.current;
    const previous = queryClient.getQueryData(key);
    if (previous) {
      const byId = new Map(previous.map((pin) => [pin.id, pin]));
      const optimistic = pinIds.flatMap((id) => {
        const pin = byId.get(id);
        return pin ? [pin] : [];
      });
      if (optimistic.length === previous.length) queryClient.setQueryData(key, optimistic);
    }
    void bestEffort(
      "reorder sidebar pins",
      rpc.pins
        .reorder({ pinIds })
        .then((next) => {
          if (editVersionRef.current === version) queryClient.setQueryData(key, next);
        })
        .catch((error) => {
          if (editVersionRef.current === version) {
            queryClient.setQueryData(key, previous);
          } else {
            void queryClient.invalidateQueries({ queryKey: key });
          }
          throw error;
        }),
    );
  };

  function movePin(sourceId: string, targetId: string) {
    if (sourceId === targetId) return;
    const ids = pins.map((pin) => pin.id);
    const from = ids.indexOf(sourceId);
    const to = ids.indexOf(targetId);
    if (from === -1 || to === -1) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    onReorder(next);
  }

  return (
    <div
      data-testid="sidebar-pinned-pages"
      className={`flex flex-col gap-0.5 ${mini ? "mb-1 border-b border-sidebar-border pb-2" : "mb-1"}`}
    >
      {mini ? null : (
        <div className="px-2.5 py-1.5 text-body-sm text-muted-foreground">
          <Trans>Pinned</Trans>
        </div>
      )}
      {pins.map((pin) => {
        const label = pinLabel(pin);
        const isDropTarget = dropId === pin.id && draggedId !== pin.id;
        const row = (
          <ContextMenu key={pin.id}>
            <ContextMenuTrigger
              render={
                <button
                  type="button"
                  draggable={!mini}
                  onDragStart={(event) => {
                    setDraggedId(pin.id);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(event) => {
                    if (!draggedId || draggedId === pin.id) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    if (dropId !== pin.id) setDropId(pin.id);
                  }}
                  onDragLeave={() => {
                    if (dropId === pin.id) setDropId(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (draggedId) movePin(draggedId, pin.id);
                    setDraggedId(null);
                    setDropId(null);
                  }}
                  onDragEnd={() => {
                    setDraggedId(null);
                    setDropId(null);
                  }}
                  onClick={() => onOpen(pin)}
                  aria-label={mini ? label : undefined}
                  className={
                    mini
                      ? "mx-auto flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                      : `flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-body text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${isDropTarget ? "bg-sidebar-accent" : ""}`
                  }
                />
              }
            >
              {pin.collection ? (
                <Table2
                  size={15}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground"
                />
              ) : (
                <FileText
                  size={15}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground"
                />
              )}
              {mini ? null : <span className="min-w-0 truncate">{label}</span>}
            </ContextMenuTrigger>
            <ContextMenuContent aria-label={t`Actions for ${label}`}>
              <ContextMenuItem onClick={() => onUnpin(pin)}>
                <PinOff size={14} strokeWidth={1.75} aria-hidden="true" />
                <Trans>Unpin</Trans>
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
        return mini ? (
          <IconTooltip key={pin.id} label={label} side="inline-end">
            {row}
          </IconTooltip>
        ) : (
          row
        );
      })}
    </div>
  );
}
