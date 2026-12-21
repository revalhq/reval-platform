/**
 * Variant analysis: compares each variant of a run with a baseline variant, with uncertainty.
 *
 * The unit of analysis is the dataset item, not the attempt. All variants of an item run at the same
 * moment on the same input, so comparisons are paired by item, and repeats of one item are averaged
 * first (they are correlated, so counting them as independent samples would overstate certainty).
 *
 *   - Intervals: paired bootstrap over items (resample items with replacement), with a fixed seed so
 *     the same run always shows the same numbers.
 *   - Accuracy p-values: paired sign-flip permutation test on per-item differences (exact when there
 *     are few non-zero differences), Holm-adjusted across the variants compared with the baseline.
 *   - Verdicts: "better" or "worse" only when the 95% interval of the difference excludes zero.
 *
 * Everything below `loadAnalysisRows` is pure, so it can be unit tested without a database.
 */
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { attempts, datasetItems, evaluations, runVariants } from "../db/schema.js";
import { EXACT_MATCH, getPath, wilson } from "./scoring.js";

// ---------------------------------------------------------------- input

export interface AnalysisRow {
  itemId: string;
  externalId: string | null;
  position: number;
  /** Item metadata, for the category breakdown */
  itemMetadata: Record<string, unknown>;
  repeatIndex: number;
  variantId: string;
  status: string;
  latencyMs: number | null;
  metadata: Record<string, unknown>;
  /** Exact-match result; null when the attempt wasn't scored */
  pass: boolean | null;
  /** The compared output value (from the evaluation), used for consistency across repeats */
  actual: unknown;
}

export interface AnalysisVariant { id: string; name: string; position: number }

export interface AnalysisOptions {
  /** Variant id to compare against. Defaults to a variant named "baseline", else the first one. */
  baselineId?: string;
  /** Item metadata path to break accuracy down by. */
  groupBy?: string;
  /** Bootstrap resamples (scaled down automatically for very large runs). */
  resamples?: number;
  seed?: number;
}

// ---------------------------------------------------------------- output

export type Verdict = "better" | "worse" | "no_clear_difference" | "not_enough_data";

export interface NumericSummary { count: number; sum: number; mean: number; p50: number; p95: number }

export interface Comparison {
  /** Variant value minus baseline value */
  diff: number;
  /** 95% bootstrap interval of the difference */
  ci95: [number, number] | null;
  /** Variant value / baseline value, when the baseline isn't zero */
  ratio: number | null;
  verdict: Verdict;
  /** Items that both variants have a value for */
  items: number;
}

export interface AccuracyComparison extends Comparison {
  pValue: number | null;
  /** Holm-adjusted across all variants compared with the baseline */
  pAdjusted: number | null;
  /** Smallest difference this run would detect 80% of the time (two-sided 5%), from the observed spread */
  minDetectable: number | null;
}

export interface VariantAnalysis {
  variantId: string;
  name: string;
  attempts: number;
  finished: number;
  succeeded: number;
  successRate: number | null;
  accuracy: {
    value: number; passed: number; scored: number;
    /** Item-clustered bootstrap interval when there are repeats, Wilson otherwise */
    ci95: [number, number] | null;
    ciMethod: "item_bootstrap" | "wilson";
  } | null;
  /** Share of items (with 2+ scored repeats) that gave the same answer in every repeat */
  consistency: number | null;
  /** Share of items correct in every repeat (pass^k) */
  allRepeatsCorrect: number | null;
  latency: { p50: number; p95: number; count: number } | null;
  /** Numeric client metadata (numbers, or lists of numbers such as per-turn latencies) */
  metadata: Record<string, NumericSummary>;
  /** Total costUsd / correct attempts */
  costPerCorrect: number | null;
}

export interface ItemChange {
  itemId: string;
  externalId: string | null;
  position: number;
  category: string | null;
  /** Correct repeats / scored repeats */
  baseline: { passed: number; scored: number };
  variant: { passed: number; scored: number };
}

