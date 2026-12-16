/** Prints an amount held in integer minor units (bigint pesewas), never a float. */
export function formatMinor(minor: bigint, scale = 100n): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % scale).toString().padStart(scale.toString().length - 1, '0');
  return `${neg ? '−' : ''}GH₵ ${whole}.${frac}`;
}
