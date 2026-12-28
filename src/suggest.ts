/** Levenshtein edit distance. Lower-case both strings first for a case-insensitive comparison. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/**
 * Whether a candidate this many edits away from what was typed is similar enough to suggest.
 * Past it, the "closest" name is merely the least unlike, and naming it sends an agent after
 * the wrong flag or the wrong datasource. There is always room for one typo.
 */
export function isCloseEnough(candidate: string, distance: number): boolean {
  return distance <= Math.max(1, Math.floor(candidate.length / 3));
}
