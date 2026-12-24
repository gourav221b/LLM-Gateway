/**
 * Budget headroom signalling.
 *
 * reserve.lua already returns the team's remaining budget, so warning a
 * caller before it hits the wall costs nothing extra -- no second Redis
 * call, no new key. Without this a team's first signal that it is out of
 * money is a hard 429 mid-workload.
 */

const WARN_FRACTION_REMAINING = 0.2;

export interface BudgetSignal {
  fractionRemaining: number;
  /** True once spend has crossed the warning threshold. */
  warn: boolean;
}

export function budgetSignal(remainingMicros: number, totalMicros: number): BudgetSignal {
  // An unlimited (0) budget has no headroom to report.
  if (totalMicros <= 0) return { fractionRemaining: 1, warn: false };
  const fraction = Math.max(0, Math.min(1, remainingMicros / totalMicros));
  return { fractionRemaining: fraction, warn: fraction <= WARN_FRACTION_REMAINING };
}

/** Rounded to 4dp: a header, not an accounting record. */
export function formatFraction(fraction: number): string {
  return fraction.toFixed(4);
}