export interface VariantComparison {
  variantId: string;
  name: string;
  accuracy: AccuracyComparison | null;
  /** Average cost per attempt */
  costUsd: Comparison | null;
  costPerCorrect: { value: number | null; baseline: number | null; ratio: number | null } | null;
  latencyP50: Comparison | null;
  /** Items where the variant got fewer repeats right than the baseline */
  regressions: ItemChange[];
  /** Items where the variant got more repeats right than the baseline */
  fixes: ItemChange[];
}

export interface CategoryBreakdown {
  value: string | null;
  items: number;
  variants: Record<string, { passed: number; scored: number; accuracy: number | null }>;
}

export interface RunAnalysis {
  baselineVariantId: string | null;
  groupBy: string;
  items: number;
  maxRepeats: number;
  scored: boolean;
  resamples: number;
  variants: VariantAnalysis[];
  comparisons: VariantComparison[];
  categories: CategoryBreakdown[];
}

// ---------------------------------------------------------------- statistics helpers

/** mulberry32: small, fast, deterministic PRNG */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated percentile (same definition as Postgres percentile_cont). */
export function percentile(values: number[], q: number): number {
  if (values.length === 0) return NaN;
  const xs = [...values].sort((a, b) => a - b);
  const pos = (xs.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo]! + (xs[hi]! - xs[lo]!) * (pos - lo);
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/**
 * Percentile bootstrap over units: `stat` receives a resample as a list of unit indexes (with repeats).
 * Returns null when there are fewer than 2 units or the statistic is undefined.
 */
export function bootstrap(units: number, stat: (idx: number[]) => number, resamples: number, seed: number): [number, number] | null {
  if (units < 2) return null;
  const random = rng(seed);
  const values: number[] = [];
  const idx = new Array<number>(units);
  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < units; i++) idx[i] = Math.floor(random() * units);
    const v = stat(idx);
    if (Number.isFinite(v)) values.push(v);
  }
  if (values.length < resamples / 2) return null;
  return [percentile(values, 0.025), percentile(values, 0.975)];
}

/**
 * Two-sided paired sign-flip permutation test of mean(diffs) = 0. Exact when there are at most 16
 * non-zero differences, otherwise Monte Carlo with 10,000 flips.
 */
export function signFlipPValue(diffs: number[], seed: number): number | null {
  const d = diffs.filter((x) => x !== 0);
  if (diffs.length === 0) return null;
  if (d.length === 0) return 1;
  const observed = Math.abs(d.reduce((s, x) => s + x, 0));
  const eps = 1e-12;
  if (d.length <= 16) {
    let extreme = 0;
    const total = 1 << d.length;
    for (let mask = 0; mask < total; mask++) {
      let s = 0;
      for (let i = 0; i < d.length; i++) s += mask & (1 << i) ? -d[i]! : d[i]!;
      if (Math.abs(s) >= observed - eps) extreme++;
    }
    return extreme / total;
  }
  const random = rng(seed);
  const n = 10_000;
  let extreme = 0;
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (const x of d) s += random() < 0.5 ? -x : x;
    if (Math.abs(s) >= observed - eps) extreme++;
  }
  return (extreme + 1) / (n + 1);
}

/** Holm step-down adjustment. Nulls are kept as nulls and don't count as tests. */
export function holm(pValues: (number | null)[]): (number | null)[] {
  const tests = pValues.map((p, i) => ({ p, i })).filter((t): t is { p: number; i: number } => t.p !== null)
    .sort((a, b) => a.p - b.p);
  const out: (number | null)[] = pValues.map(() => null);
  let running = 0;
  tests.forEach((t, rank) => {
    running = Math.max(running, Math.min(1, (tests.length - rank) * t.p));
    out[t.i] = running;
  });
  return out;
}

function verdictFor(ci: [number, number] | null, higherIsBetter: boolean): Verdict {
  if (!ci) return "not_enough_data";
  if (ci[0] > 0) return higherIsBetter ? "better" : "worse";
  if (ci[1] < 0) return higherIsBetter ? "worse" : "better";
  return "no_clear_difference";
}

