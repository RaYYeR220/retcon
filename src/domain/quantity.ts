import { isDeepStrictEqual } from "node:util";

type Rational = { num: bigint; den: bigint };

const MULTIPLIERS: Record<string, Rational> = {
  "": { num: 1n, den: 1n },
  m: { num: 1n, den: 1000n },
  k: { num: 1000n, den: 1n },
  M: { num: 1000n ** 2n, den: 1n },
  G: { num: 1000n ** 3n, den: 1n },
  T: { num: 1000n ** 4n, den: 1n },
  P: { num: 1000n ** 5n, den: 1n },
  Ki: { num: 1024n, den: 1n },
  Mi: { num: 1024n ** 2n, den: 1n },
  Gi: { num: 1024n ** 3n, den: 1n },
  Ti: { num: 1024n ** 4n, den: 1n },
  Pi: { num: 1024n ** 5n, den: 1n },
};

const QUANTITY = /^([+-]?)(\d*)(?:\.(\d*))?(Ki|Mi|Gi|Ti|Pi|k|M|G|T|P|m)?$/;

function parseQuantity(value: unknown): Rational | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const m = QUANTITY.exec(String(value));
  if (!m) return null;
  const [, sign, whole, frac = "", suffix = ""] = m;
  if (whole === "" && frac === "") return null;
  const unit = MULTIPLIERS[suffix];
  const digits = BigInt(`${whole}${frac}` || "0");
  const signed = sign === "-" ? -digits : digits;
  return { num: signed * unit.num, den: 10n ** BigInt(frac.length) * unit.den };
}

export function quantityEquals(a: unknown, b: unknown): boolean {
  const qa = parseQuantity(a);
  const qb = parseQuantity(b);
  if (qa && qb) return qa.num * qb.den === qb.num * qa.den;
  return isDeepStrictEqual(a, b);
}
