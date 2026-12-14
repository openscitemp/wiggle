export function mountWidgetDock(menu, dock, redraw) {
  const stack = dock.querySelector(".widget-stack");
  const sheet = dock.querySelector(".widget-sheet");
  const handle = dock.querySelector(".drawer-handle");
  const widgets = Array.from(menu.querySelectorAll("input[aria-controls]"), (input) => ({
    input,
    panel: document.getElementById(input.getAttribute("aria-controls")),
    views: input.dataset.views?.split(" "),
  }));
  let view;

  function syncHandle() {
    const expanded = dock.scrollTop > 2;
    if (String(expanded) === handle.getAttribute("aria-expanded")) return;
    handle.setAttribute("aria-expanded", String(expanded));
    handle.setAttribute("aria-label", expanded ? "Collapse widgets" : "Expand widgets");
  }

  function update(nextView = view) {
    view = nextView;
    for (const { input, panel, views } of widgets) {
      input.disabled = views ? !views.includes(view) : false;
      panel.hidden = input.disabled || !input.checked;
    }
    const empty = widgets.every(({ panel }) => panel.hidden);
    if (empty) dock.scrollTop = 0;
    dock.hidden = empty;
    syncHandle();
    redraw();
  }

  for (const { input, panel } of widgets) {
    input.addEventListener("change", () => {
      if (input.checked) stack.append(panel);
      update();
    });
  }

  const mobile = window.matchMedia("(max-width: 640px), (max-width: 950px) and (max-height: 500px) and (pointer: coarse)");
  mobile.addEventListener("change", () => {
    dock.scrollTop = 0;
    syncHandle();
  });
  dock.addEventListener("scroll", syncHandle, { passive: true });
  handle.addEventListener("click", () => {
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    if (dock.scrollTop > 2) dock.scrollTo({ top: 0, behavior });
    else sheet.scrollIntoView({ block: "start", behavior });
  });

  return update;
}
