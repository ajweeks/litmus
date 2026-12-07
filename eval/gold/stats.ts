// Pure scoring for the gold eval: calibration of Jev's probabilities, the judge's agreement with your
// labels, and how consistent each is across repeated runs. No I/O, so it's unit-tested offline
// (test/unit/goldStats.test.ts).

export const VERDICTS = ["supported", "partially_supported", "misleading", "refuted", "unverifiable"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const IMPORTANCES = ["minor", "moderate", "major"] as const;
export type Importance = (typeof IMPORTANCES)[number];

const PROBLEMS = new Set<string>(["partially_supported", "misleading", "refuted"]);
export const isProblem = (v: string) => PROBLEMS.has(v);

/** Your label for a case. */
export interface Label {
  verdict: Verdict;
  /** Other verdicts you'd also accept from the judge (judgement calls like partial vs misleading). */
  acceptable: Verdict[];
  /** How much the error matters; only meaningful for problem verdicts. */
  importance: Importance | null;
  note: string;
  /** A URL backing your label. */
  evidence: string;
  /** True if you looked at the app's or the old eval's answer before labelling. */
  sawHints: boolean;
  labelledAt: string;
}

/**
 * Whether the app should flag this to the user at the default setting: a problem verdict that
 * isn't minor. This is the decision that reaches the screen, so it's the headline for the judge.
 */
export const shouldShow = (verdict: string, importance: string | null | undefined) =>
  isProblem(verdict) && importance !== "minor";

/** The binary truth Jev is predicting: accurate (true), a real error (false), or not gradeable (null). */
export function accurateTruth(label: Label): boolean | null {
  if (label.verdict === "supported") return true;
  if (isProblem(label.verdict)) return false;
  return null; // unverifiable: no ground truth for "accurate"
}

/**
 * What a low P(accurate) is made of: whether the rest of Jev's answer leans "inaccurate" (it doubts
 * the claim) or "unsure" (it holds back). Ties go to "unsure", the cautious reading.
 */
export const jevLean = (pInaccurate: number, pUnsure: number): "inaccurate" | "unsure" =>
  pInaccurate > pUnsure ? "inaccurate" : "unsure";

/**
 * P(accurate) with the "unsure" share taken out: how Jev splits accurate against inaccurate when it
 * does commit. NaN when both are 0.
 */
export const committedP = (pAccurate: number, pInaccurate: number) =>
  pAccurate + pInaccurate > 0 ? pAccurate / (pAccurate + pInaccurate) : NaN;

export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function sd(xs: number[]) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Mean squared error of probability against outcome (0 is perfect, 0.25 is a coin flip at 0.5). */
export function brier(pairs: { p: number; y: boolean }[]) {
  return mean(pairs.map(({ p, y }) => (p - (y ? 1 : 0)) ** 2));
}

/**
 * Area under the ROC curve: the chance that a random accurate claim scores higher than a random
 * erroneous one (ties count half). 0.5 is no better than chance. NaN when either class is empty.
 */
export function auroc(pairs: { p: number; y: boolean }[]) {
  const pos = pairs.filter((x) => x.y).map((x) => x.p);
  const neg = pairs.filter((x) => !x.y).map((x) => x.p);
  if (!pos.length || !neg.length) return NaN;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

export interface Bin {
  lo: number;
  hi: number;
  n: number;
  meanP: number;
  /** Share of the bin that was actually accurate. Well calibrated when close to meanP. */
  observed: number;
}

/** Calibration table over fixed edges; the last bin includes 1. */
export function calibration(pairs: { p: number; y: boolean }[], edges = [0, 0.2, 0.4, 0.6, 0.8, 0.9, 1]): Bin[] {
  const bins: Bin[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = edges[i], hi = edges[i + 1];
    const last = i === edges.length - 2;
    const inBin = pairs.filter((x) => x.p >= lo && (last ? x.p <= hi : x.p < hi));
    bins.push({
      lo, hi, n: inBin.length,
      meanP: mean(inBin.map((x) => x.p)),
      observed: mean(inBin.map((x) => (x.y ? 1 : 0))),
    });
  }
  return bins;
}

/** Expected calibration error: the bins' |meanP − observed|, weighted by size. */
export function ece(bins: Bin[]) {
  const n = bins.reduce((a, b) => a + b.n, 0);
  return n ? bins.reduce((a, b) => a + (b.n ? (b.n / n) * Math.abs(b.meanP - b.observed) : 0), 0) : NaN;
}

/** Most common value and its share. Ties go to the first seen. */
export function mode<T>(xs: T[]): { value: T; share: number } | null {
  if (!xs.length) return null;
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best: T = xs[0], n = 0;
  for (const [k, c] of counts) if (c > n) (best = k), (n = c);
  return { value: best, share: n / xs.length };
}

/**
 * Fleiss' kappa: agreement among repeated runs beyond what chance would give, treating each rep as
 * a rater. `items` is one array of categorical answers per case, each of the same length (≥ 2).
 * 1 is perfect agreement, 0 is chance level. Returns NaN when it can't be computed (one category
 * overall, which makes chance agreement 1).
 */
export function fleissKappa(items: string[][]) {
  const rows = items.filter((r) => r.length >= 2);
  if (!rows.length) return NaN;
  const k = rows[0].length;
  if (rows.some((r) => r.length !== k)) throw new Error("fleissKappa needs the same number of reps per case");
  const cats = [...new Set(rows.flat())];
  const pj = cats.map((c) => rows.reduce((a, r) => a + r.filter((x) => x === c).length, 0) / (rows.length * k));
  const Pi = rows.map((r) => {
    const s = cats.reduce((a, c) => {
      const n = r.filter((x) => x === c).length;
      return a + n * (n - 1);
    }, 0);
    return s / (k * (k - 1));
  });
  const Pbar = mean(Pi);
  const Pe = pj.reduce((a, p) => a + p * p, 0);
  return Pe === 1 ? NaN : (Pbar - Pe) / (1 - Pe);
}

/** Share of cases whose answers are identical across every rep. */
export function unanimous<T>(items: T[][]) {
  const rows = items.filter((r) => r.length >= 2);
  return rows.length ? rows.filter((r) => r.every((x) => x === r[0])).length / rows.length : NaN;
}