// ---------------------------------------------------------------- analysis

const FINISHED = new Set(["succeeded", "errored", "abandoned"]);
const COST_KEY = "costUsd";

function numericValues(v: unknown): number[] | null {
  if (typeof v === "number" && Number.isFinite(v)) return [v];
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isFinite(x))) return v as number[];
  return null;
}

function summarize(values: number[]): NumericSummary {
  const sum = values.reduce((s, x) => s + x, 0);
  return { count: values.length, sum, mean: sum / values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return typeof value === "string" ? JSON.stringify(value.trim().toLowerCase()) : JSON.stringify(value ?? null);
}

function categoryOf(row: AnalysisRow, groupBy: string): string | null {
  const v = getPath(row.itemMetadata, groupBy);
  if (v === undefined || v === null || v === "") return null;
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function pickBaseline(variants: AnalysisVariant[], requested?: string): string | null {
  if (variants.length === 0) return null;
  if (requested && variants.some((v) => v.id === requested)) return requested;
  return (variants.find((v) => v.name.toLowerCase() === "baseline") ?? [...variants].sort((a, b) => a.position - b.position)[0]!).id;
}

interface ItemCell { passed: number; scored: number; actuals: string[]; latencies: number[]; costs: number[] }

/** Analyses a run's attempts. Pure: same rows and options, same result. */
export function analyzeRun(rows: AnalysisRow[], variants: AnalysisVariant[], options: AnalysisOptions = {}): RunAnalysis {
  const groupBy = options.groupBy ?? "category";
  const seed = options.seed ?? 20261221;
  const ordered = [...variants].sort((a, b) => a.position - b.position);
  const baselineId = pickBaseline(ordered, options.baselineId);

  // Items in dataset order, and one cell per (item, variant).
  const itemInfo = new Map<string, { externalId: string | null; position: number; category: string | null }>();
  const cells = new Map<string, Map<string, ItemCell>>(ordered.map((v) => [v.id, new Map()]));
  for (const r of rows) {
    if (!itemInfo.has(r.itemId)) itemInfo.set(r.itemId, { externalId: r.externalId, position: r.position, category: categoryOf(r, groupBy) });
    const byItem = cells.get(r.variantId);
    if (!byItem) continue;
    let c = byItem.get(r.itemId);
    if (!c) byItem.set(r.itemId, c = { passed: 0, scored: 0, actuals: [], latencies: [], costs: [] });
    if (r.pass !== null && FINISHED.has(r.status)) {
      c.scored++;
      if (r.pass) c.passed++;
      if (r.status === "succeeded") c.actuals.push(canonical(r.actual));
    }
    if (r.status === "succeeded" && r.latencyMs !== null) c.latencies.push(r.latencyMs);
    const cost = r.metadata[COST_KEY];
    if (FINISHED.has(r.status) && typeof cost === "number" && Number.isFinite(cost)) c.costs.push(cost);
  }
  const itemIds = [...itemInfo.keys()].sort((a, b) => itemInfo.get(a)!.position - itemInfo.get(b)!.position);
  const maxRepeats = rows.reduce((m, r) => Math.max(m, r.repeatIndex + 1), 0);
  const scored = rows.some((r) => r.pass !== null);

  // Keep bootstrap work bounded: items × resamples ≤ ~4M.
  const resamples = Math.max(200, Math.min(options.resamples ?? 2000, Math.floor(4_000_000 / Math.max(1, itemIds.length))));

  // ------------------------------------------------ per variant
  const variantResults: VariantAnalysis[] = ordered.map((v, vi) => {
    const mine = rows.filter((r) => r.variantId === v.id);
    const finished = mine.filter((r) => FINISHED.has(r.status));
    const succeeded = finished.filter((r) => r.status === "succeeded");
    const scoredRows = finished.filter((r) => r.pass !== null);
    const passed = scoredRows.filter((r) => r.pass).length;
    const byItem = cells.get(v.id)!;
    const scoredItems = itemIds.map((id) => byItem.get(id)).filter((c): c is ItemCell => !!c && c.scored > 0);

    let accuracy: VariantAnalysis["accuracy"] = null;
    if (scoredRows.length > 0) {
      const repeated = scoredItems.some((c) => c.scored > 1);
      const ci = repeated
        ? bootstrap(scoredItems.length, (idx) => {
          let p = 0, n = 0;
          for (const i of idx) { p += scoredItems[i]!.passed; n += scoredItems[i]!.scored; }
          return p / n;
        }, resamples, seed + vi)
        : wilson(passed, scoredRows.length);
      accuracy = {
        value: passed / scoredRows.length, passed, scored: scoredRows.length, ci95: ci,
        ciMethod: repeated ? "item_bootstrap" : "wilson",
      };
    }

    const multi = scoredItems.filter((c) => c.scored > 1);
    const consistentPool = multi.filter((c) => c.actuals.length === c.scored);
    const consistency = consistentPool.length
      ? consistentPool.filter((c) => new Set(c.actuals).size === 1).length / consistentPool.length : null;
    const allRepeatsCorrect = multi.length ? multi.filter((c) => c.passed === c.scored).length / multi.length : null;

    const latencies = succeeded.map((r) => r.latencyMs).filter((x): x is number => x !== null);
    const metaValues = new Map<string, number[]>();
    for (const r of finished) {
      for (const [k, val] of Object.entries(r.metadata ?? {})) {
        const xs = numericValues(val);
        if (!xs) continue;
        const list = metaValues.get(k) ?? [];
        for (const x of xs) list.push(x);
        metaValues.set(k, list);
      }
    }
    const metadata = Object.fromEntries([...metaValues].map(([k, xs]) => [k, summarize(xs)]));
    const totalCost = metadata[COST_KEY]?.sum;
    return {
      variantId: v.id, name: v.name,
      attempts: mine.length, finished: finished.length, succeeded: succeeded.length,
      successRate: finished.length ? succeeded.length / finished.length : null,
      accuracy, consistency, allRepeatsCorrect,
      latency: latencies.length ? { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), count: latencies.length } : null,
      metadata,
      costPerCorrect: totalCost !== undefined && passed > 0 ? totalCost / passed : null,
    };
  });

  // ------------------------------------------------ comparisons with the baseline
  const baseCells = baselineId ? cells.get(baselineId)! : null;
  const baseResult = variantResults.find((v) => v.variantId === baselineId) ?? null;
  const comparisons: VariantComparison[] = [];
  if (baseCells && baseResult) {
    ordered.forEach((v, vi) => {
      if (v.id === baselineId) return;
      const mine = cells.get(v.id)!;
      const pairs = itemIds.map((id) => ({ id, b: baseCells.get(id), v: mine.get(id) }));

      // Accuracy: per-item share of correct repeats, paired.
      const accPairs = pairs.filter((p) => p.b && p.v && p.b.scored > 0 && p.v.scored > 0)
        .map((p) => ({ ...p, bAcc: p.b!.passed / p.b!.scored, vAcc: p.v!.passed / p.v!.scored }));
      let accuracy: AccuracyComparison | null = null;
      if (accPairs.length > 0) {
        const diffs = accPairs.map((p) => p.vAcc - p.bAcc);
        const diff = mean(diffs);
        const ci = bootstrap(accPairs.length, (idx) => { let s = 0; for (const i of idx) s += diffs[i]!; return s / idx.length; },
          resamples, seed + 1000 + vi);
        const bMean = mean(accPairs.map((p) => p.bAcc));
        const sd = diffs.length > 1 ? Math.sqrt(diffs.reduce((s, d) => s + (d - diff) ** 2, 0) / (diffs.length - 1)) : null;
        accuracy = {
          diff, ci95: ci, ratio: bMean ? mean(accPairs.map((p) => p.vAcc)) / bMean : null,
          verdict: verdictFor(ci, true), items: accPairs.length,
          pValue: signFlipPValue(diffs, seed + 2000 + vi), pAdjusted: null,
          // Normal approximation, 80% power at two-sided 5%, from the observed spread of item differences.
          // With no spread at all (identical results), assume a coin flip per item rather than claim
          // the run could detect any difference.
          minDetectable: sd === null ? null : (1.96 + 0.8416) * (sd > 0 ? sd : 0.5) / Math.sqrt(diffs.length),
        };
      }

      const pairedMeans = (pick: (c: ItemCell) => number[]) => pairs
        .map((p) => ({ b: p.b ? pick(p.b) : [], v: p.v ? pick(p.v) : [] }))
        .filter((p) => p.b.length > 0 && p.v.length > 0)
        .map((p) => ({ b: mean(p.b), v: mean(p.v), bAll: p.b, vAll: p.v }));

      // Cost: average cost per attempt, compared as a difference of means over paired items.
      const costPairs = pairedMeans((c) => c.costs);
      let costUsd: Comparison | null = null;
      if (costPairs.length > 0) {
        const bMean = mean(costPairs.map((p) => p.b));
        const vMean = mean(costPairs.map((p) => p.v));
        const ci = bootstrap(costPairs.length, (idx) => {
          let s = 0; for (const i of idx) s += costPairs[i]!.v - costPairs[i]!.b; return s / idx.length;
        }, resamples, seed + 3000 + vi);
        costUsd = { diff: vMean - bMean, ci95: ci, ratio: bMean ? vMean / bMean : null, verdict: verdictFor(ci, false), items: costPairs.length };
      }

      // Latency p50 over the attempts of paired items; resampling items keeps the pairing.
      const latPairs = pairedMeans((c) => c.latencies);
      let latencyP50: Comparison | null = null;
      if (latPairs.length > 0) {
        const b = percentile(latPairs.flatMap((p) => p.bAll), 0.5);
        const vv = percentile(latPairs.flatMap((p) => p.vAll), 0.5);
        const ci = bootstrap(latPairs.length, (idx) => {
          const bs: number[] = []; const vs: number[] = [];
          for (const i of idx) { bs.push(...latPairs[i]!.bAll); vs.push(...latPairs[i]!.vAll); }
          return percentile(vs, 0.5) - percentile(bs, 0.5);
        }, resamples, seed + 4000 + vi);
        latencyP50 = { diff: vv - b, ci95: ci, ratio: b ? vv / b : null, verdict: verdictFor(ci, false), items: latPairs.length };
      }

      const variantResult = variantResults.find((r) => r.variantId === v.id)!;
      const costPerCorrect = variantResult.costPerCorrect !== null || baseResult.costPerCorrect !== null ? {
        value: variantResult.costPerCorrect, baseline: baseResult.costPerCorrect,
        ratio: variantResult.costPerCorrect !== null && baseResult.costPerCorrect ? variantResult.costPerCorrect / baseResult.costPerCorrect : null,
      } : null;

      const change = (p: (typeof accPairs)[number]): ItemChange => {
        const info = itemInfo.get(p.id)!;
        return {
          itemId: p.id, externalId: info.externalId, position: info.position, category: info.category,
          baseline: { passed: p.b!.passed, scored: p.b!.scored }, variant: { passed: p.v!.passed, scored: p.v!.scored },
        };
      };
      comparisons.push({
        variantId: v.id, name: v.name, accuracy, costUsd, costPerCorrect, latencyP50,
        regressions: accPairs.filter((p) => p.vAcc < p.bAcc).map(change),
        fixes: accPairs.filter((p) => p.vAcc > p.bAcc).map(change),
      });
    });
    const adjusted = holm(comparisons.map((c) => c.accuracy?.pValue ?? null));
    comparisons.forEach((c, i) => { if (c.accuracy) c.accuracy.pAdjusted = adjusted[i] ?? null; });
  }

  // ------------------------------------------------ accuracy by category
  const categoryValues = [...new Set(itemIds.map((id) => itemInfo.get(id)!.category))];
  const categories: CategoryBreakdown[] = scored ? categoryValues.map((value) => {
    const ids = itemIds.filter((id) => itemInfo.get(id)!.category === value);
    return {
      value, items: ids.length,
      variants: Object.fromEntries(ordered.map((v) => {
        let passed = 0, n = 0;
        for (const id of ids) { const c = cells.get(v.id)!.get(id); if (c) { passed += c.passed; n += c.scored; } }
        return [v.id, { passed, scored: n, accuracy: n ? passed / n : null }];
      })),
    };
  }).sort((a, b) => (a.value === null ? 1 : b.value === null ? -1 : a.value.localeCompare(b.value))) : [];

  return {
    baselineVariantId: baselineId, groupBy, items: itemIds.length, maxRepeats, scored, resamples,
    variants: variantResults, comparisons, categories,
  };
}

/**
 * Items whose results differ between variants, for filtering the side-by-side matrix.
 *   - "regressions" / "fixes": the variant got fewer / more repeats right than the baseline
 *   - "disagree": not every variant got the same share of repeats right
 */
export function changedItems(
  rows: AnalysisRow[], filter: "disagree" | "regressions" | "fixes", baselineId: string | null, variantId?: string,
): Set<string> {
  const acc = new Map<string, Map<string, { p: number; n: number }>>();
  for (const r of rows) {
    if (r.pass === null || !FINISHED.has(r.status)) continue;
    const byVariant = acc.get(r.itemId) ?? new Map();
    const c = byVariant.get(r.variantId) ?? { p: 0, n: 0 };
    c.n++; if (r.pass) c.p++;
    byVariant.set(r.variantId, c);
    acc.set(r.itemId, byVariant);
  }
  const out = new Set<string>();
  for (const [itemId, byVariant] of acc) {
    const rate = (id: string) => { const c = byVariant.get(id); return c && c.n ? c.p / c.n : null; };
    if (filter === "disagree") {
      const rates = [...byVariant.values()].map((c) => c.p / c.n);
      if (new Set(rates).size > 1) out.add(itemId);
      continue;
    }
    if (!baselineId) continue;
    const b = rate(baselineId);
    if (b === null) continue;
    const others = variantId ? [variantId] : [...byVariant.keys()].filter((id) => id !== baselineId);
    for (const id of others) {
      const v = rate(id);
      if (v === null) continue;
      if ((filter === "regressions" && v < b) || (filter === "fixes" && v > b)) { out.add(itemId); break; }
    }
  }
  return out;
}

// ---------------------------------------------------------------- database

/** One row per attempt of the run, with its item and exact-match result. */
export async function loadAnalysisRows(db: Db, runId: string): Promise<{ rows: AnalysisRow[]; variants: AnalysisVariant[] }> {
  const [raw, variants] = await Promise.all([
    db.select({
      itemId: attempts.itemId, externalId: datasetItems.externalId, position: datasetItems.position,
      itemMetadata: datasetItems.metadata, repeatIndex: attempts.repeatIndex, variantId: attempts.variantId,
      status: attempts.status, latencyMs: attempts.latencyMs, metadata: attempts.metadata, result: evaluations.result,
    }).from(attempts)
      .innerJoin(datasetItems, eq(datasetItems.id, attempts.itemId))
      .leftJoin(evaluations, and(eq(evaluations.attemptId, attempts.id), eq(evaluations.evaluator, EXACT_MATCH)))
      .where(eq(attempts.runId, runId))
      .orderBy(asc(datasetItems.position), asc(attempts.repeatIndex)),
    db.select({ id: runVariants.id, name: runVariants.name, position: runVariants.position })
      .from(runVariants).where(eq(runVariants.runId, runId)).orderBy(asc(runVariants.position)),
  ]);
  const rows = raw.map(({ result, ...r }) => {
    const res = result as { pass?: boolean; actual?: unknown } | null;
    return {
      ...r,
      itemMetadata: (r.itemMetadata ?? {}) as Record<string, unknown>,
      metadata: (r.metadata ?? {}) as Record<string, unknown>,
      pass: res && typeof res.pass === "boolean" ? res.pass : null,
      actual: res?.actual ?? null,
    };
  });
  return { rows, variants };
}
