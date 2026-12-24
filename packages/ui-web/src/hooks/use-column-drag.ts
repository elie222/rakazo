import type { DragEvent } from "react";
import { useState } from "react";

export function useColumnDrag<ItemId extends string, ColumnId extends string>({
  dragType,
  disabled = false,
  getItemColumn,
  onMove,
}: {
  dragType: string;
  disabled?: boolean;
  getItemColumn: (id: ItemId) => ColumnId | undefined;
  onMove?: (id: ItemId, columnId: ColumnId) => void;
}) {
  const [source, setSource] = useState<{ id: ItemId; column: ColumnId } | null>(null);
  const draggedId = source?.id ?? null;
  const [destination, setDestination] = useState<ColumnId | null>(null);
  const active = !disabled && Boolean(onMove);
  const draggedColumn = draggedId !== null ? getItemColumn(draggedId) : undefined;

  function finishDrag() {
    setSource(null);
    setDestination(null);
  }

  // Moving or removing the source unmounts its button, so dragend may never reach React.
  if (source && draggedColumn !== source.column) finishDrag();

  function canDropOn(columnId: ColumnId): boolean {
    return (
      active && draggedId !== null && draggedColumn !== undefined && draggedColumn !== columnId
    );
  }

  function isDropTarget(columnId: ColumnId): boolean {
    return canDropOn(columnId) && destination === columnId;
  }

  function columnProps(columnId: ColumnId) {
    return {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!canDropOn(columnId)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDestination(columnId);
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setDestination((current) => (current === columnId ? null : current));
        }
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (
          !onMove ||
          !canDropOn(columnId) ||
          draggedId === null ||
          event.dataTransfer.getData(dragType) !== draggedId
        ) {
          return;
        }
        event.preventDefault();
        const movedId = draggedId;
        finishDrag();
        onMove(movedId, columnId);
      },
    };
  }

  function cardProps(itemId: ItemId) {
    return {
      draggable: active,
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (!active) return;
        const column = getItemColumn(itemId);
        if (column === undefined) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, itemId);
        setSource({ id: itemId, column });
      },
      onDragEnd: finishDrag,
    };
  }

  return {
    draggedId,
    isDropTarget,
    columnProps,
    cardProps,
  };
}
