/**
 * The goods in the hero's "Sell ___ with the network off" line: the same ones
 * the try-it demo sells. Kept apart from `hero-rotator`, so the page can show
 * the first word at once without pulling `motion` into the first bundle.
 */
export const HERO_GOODS = ['cement', 'rice', 'cooking oil', 'roofing sheets', 'paint'] as const;

/** The static stand-in: shown while the rotator loads, and kept for people who ask for less motion. */
export function HeroWord() {
  return <span className="inline-block rounded-[0.16em] bg-violet px-[0.28em] py-[0.1em] text-white">{HERO_GOODS[0]}</span>;
}
