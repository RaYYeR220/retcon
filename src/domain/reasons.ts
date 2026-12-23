/** Joins reason parts with `; `, each distinct part once and in first-seen order. */
export function joinReasons(parts: string[]): string {
  return [...new Set(parts)].join("; ");
}

/** The same, for a reason that was already joined with `; ` (records written before parts were de-duplicated repeat one). */
export function dedupeReasons(text: string): string {
  return joinReasons(text.split("; "));
}
