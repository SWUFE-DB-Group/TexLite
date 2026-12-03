import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import * as Popover from "@radix-ui/react-popover";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

type HexColor = `#${string}`;
type Hsv = { hue: number; saturation: number; brightness: number };
const clamp = (value: number, max = 1) => Math.min(max, Math.max(0, value));

function hsvFromHex(hex: string, previousHue = 0): Hsv {
  const [r, g, b] = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  const sector = !delta ? 0 : max === r ? (g - b) / delta : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { hue: delta ? (sector * 60 + 360) % 360 : previousHue, saturation: max ? delta / max : 0, brightness: max };
}

function hexFromHsv({ hue, saturation, brightness }: Hsv): HexColor {
  const channel = (offset: number) => {
    const k = (offset + hue / 60) % 6;
    const value = brightness - brightness * saturation * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(255 * value).toString(16).padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

export function ProjectIconColorPicker({ value, open, onOpenChange, disabled, onChange }: {
  value: string; open: boolean; onOpenChange: (open: boolean) => void; disabled?: boolean; onChange: (color: HexColor) => void;
}) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = trigger.current?.closest<HTMLElement>('[role="dialog"]');
  const dialogBody = trigger.current?.closest<HTMLElement>(".dialog-body");
  const label = t("projectIcons.customColor");
  return <Popover.Root open={open && !disabled} onOpenChange={onOpenChange} modal={false}>
    <Popover.Trigger asChild>
      <button type="button" ref={trigger} className="project-icon-custom-color" disabled={disabled}>
        <span className="project-color-preview" style={{ backgroundColor: value }} aria-hidden="true" />
        {label}
      </button>
    </Popover.Trigger>
    <Popover.Portal container={dialog}>
      <Popover.Content className="project-color-picker" aria-label={label} align="start" sideOffset={8} collisionPadding={8}
        collisionBoundary={dialogBody} hideWhenDetached>
        <div className="project-color-picker-header"><strong>{label}</strong><Popover.Close type="button" aria-label={t("common.close")}><X size={15} aria-hidden="true" /></Popover.Close></div>
        <ColorControls value={value} onChange={onChange} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

function ColorControls({ value, onChange }: { value: string; onChange: (color: HexColor) => void }) {
  const { t } = useTranslation();
  const [hsv, setHsv] = useState(() => hsvFromHex(value));
  const [hexDraft, setHexDraft] = useState(value);
  const { hue, saturation, brightness } = hsv;
  const preview = hexFromHsv(hsv);
  const theta = hue * Math.PI / 180;
  const update = (next: Hsv) => {
    const hex = hexFromHsv(next);
    setHsv(next);
    setHexDraft(hex);
    if (hex !== value) onChange(hex);
  };
  const dragHandlers = (mode: "wheel" | "plane") => {
    const select = (event: PointerEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      if (mode === "plane") {
        update({ ...hsv, saturation: clamp(x), brightness: 1 - clamp(y) });
      } else {
        const dx = x - .5, dy = .5 - y;
        update({ ...hsv, hue: dx || dy ? (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360 : hue, saturation: clamp(2 * Math.hypot(dx, dy)) });
      }
    };
    return {
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        select(event);
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) select(event);
      }
    };
  };
  return <div className="project-color-controls" style={{
    "--project-color-hue": hue,
    "--project-color-gray": hexFromHsv({ ...hsv, saturation: 0 }),
    "--project-color-saturated": hexFromHsv({ ...hsv, saturation: 1 }),
    "--project-color-bright": hexFromHsv({ ...hsv, brightness: 1 })
  } as CSSProperties}>
    <div className="project-color-surfaces" aria-hidden="true">
      <div className="project-color-wheel" {...dragHandlers("wheel")}>
        <span className="project-color-cursor" style={{ left: `${50 + 50 * saturation * Math.cos(theta)}%`, top: `${50 - 50 * saturation * Math.sin(theta)}%` }} />
      </div>
      <div className="project-color-plane" {...dragHandlers("plane")}>
        <span className="project-color-cursor" style={{ left: `${saturation * 100}%`, top: `${(1 - brightness) * 100}%` }} />
      </div>
    </div>
    {([
      ["hue", "H", 359, Math.min(359, Math.round(hue))],
      ["saturation", "S", 100, Math.round(saturation * 100)],
      ["brightness", "V", 100, Math.round(brightness * 100)]
    ] as const).map(([field, symbol, max, display]) => <label key={field} className="project-color-slider">
      <span aria-hidden="true">{symbol}</span>
      <input type="range" className={`project-color-slider-${field}`} aria-label={t(`projectIcons.${field}`)}
        aria-valuetext={`${display}${field === "hue" ? "°" : "%"}`}
        min={0} max={max} value={display}
        onChange={(event) => update({ ...hsv, [field]: Number(event.target.value) / (field === "hue" ? 1 : 100) })} />
      <span aria-hidden="true">{display}{field === "hue" ? "°" : "%"}</span>
    </label>)}
    <label className="project-color-hex">
      <span className="project-color-preview" style={{ backgroundColor: preview }} aria-hidden="true" />
      <span>HEX</span>
      <input type="text" aria-label={t("projectIcons.hexColor")} value={hexDraft} maxLength={7} autoComplete="off" spellCheck={false}
        onBlur={() => setHexDraft(preview)}
        onChange={(event) => {
          const draft = event.target.value;
          setHexDraft(draft);
          if (!/^#?[a-f0-9]{6}$/i.test(draft)) return;
          const hex: HexColor = `#${draft.replace(/^#/, "").toLowerCase()}`;
          setHsv(hsvFromHex(hex, hue));
          if (hex !== value) onChange(hex);
        }} />
    </label>
  </div>;
}
