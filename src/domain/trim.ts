/** Remove every trailing character for which `drop` is true, in one linear pass. */
export function trimTrailing(s: string, drop: (ch: string) => boolean): string {
  let end = s.length;
  while (end > 0 && drop(s[end - 1])) end--;
  return s.slice(0, end);
}

export const isSlash = (ch: string): boolean => ch === "/" || ch === "\\";
