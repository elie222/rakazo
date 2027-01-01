// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useColumnDrag } from "./use-column-drag";

type Item = { id: string; column: string };

function TestBoard({
  items,
  disabled = false,
  onMove,
}: {
  items: Item[];
  disabled?: boolean;
  onMove?: (id: string, column: string) => void;
}) {
  const drag = useColumnDrag({
    dragType: "application/x-test-card",
    disabled,
    getItemColumn: (id) => items.find((item) => item.id === id)?.column,
    onMove,
  });

  return (
    <div>
      {["open", "done"].map((column) => (
        <section
          key={column}
          data-column={column}
          data-drop-target={String(drag.isDropTarget(column))}
          {...drag.columnProps(column)}
        >
          <span data-child={column}>{column}</span>
          {items
            .filter((item) => item.column === column)
            .map((item) => (
              <button key={item.id} type="button" data-card={item.id} {...drag.cardProps(item.id)}>
                {item.id}
              </button>
            ))}
        </section>
      ))}
    </div>
  );
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: "none",
    dropEffect: "none",
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
    getData: (type: string) => store.get(type) ?? "",
  };
}

function dragEvent(
  type: string,
  dataTransfer: ReturnType<typeof makeDataTransfer>,
  relatedTarget?: EventTarget | null,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  if (relatedTarget !== undefined) {
    Object.defineProperty(event, "relatedTarget", { value: relatedTarget });
  }
  return event;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("useColumnDrag", () => {
  it("highlights a valid target column, ignores same-column drops, and calls onMove on drop", async () => {
    const onMove = vi.fn();
    await act(async () =>
      root.render(<TestBoard items={[{ id: "card-1", column: "open" }]} onMove={onMove} />),
    );

    const card = host.querySelector<HTMLButtonElement>("[data-card='card-1']")!;
    const openCol = host.querySelector<HTMLElement>("[data-column='open']")!;
    const doneCol = host.querySelector<HTMLElement>("[data-column='done']")!;
    const doneChild = host.querySelector<HTMLElement>("[data-child='done']")!;
    expect(card.draggable).toBe(true);

    const dt = makeDataTransfer();
    await act(async () => {
      card.dispatchEvent(dragEvent("dragstart", dt));
    });

    // Same column is not a valid drop target.
    await act(async () => {
      openCol.dispatchEvent(dragEvent("dragover", dt));
    });
    expect(openCol.dataset.dropTarget).toBe("false");

    // Another column highlights and stays highlighted when leaving into its own child.
    await act(async () => {
      doneCol.dispatchEvent(dragEvent("dragover", dt));
    });
    expect(doneCol.dataset.dropTarget).toBe("true");

    await act(async () => {
      doneCol.dispatchEvent(dragEvent("dragleave", dt, doneChild));
    });
    expect(doneCol.dataset.dropTarget).toBe("true");

    await act(async () => {
      doneCol.dispatchEvent(dragEvent("drop", dt));
    });
    expect(onMove).toHaveBeenCalledWith("card-1", "done");
    expect(doneCol.dataset.dropTarget).toBe("false");
  });

  it("disables dragging when disabled or without onMove", async () => {
    await act(async () =>
      root.render(<TestBoard items={[{ id: "card-1", column: "open" }]} disabled />),
    );
    const card = host.querySelector<HTMLButtonElement>("[data-card='card-1']")!;
    expect(card.draggable).toBe(false);
  });

  it.each(["done", undefined])(
    "ends the drag when the source column changes to %s",
    async (column) => {
      const onMove = vi.fn();
      const items = [{ id: "a", column: "open" }];
      const render = async (rows: Item[]) => {
        await act(async () => root.render(<TestBoard items={rows} onMove={onMove} />));
      };
      await render(items);
      const card = host.querySelector<HTMLElement>("[data-card='a']")!;
      const done = host.querySelector<HTMLElement>("[data-column='done']")!;
      const transfer = makeDataTransfer();
      await act(async () => {
        card.dispatchEvent(dragEvent("dragstart", transfer));
      });
      await act(async () => {
        done.dispatchEvent(dragEvent("dragover", transfer));
      });
      expect(done.dataset.dropTarget).toBe("true");

      await render(column ? [{ id: "a", column }] : []);
      // The original button no longer bubbles dragend to the React root.
      await act(async () => {
        card.dispatchEvent(dragEvent("dragend", transfer));
      });
      await render(items);
      expect(done.dataset.dropTarget).toBe("false");
      expect(onMove).not.toHaveBeenCalled();
    },
  );
});
