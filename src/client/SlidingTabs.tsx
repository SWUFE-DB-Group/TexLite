import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";

/** Move only the underline. Wrapped rows and initial selection appear immediately. */
export function SlidingTabs(props: ComponentPropsWithoutRef<"div">) {
  const container = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const next = container.current?.querySelector<HTMLButtonElement>(':scope > button:is([aria-selected="true"], .active)') ?? null;
    const last = previous.current;
    if (last === next) return;
    previous.current = next;
    last?.removeAttribute("data-sliding");
    if (!last?.isConnected || !next || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const from = last.getBoundingClientRect();
    const to = next.getBoundingClientRect();
    if (!from.width || !to.width || Math.abs(from.bottom - to.bottom) > 2) return;
    next.style.setProperty("--slide-x", (from.left - to.left) + "px");
    next.style.setProperty("--slide-scale", String(from.width / to.width));
    next.setAttribute("data-sliding", "");
  });
  return <div {...props} ref={container} />;
}
