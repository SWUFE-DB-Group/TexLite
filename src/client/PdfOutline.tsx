import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { ListTree, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PdfOutlineEntry } from "./pdfBookmarks";

interface OutlineOpening { trigger: "toolbar" | "rail"; pinned: boolean }

export function PdfOutline({ stage, entries, activeId, onSelect }: {
  stage: HTMLElement;
  entries: readonly PdfOutlineEntry[];
  activeId: number | null;
  onSelect: (id: number) => void;
}) {
  const { t } = useTranslation();
  const label = t("editor.pdfOutline");
  const id = useId();
  const toolbar = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suppressHover = useRef(false);
  const [opening, setOpening] = useState<OutlineOpening | null>(null);
  const cancelHoverTimer = () => { clearTimeout(hoverTimer.current); hoverTimer.current = undefined; };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);

  const isInside = (target: Node) => [toolbar.current, rail.current, panel.current].some((element) => element?.contains(target));
  useEffect(() => {
    if (!opening) return;
    const owner = stage.ownerDocument;
    const onOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !isInside(event.target)) { cancelHoverTimer(); setOpening(null); }
    };
    const onHoverEscape = (event: globalThis.KeyboardEvent) => {
      if (opening.pinned || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const dialog = event.target instanceof Element ? event.target.closest('[role="dialog"], [role="alertdialog"]') : null;
      if (dialog && !dialog.contains(stage)) return;
      event.preventDefault();
      event.stopPropagation();
      suppressHover.current = true;
      cancelHoverTimer();
      if (panel.current?.contains(owner.activeElement)) {
        rail.current?.focus({ preventScroll: true });
        if (owner.activeElement !== rail.current) toolbar.current?.focus({ preventScroll: true });
      }
      setOpening(null);
    };
    owner.addEventListener("pointerdown", onOutside, true);
    if (!opening.pinned) owner.addEventListener("keydown", onHoverEscape, true);
    return () => {
      owner.removeEventListener("pointerdown", onOutside, true);
      owner.removeEventListener("keydown", onHoverEscape, true);
    };
  }, [opening, stage]);

  useLayoutEffect(() => {
    if (!opening || !list.current) return;
    const active = list.current.querySelector<HTMLButtonElement>('button[aria-current="location"]') ?? list.current.querySelector("button");
    if (!active) return;
    const viewport = list.current.getBoundingClientRect();
    const bounds = active.getBoundingClientRect();
    if (bounds.bottom > viewport.bottom) list.current.scrollTop += bounds.bottom - viewport.bottom + 6;
    if (opening.pinned) active.focus({ preventScroll: true });
  }, [opening]);

  const close = (restoreFocus = false) => {
    cancelHoverTimer();
    if (restoreFocus) {
      const first = opening?.trigger === "rail" ? rail.current : toolbar.current;
      const second = first === rail.current ? toolbar.current : rail.current;
      first?.focus({ preventScroll: true });
      if (stage.ownerDocument.activeElement !== first) second?.focus({ preventScroll: true });
    }
    setOpening(null);
  };
  const toggle = (trigger: OutlineOpening["trigger"]) => {
    cancelHoverTimer();
    setOpening((previous) => previous?.pinned && previous.trigger === trigger ? null : { trigger, pinned: true });
  };
  const enterRail = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    cancelHoverTimer();
    if (!opening && !suppressHover.current) hoverTimer.current = setTimeout(() => setOpening({ trigger: "rail", pinned: false }), 120);
  };
  const leaveRail = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    suppressHover.current = false;
    cancelHoverTimer();
    if (opening && !opening.pinned) hoverTimer.current = setTimeout(() => {
      if (!panel.current?.contains(stage.ownerDocument.activeElement)) setOpening(null);
    }, 160);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!opening || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close(true);
      return;
    }
    if (!panel.current?.contains(event.target as Node) || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    if (!buttons.length) return;
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowUp" ? (index < 0 ? buttons.length - 1 : Math.max(0, index - 1)) : Math.min(buttons.length - 1, index + 1);
    event.preventDefault();
    buttons[next].focus();
  };

  // Keep the collapsed rail a quiet hint even for a thesis with many headings.
  const count = Math.min(entries.length, 10);
  const activeIndex = entries.findIndex((entry) => entry.id === activeId);
  const activeMark = activeIndex < 0 ? -1 : Math.round(activeIndex * (count - 1) / Math.max(1, entries.length - 1));

  return <>
    <button type="button" className="pdf-outline-toolbar-trigger" ref={toolbar} aria-label={label} title={label}
      aria-expanded={Boolean(opening)} aria-controls={opening ? id : undefined} onClick={() => toggle("toolbar")} onKeyDown={onKeyDown}>
      <ListTree size={15} aria-hidden="true" />
      <span className="pdf-outline-toolbar-label" aria-hidden="true">{t("common.outline")}</span>
    </button>
    {createPortal(<div className="pdf-outline-layer" data-origin={opening?.trigger} onPointerEnter={enterRail} onPointerLeave={leaveRail} onKeyDown={onKeyDown}
      onBlur={(event) => { if (opening && event.relatedTarget instanceof Node && !isInside(event.relatedTarget)) close(); }}>
      <button type="button" className="pdf-outline-rail" ref={rail} aria-label={label}
        aria-expanded={Boolean(opening)} aria-controls={opening ? id : undefined} onClick={() => toggle("rail")}>
        <ListTree className="pdf-outline-rail-icon" size={12} aria-hidden="true" />
        {Array.from({ length: count }, (_, index) => {
          const entry = entries[Math.round(index * (entries.length - 1) / Math.max(1, count - 1))];
          return <span key={index} aria-hidden="true" className={index === activeMark ? "is-current" : undefined}
            style={{ "--pdf-outline-mark-width": `${11 - 2 * Math.min(entry.depth, 2)}px` } as CSSProperties} />;
        })}
      </button>
      {opening && <nav ref={panel} id={id} className="pdf-outline-panel" aria-label={label}>
        <div className="pdf-outline-heading"><span>{label}</span>
          <button type="button" className="pdf-outline-close" aria-label={t("common.close")} title={t("common.close")} onClick={() => close(true)}><X size={14} aria-hidden="true" /></button>
        </div>
        <ol ref={list} className="pdf-outline-list">
          {entries.map((entry) => <li key={entry.id} style={{ "--pdf-outline-level": Math.min(entry.depth, 5) } as CSSProperties}>
            {entry.destination ? <button type="button" className="pdf-outline-item" aria-current={entry.id === activeId ? "location" : undefined}
              title={entry.title} onClick={() => { close(true); onSelect(entry.id); }}><span>{entry.title}</span></button>
              : <span className="pdf-outline-item pdf-outline-group">{entry.title}</span>}
          </li>)}
        </ol>
      </nav>}
    </div>, stage)}
  </>;
}
