export type ViewName = "flat" | "globe" | "section";

interface Widget {
  input: HTMLInputElement;
  panel: HTMLElement;
  views?: ViewName[];
}

function required<ElementType extends Element>(parent: ParentNode, selector: string): ElementType {
  const element = parent.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing interface element: ${selector}`);
  return element;
}

export function mountWidgetDock(menu: HTMLElement, dock: HTMLElement, redraw: () => void): (view: ViewName) => void {
  const stack = required<HTMLElement>(dock, ".widget-stack");
  const sheet = required<HTMLElement>(dock, ".widget-sheet");
  const handle = required<HTMLButtonElement>(dock, ".drawer-handle");
  const widgets: Widget[] = Array.from(menu.querySelectorAll<HTMLInputElement>("input[aria-controls]"), input => {
    const panelId = input.getAttribute("aria-controls");
    const panel = panelId ? document.getElementById(panelId) : null;
    if (!panel) throw new Error("A widget control refers to a missing panel.");
    return { input, panel, views: input.dataset.views?.split(" ") as ViewName[] | undefined };
  });
  let view: ViewName = "flat";

  const syncHandle = (): void => {
    const expanded = dock.scrollTop > 2;
    if (String(expanded) === handle.getAttribute("aria-expanded")) return;
    handle.setAttribute("aria-expanded", String(expanded));
    handle.setAttribute("aria-label", expanded ? "Collapse widgets" : "Expand widgets");
  };

  const update = (nextView: ViewName = view): void => {
    view = nextView;
    for (const widget of widgets) {
      widget.input.disabled = widget.views ? !widget.views.includes(view) : false;
      widget.panel.hidden = widget.input.disabled || !widget.input.checked;
    }
    const empty = widgets.every(widget => widget.panel.hidden);
    if (empty) dock.scrollTop = 0;
    dock.hidden = empty;
    syncHandle();
    redraw();
  };

  for (const widget of widgets) {
    widget.input.addEventListener("change", () => {
      if (widget.input.checked) stack.append(widget.panel);
      update();
    });
  }

  const mobile = window.matchMedia("(max-width: 640px), (pointer: coarse)");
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
