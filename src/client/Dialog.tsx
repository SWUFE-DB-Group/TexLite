import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import { LoaderCircle, Minimize2, X } from "lucide-react";

interface ModalProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  onOpenChange: (open: boolean) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onCloseAutoFocus?: (event: Event) => void;
  dismissOnOutsideClick?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  headerActions?: ReactNode;
  hideCloseTooltip?: boolean;
  wide?: boolean;
  extraWide?: boolean;
  className?: string;
  variant?: "drawer" | "fullscreen";
  /** Enables pointer dragging from the title bar for large workspace dialogs. */
  draggable?: boolean;
}

interface DragOffset { x: number; y: number }
interface DragState extends DragOffset { pointerId: number; clientX: number; clientY: number; started: boolean }

const DIALOG_DRAG_THRESHOLD_PX = 4;

export function Modal({ open, title, description, onOpenChange, onEscapeKeyDown, onCloseAutoFocus, dismissOnOutsideClick = true, children, footer, headerActions, hideCloseTooltip, wide, extraWide, className, variant, draggable = false }: ModalProps) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<DragState | null>(null);
  const [offset, setOffset] = useState<DragOffset>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (open) return;
    dragState.current = null;
    setDragging(false);
    setOffset({ x: 0, y: 0 });
  }, [open]);

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggable || dragState.current || event.button !== 0 || event.pointerType === "touch" || isInteractiveTarget(event.target)) return;
    dragState.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, ...offset, started: false };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragState.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const element = contentRef.current;
    if (!element) return;
    const dx = event.clientX - state.clientX;
    const dy = event.clientY - state.clientY;
    if (!state.started) {
      if (Math.hypot(dx, dy) < DIALOG_DRAG_THRESHOLD_PX) return;
      state.started = true;
      setDragging(true);
    }
    const rect = element.getBoundingClientRect();
    const maxX = Math.max(0, (window.innerWidth - rect.width) / 2 - 12);
    const maxY = Math.max(0, (window.innerHeight - rect.height) / 2 - 12);
    setOffset({
      x: clamp(state.x + dx, -maxX, maxX),
      y: clamp(state.y + dy, -maxY, maxY)
    });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragState.current;
    if (state?.pointerId !== event.pointerId) return;
    dragState.current = null;
    if (state.started) setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const contentStyle = draggable ? {
    "--dialog-drag-x": `${offset.x}px`,
    "--dialog-drag-y": `${offset.y}px`
  } as CSSProperties : undefined;
  const fullscreen = variant === "fullscreen";
  const CloseIcon = fullscreen ? Minimize2 : X;
  const closeLabel = t(fullscreen ? "common.exitFullscreen" : "common.close");
  const close = <DialogPrimitive.Close className="dialog-close" aria-label={closeLabel} data-tooltip={fullscreen && !hideCloseTooltip ? closeLabel : undefined}>
    <CloseIcon size={16} aria-hidden="true" />
  </DialogPrimitive.Close>;

  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={`dialog-overlay${variant ? ` dialog-${variant}-overlay` : ""}`} />
      <DialogPrimitive.Content ref={contentRef} style={contentStyle} onEscapeKeyDown={onEscapeKeyDown} onCloseAutoFocus={onCloseAutoFocus}
        onPointerDownOutside={dismissOnOutsideClick ? undefined : (event) => event.preventDefault()}
        data-dragging={dragging || undefined} className={`dialog-content${variant ? ` dialog-${variant}` : ""}${wide ? " dialog-wide" : ""}${extraWide ? " dialog-extra-wide" : ""}${draggable ? " dialog-draggable" : ""}${className ? ` ${className}` : ""}`}>
        <div className={`dialog-header${draggable ? " dialog-drag-handle" : ""}`} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
          <div><DialogPrimitive.Title>{title}</DialogPrimitive.Title>
            {description && <DialogPrimitive.Description>{description}</DialogPrimitive.Description>}
          </div>
          {headerActions ? <div className="dialog-header-actions">{headerActions}{close}</div> : close}
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-footer">{footer}</div>}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("button, a, input, select, textarea, [data-dialog-no-drag]"));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function ConfirmDialog({ open, title, description, confirmLabel, danger, onCancel, onConfirm, onCloseAutoFocus, error, busy = false, children, className }: {
  open: boolean; title: string; description: ReactNode; confirmLabel?: string; danger?: boolean;
  onCancel: () => void; onConfirm: () => void; error?: string; busy?: boolean; children?: ReactNode; className?: string;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  return <Modal open={open} className={className} title={title} description={description} onCloseAutoFocus={onCloseAutoFocus}
    onOpenChange={(next) => { if (!next && !busy) onCancel(); }} footer={<>
    <button disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
    <button className={danger ? "danger" : "primary"} disabled={busy} aria-busy={busy} onClick={onConfirm}>{busy && <LoaderCircle className="spin" size={14} />}{confirmLabel ?? t("common.remove")}</button>
  </>}><>{error && <p className="error dialog-error">{error}</p>}{children ?? <div />}</></Modal>;
}
