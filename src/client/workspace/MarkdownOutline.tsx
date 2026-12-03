import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { ListTree, X } from "lucide-react";
import { useTranslation } from "react-i18next";

interface Heading { element: HTMLElement; title: string; level: number }
type Opening = "hover" | "pinned";

function readHeading(element: HTMLElement): Heading {
  let titleNode = element;
  if (element.querySelector(".markdown-math, img")) {
    titleNode = element.cloneNode(true) as HTMLElement;
    for (const math of titleNode.querySelectorAll(".markdown-math")) {
      math.replaceWith(math.querySelector("annotation")?.textContent ?? math.textContent ?? "");
    }
    for (const image of titleNode.querySelectorAll("img")) image.replaceWith(image.alt);
  }
  return { element, title: (titleNode.textContent ?? "").trim().replace(/\s+/g, " "), level: Number(element.tagName[1]) };
}

/** A local table of contents for the rendered document, not the editor's source outline. */
export function MarkdownOutline({ scroller, source }: { scroller: RefObject<HTMLDivElement | null>; source: string }) {
  const { t } = useTranslation();
  const id = useId();
  const label = t("editor.markdown.outline");
  const layer = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerInside = useRef(false);
  const suppressHover = useRef(false);
  const jump = useRef<{ index: number; scrollTop: number } | null>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState<Opening | null>(null);

  useLayoutEffect(() => {
    const container = scroller.current;
    const content = container?.querySelector(".workspace-markdown");
    const entries = [...(content?.querySelectorAll<HTMLElement>(":is(h1,h2,h3,h4,h5,h6)[data-source-line]") ?? [])]
      .map(readHeading).filter((entry) => entry.title);
    setHeadings(entries);
    jump.current = null;
    if (!container || !content || !entries.length) {
      clearTimeout(timer.current);
      pointerInside.current = suppressHover.current = false;
      setOpening(null);
      return;
    }
    const update = () => {
      if (jump.current?.scrollTop === container.scrollTop) { setActive(jump.current.index); return; }
      jump.current = null;
      if (container.scrollHeight > container.clientHeight && container.scrollTop + container.clientHeight >= container.scrollHeight - 1) {
        setActive(entries.length - 1);
        return;
      }
      const top = container.getBoundingClientRect().top + 24;
      let lo = 0, hi = entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (entries[mid].element.getBoundingClientRect().top <= top) lo = mid + 1;
        else hi = mid;
      }
      setActive(Math.max(0, lo - 1));
    };
    let frame: number | undefined;
    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; update(); });
    };
    container.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(container);
    resize.observe(content);
    update();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect();
      container.removeEventListener("scroll", schedule);
    };
  }, [scroller, source]);

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!opening) return;
    const owner = layer.current?.ownerDocument;
    if (!owner) return;
    const dismissOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !layer.current?.contains(event.target)) {
        clearTimeout(timer.current);
        setOpening(null);
      }
    };
    const dismissHoverOnEscape = (event: globalThis.KeyboardEvent) => {
      if (opening !== "hover" || event.key !== "Escape" || event.isComposing || event.defaultPrevented
        || !(event.target instanceof Node) || !scroller.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      suppressHover.current = pointerInside.current;
      clearTimeout(timer.current);
      setOpening(null);
    };
    owner.addEventListener("pointerdown", dismissOutside, true);
    owner.addEventListener("keydown", dismissHoverOnEscape, true);
    return () => {
      owner.removeEventListener("pointerdown", dismissOutside, true);
      owner.removeEventListener("keydown", dismissHoverOnEscape, true);
    };
  }, [opening, scroller]);

  useLayoutEffect(() => {
    if (!opening || !list.current) return;
    const item = list.current.querySelector<HTMLButtonElement>('button[aria-current="location"]') ?? list.current.querySelector("button");
    if (!item) return;
    const overflow = item.getBoundingClientRect().bottom - list.current.getBoundingClientRect().bottom;
    if (overflow > 0) list.current.scrollTop += overflow;
    if (opening === "pinned") item.focus({ preventScroll: true });
  }, [opening]);

  if (!headings.length) return null;

  const close = (restoreFocus = false) => {
    clearTimeout(timer.current);
    suppressHover.current = pointerInside.current;
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    setOpening(null);
  };
  const enter = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    pointerInside.current = true;
    clearTimeout(timer.current);
    if (!opening && !suppressHover.current) timer.current = setTimeout(() => setOpening("hover"), 120);
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    pointerInside.current = false;
    clearTimeout(timer.current);
    suppressHover.current = false;
    if (opening === "hover") timer.current = setTimeout(() => {
      if (!panel.current?.contains(panel.current.ownerDocument.activeElement)) setOpening(null);
    }, 160);
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!opening || event.isDefaultPrevented() || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); return; }
    if (!list.current?.contains(event.target as Node) || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const items = [...list.current.querySelectorAll("button")];
    const index = items.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    items[next]?.focus();
  };
  const select = (heading: Heading, index: number) => {
    const container = scroller.current;
    if (!container?.contains(heading.element)) return;
    container.scrollTop += heading.element.getBoundingClientRect().top - container.getBoundingClientRect().top - 16;
    jump.current = { index, scrollTop: container.scrollTop };
    setActive(index);
    close(true);
  };
  const base = headings.reduce((level, heading) => Math.min(level, heading.level), 6);
  const count = Math.min(headings.length, 8);
  const mark = Math.round(active * (count - 1) / Math.max(1, headings.length - 1));

  return <div ref={layer} className="markdown-outline" onPointerEnter={enter} onPointerLeave={leave} onKeyDown={keyDown}
    onBlur={(event) => { if (opening && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <button type="button" ref={trigger} className="markdown-outline-trigger" aria-label={label} aria-expanded={opening !== null}
      aria-controls={opening ? id : undefined} onClick={() => {
        if (opening === "pinned") close();
        else { clearTimeout(timer.current); setOpening("pinned"); }
      }}>
      <ListTree size={15} aria-hidden="true" />
      <span className="markdown-outline-marks" aria-hidden="true">{Array.from({ length: count }, (_, index) => {
        const heading = headings[Math.round(index * (headings.length - 1) / Math.max(1, count - 1))];
        return <span key={index} className={index === mark ? "is-current" : undefined} style={{ width: 12 - 2 * Math.min(heading.level - base, 3) }} />;
      })}</span>
    </button>
    {opening && <nav ref={panel} id={id} className="markdown-outline-panel" aria-label={label}>
      <div className="markdown-outline-heading"><span>{label}</span><button type="button" className="markdown-outline-close" aria-label={t("common.close")} onClick={() => close(true)}><X size={14} aria-hidden="true" /></button></div>
      <ol ref={list} className="markdown-outline-list">{headings.map((heading, index) => <li key={index} style={{ "--markdown-outline-level": heading.level - base } as CSSProperties}>
        <button type="button" className="markdown-outline-item" title={heading.title} aria-current={index === active ? "location" : undefined} onClick={() => select(heading, index)}>{heading.title}</button>
      </li>)}</ol>
    </nav>}
  </div>;
}
