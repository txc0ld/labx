"use client";

import { useRef, type CSSProperties, type PointerEvent, type ReactNode } from "react";

const EDGE = 4;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

/**
 * A control to slide, like a volume: a raised part that grows along a recessed track. It moves exactly as far as the finger that
 * holds it. Beside the raised part, it comes to the finger. For the keyboard and for screen readers it is a plain range.
 */
export function Slide({
  label,
  value,
  most,
  least = 0,
  disabled,
  says,
  onChange,
  onGrab,
  onTap,
  children,
  end
}: {
  /** What it changes, for those who cannot see it. */
  label: string;
  value: number;
  least?: number;
  most: number;
  disabled?: boolean;
  /** The value in words, when the number alone says little. */
  says?: string;
  onChange: (value: number) => void;
  /** Someone has taken hold of it. */
  onGrab?: () => void;
  /** Someone has pressed the raised part without moving it. */
  onTap?: () => void;
  /** Shown on the raised part. */
  children: ReactNode;
  /** Shown at the end of the track. */
  end?: ReactNode;
}) {
  const at = most > least ? (value - least) / (most - least) : 1;
  const range = useRef<HTMLInputElement>(null);
  const raised = useRef<HTMLDivElement>(null);
  const hold = useRef<{ x: number; at: number; room: number; still: boolean } | null>(null);

  const put = (next: number) => {
    const wanted = least + Math.round(clamp(next) * (most - least));
    if (wanted !== value) onChange(wanted);
  };
  function grab(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    onGrab?.();
    event.currentTarget.setPointerCapture(event.pointerId);
    range.current!.focus({ preventScroll: true });
    // The frame around it is for the keyboard. Browsers also draw it when a page sets the focus.
    range.current!.dataset.pressed = "true";
    const room = event.currentTarget.clientWidth - 2 * EDGE - parseFloat(getComputedStyle(raised.current!).minWidth);
    const beside = event.clientX - raised.current!.getBoundingClientRect().right;
    const from = beside > 0 ? clamp(at + (beside + 20) / room) : at;
    hold.current = { x: event.clientX, at: from, room, still: beside <= 0 };
    if (beside > 0) put(from);
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    const held = hold.current;
    if (!held) return;
    const by = event.clientX - held.x;
    if (Math.abs(by) > 3) held.still = false;
    if (!held.still) put(held.at + by / held.room);
  }
  function letGo() {
    if (hold.current?.still) onTap?.();
    hold.current = null;
  }

  return (
    <div
      className="slide"
      style={{ "--at": at } as CSSProperties}
      data-full={at === 1}
      data-disabled={disabled}
      onPointerDown={grab}
      onPointerMove={drag}
      onPointerUp={letGo}
      onPointerCancel={() => (hold.current = null)}
      // The range keeps the focus that a press gives it.
      onMouseDown={event => event.preventDefault()}
    >
      <input
        ref={range}
        type="range"
        aria-label={label}
        aria-valuetext={says}
        min={least}
        max={most}
        value={value}
        disabled={disabled}
        onChange={event => onChange(Number(event.target.value))}
        onKeyDown={event => delete event.currentTarget.dataset.pressed}
        onBlur={event => delete event.currentTarget.dataset.pressed}
      />
      <div className="slide-end" aria-hidden="true">
        {end}
      </div>
      <div ref={raised} className="slide-thumb" aria-hidden="true">
        {children}
      </div>
    </div>
  );
}
