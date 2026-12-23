"use client";

import type { CSSProperties, ReactNode } from "react";

/** A control to slide, like a volume: a raised part that grows along a recessed track. Works with the keyboard, too. */
export function Slide({
  label,
  value,
  most,
  least = 0,
  step = 1,
  disabled,
  says,
  onChange,
  children,
  end
}: {
  /** What it changes, for those who cannot see it. */
  label: string;
  value: number;
  least?: number;
  most: number;
  step?: number;
  disabled?: boolean;
  /** The value in words, when the number alone says little. */
  says?: string;
  onChange: (value: number) => void;
  /** Shown on the raised part. */
  children: ReactNode;
  /** Shown at the end of the track. */
  end?: ReactNode;
}) {
  const at = most > least ? (value - least) / (most - least) : 1;
  return (
    <div className="slide" style={{ "--at": at } as CSSProperties} data-full={at === 1}>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={says}
        min={least}
        max={most}
        step={step}
        value={value}
        disabled={disabled}
        onChange={event => onChange(Number(event.target.value))}
      />
      <div className="slide-end" aria-hidden="true">
        {end}
      </div>
      <div className="slide-thumb" aria-hidden="true">
        {children}
      </div>
    </div>
  );
}
