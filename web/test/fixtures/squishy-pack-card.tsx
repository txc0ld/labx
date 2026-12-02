import React from "react";
import { MembershipPackCard } from "../../components/ui/squishy-card-component";
import type { Pack, PackName } from "../../lib/seed";

type SquishyPackCardProps = {
  pack: Pick<Pack, "name" | "priceUsdc" | "bonusEntries" | "remaining">;
  feeUsdc: number;
  selected: boolean;
  disabled: boolean;
  onSelect: (pack: PackName) => void;
};

export function SquishyPackCard({ pack, feeUsdc, selected, disabled, onSelect }: SquishyPackCardProps) {
  return (
    <MembershipPackCard
      name={pack.name}
      price={String(pack.priceUsdc)}
      bonusEntries={pack.bonusEntries}
      remaining={pack.remaining}
      feeLabel={`${feeUsdc} USDC fee`}
      value={pack.name}
      selected={selected}
      disabled={disabled}
      onSelect={() => onSelect(pack.name)}
    />
  );
}
