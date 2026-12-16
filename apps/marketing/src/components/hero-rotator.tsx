import { useReducedMotion } from 'motion/react';
import RotatingText from '@/components/bits/rotating-text';
import { HERO_GOODS, HeroWord } from '@/components/hero-word';

/** Rotates the goods in the hero line; loaded lazily from the home page. */

/** The site's violet as a literal: the highlight works out its text colour from it. */
const VIOLET = '#6b5ce7';

export default function HeroRotator() {
  const reduce = useReducedMotion();
  if (reduce) return <HeroWord />;
  return (
    <RotatingText
      texts={[...HERO_GOODS]}
      effect="slide"
      highlight
      highlightColor={VIOLET}
      rotationInterval={2200}
      staggerDuration={0.02}
      staggerFrom="last"
      pauseOnHover
      mainClassName="text-white"
    />
  );
}
