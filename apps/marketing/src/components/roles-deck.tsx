import type { ComponentType, Ref } from 'react';
import CardSwap, { Card, type CardSwapHandle } from '@/components/bits/card-swap';

/**
 * The role screens as a deck you can flick through (React Bits' CardSwap).
 * Wide screens only: the roles section loads it lazily and keeps the single
 * flat picture below 1024px, where a scaled-down deck would be unreadable.
 */

export interface DeckRole {
  key: string;
  tab: string;
  picture: ComponentType;
}

export default function RolesDeck({
  roles,
  autoplay,
  onChange,
  onCardClick,
  handle,
}: {
  roles: readonly DeckRole[];
  autoplay: boolean;
  onChange: (index: number) => void;
  onCardClick: (index: number) => void;
  handle: Ref<CardSwapHandle>;
}) {
  return (
    <CardSwap
      ref={handle}
      label="Screens for each role. Use the arrow keys to move through them."
      theme="light"
      width={440}
      height={340}
      cardDistance={30}
      verticalDistance={34}
      depth={70}
      skewDegrees={4}
      visibleCards={3}
      cardRadius={16}
      delay={5000}
      autoplay={autoplay}
      hoverSpread={0.08}
      parallax={0.3}
      dim={0.35}
      onChange={onChange}
      onCardClick={onCardClick}
    >
      {roles.map((r) => (
        <Card key={r.key} className="p-5" aria-hidden="true">
          <p className="mb-3 text-xs font-medium text-muted-foreground">{r.tab}</p>
          <r.picture />
        </Card>
      ))}
    </CardSwap>
  );
}
