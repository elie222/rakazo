const notch = document.getElementById("notch");
const count = document.getElementById("count");
const rows = document.getElementById("rows");

function span(className, text) {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
}

// A physical notch is a cutout the page cannot draw in: the pill starts below it.
window.rakazoNotch.onEdge((edge) => {
  const root = document.documentElement;
  root.dataset.edge = edge.kind;
  if (edge.kind === "notch") {
    root.style.setProperty("--notch-width", `${edge.notch.width}px`);
    root.style.setProperty("--notch-height", `${edge.notch.height}px`);
  }
});

window.rakazoNotch.onState((state) => {
  notch.hidden = state === null;
  if (state === null) return;
  // The count is a number, so it needs no translation; the rows arrive in the app's language.
  count.textContent = String(state.count);
  rows.replaceChildren(
    ...state.rows.map((row) => {
      const item = document.createElement("li");
      item.className = "row";
      item.dataset.status = row.status;
      item.append(span("title", row.title), span("line", row.line));
      return item;
    }),
  );
});
