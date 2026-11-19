/** Failed-payment retry schedule. retryDays = days after the FIRST failure. */
export function nextRetryAt(firstFailedAt: Date, attemptCount: number, retryDays: readonly number[]): Date | null {
  const idx = attemptCount - 1; // attempt 1 failed → use retryDays[0]
  if (idx < 0 || idx >= retryDays.length) return null;
  return new Date(firstFailedAt.getTime() + retryDays[idx] * 86_400_000);
}

export function dunningMessage(args: { firstName: string; gymName: string; amount: string; updateUrl: string; finalNotice: boolean }): string {
  const lead = args.finalNotice ? "Final notice: " : "";
  return `${lead}Hi ${args.firstName}, your ${args.gymName} payment of ${args.amount} didn't go through. Update your card here: ${args.updateUrl}`;
}

/**
 * "1, 3, 5, 7" → [1, 3, 5, 7]: days after the first failure to retry the card.
 * Blank means no automatic retries. Returns an error message instead of guessing.
 */
export function parseRetryDays(raw: string): { days: number[] } | { error: string } {
  const parts = raw.split(/[,\s]+/).filter(Boolean);
  if (parts.length > 6) return { error: "At most 6 card retries." };
  const days = parts.map(Number);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 30)) return { error: "Retry days must be whole numbers from 1 to 30, e.g. 1, 3, 5, 7." };
  if (days.some((d, i) => i > 0 && d <= days[i - 1])) return { error: "List the retry days in order, each later than the one before, e.g. 1, 3, 5, 7." };
  return { days };
}
