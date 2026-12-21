import { describe, expect, it } from "vitest";
import {
  analyzeRun, type AnalysisRow, bootstrap, changedItems, holm, percentile, pickBaseline, signFlipPValue,
} from "../src/services/analysis.js";

const variants = [
  { id: "b", name: "baseline", position: 0 },
  { id: "m", name: "match-mini", position: 1 },
  { id: "x", name: "match-4o", position: 2 },
];

/** Builds rows: for each item, each variant gets `repeats` attempts with the given pass pattern. */
function rowsFor(spec: Record<string, { category: string; b: boolean[]; m: boolean[]; x: boolean[] }>, extra?: (v: string, i: number) => Partial<AnalysisRow>) {
  const rows: AnalysisRow[] = [];
  Object.entries(spec).forEach(([itemId, s], position) => {
    for (const v of ["b", "m", "x"] as const) {
      s[v].forEach((pass, repeatIndex) => rows.push({
        itemId, externalId: itemId, position, itemMetadata: { category: s.category }, repeatIndex, variantId: v,
        status: "succeeded", latencyMs: 1000, metadata: {}, pass, actual: pass ? "right" : `wrong-${repeatIndex}`,
        ...extra?.(v, repeatIndex),
      }));
    }
  });
  return rows;
}

describe("statistics helpers", () => {
  it("computes percentiles like Postgres percentile_cont", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50], 0.95)).toBeCloseTo(48);
    expect(percentile([7], 0.95)).toBe(7);
  });

  it("gives an exact sign-flip p-value for small samples", () => {
    // 5 positive differences of 1: only the all-positive and all-negative flips are as extreme → 2/32.
    expect(signFlipPValue([1, 1, 1, 1, 1, 0, 0], 1)).toBeCloseTo(2 / 32);
    expect(signFlipPValue([0, 0, 0], 1)).toBe(1);
    expect(signFlipPValue([], 1)).toBeNull();
  });

  it("adjusts p-values with Holm and keeps them monotone", () => {
    expect(holm([0.01, 0.04, null, 0.03])).toEqual([0.03, 0.06, null, 0.06]);
  });

  it("bootstraps deterministically for a given seed", () => {
    const xs = [0, 1, 1, 0, 1, 1, 1, 0, 1, 1];
    const stat = (idx: number[]) => idx.reduce((s, i) => s + xs[i]!, 0) / idx.length;
    const a = bootstrap(xs.length, stat, 500, 42);
    expect(a).toEqual(bootstrap(xs.length, stat, 500, 42));
    expect(a![0]).toBeLessThan(0.7);
    expect(a![1]).toBeGreaterThan(0.7);
    expect(bootstrap(1, stat, 500, 42)).toBeNull();
  });

  it("picks a variant named baseline, else the first", () => {
    expect(pickBaseline(variants)).toBe("b");
    expect(pickBaseline([{ id: "q", name: "v2", position: 1 }, { id: "p", name: "v1", position: 0 }])).toBe("p");
    expect(pickBaseline(variants, "x")).toBe("x");
    expect(pickBaseline(variants, "nope")).toBe("b");
  });
});

describe("analyzeRun", () => {
  // 12 items × 3 repeats. Baseline fails every ambiguous item; both match variants get them right.
  const spec: Record<string, { category: string; b: boolean[]; m: boolean[]; x: boolean[] }> = {};
  for (let i = 0; i < 6; i++) spec[`clear-${i}`] = { category: "clear", b: [true, true, true], m: [true, true, true], x: [true, true, true] };
  for (let i = 0; i < 6; i++) spec[`amb-${i}`] = { category: "ambiguous", b: [false, false, false], m: [true, true, true], x: [true, true, true] };
  spec["clear-0"]!.x = [true, false, true]; // one wobble on the big model
  const cost = { b: 0.001, m: 0.001, x: 0.015 };
  const rows = rowsFor(spec, (v) => ({
    metadata: { costUsd: cost[v as "b"], questionsAsked: v === "b" ? 0 : 2, turnLatenciesMs: [100, 300] },
    latencyMs: v === "x" ? 3000 : 1000,
  }));
  const result = analyzeRun(rows, variants);

  it("reports accuracy with an item-clustered interval", () => {
    const [b, m, x] = result.variants;
    expect(result.items).toBe(12);
    expect(result.maxRepeats).toBe(3);
    expect(b!.accuracy).toMatchObject({ passed: 18, scored: 36, value: 0.5, ciMethod: "item_bootstrap" });
    expect(m!.accuracy!.value).toBe(1);
    expect(x!.accuracy!.passed).toBe(35);
    // Items, not attempts, are the unit: a 50% variant on 12 items has a wide interval.
    expect(b!.accuracy!.ci95![1] - b!.accuracy!.ci95![0]).toBeGreaterThan(0.4);
  });

  it("measures consistency, all-repeats-correct, cost per correct and numeric metadata", () => {
    const [b, m, x] = result.variants;
    expect(b!.consistency).toBe(6 / 12); // ambiguous items gave a different wrong answer each repeat
    expect(m!.consistency).toBe(1);
    expect(x!.allRepeatsCorrect).toBe(11 / 12);
    expect(b!.costPerCorrect).toBeCloseTo((36 * 0.001) / 18);
    expect(m!.metadata.questionsAsked).toMatchObject({ mean: 2, count: 36 });
    expect(m!.metadata.turnLatenciesMs).toMatchObject({ count: 72, p50: 200 });
    expect(x!.latency).toMatchObject({ p50: 3000, p95: 3000 });
    expect(b!.successRate).toBe(1);
  });

  it("compares each variant with the baseline, paired by item", () => {
    const [m, x] = result.comparisons;
    expect(result.baselineVariantId).toBe("b");
    expect(m!.accuracy).toMatchObject({ diff: 0.5, verdict: "better", items: 12 });
    expect(m!.accuracy!.ci95![0]).toBeGreaterThan(0);
    expect(m!.accuracy!.pValue).toBeCloseTo(2 / 64); // 6 items of +1, exact test
    expect(m!.accuracy!.pAdjusted).toBeGreaterThanOrEqual(m!.accuracy!.pValue!);
    expect(m!.costUsd).toMatchObject({ verdict: "no_clear_difference", ratio: 1 });
    expect(x!.costUsd!.verdict).toBe("worse");
    expect(x!.costUsd!.ratio).toBeCloseTo(15);
    expect(x!.latencyP50).toMatchObject({ diff: 2000, verdict: "worse" });
    expect(x!.costPerCorrect!.ratio).toBeCloseTo((0.015 * 36 / 35) / (0.001 * 36 / 18));
    expect(m!.fixes.map((c) => c.itemId)).toEqual(["amb-0", "amb-1", "amb-2", "amb-3", "amb-4", "amb-5"]);
    expect(x!.regressions).toEqual([{
      itemId: "clear-0", externalId: "clear-0", position: 0, category: "clear",
      baseline: { passed: 3, scored: 3 }, variant: { passed: 2, scored: 3 },
    }]);
  });

  it("breaks accuracy down by category", () => {
    const amb = result.categories.find((c) => c.value === "ambiguous")!;
    expect(amb.items).toBe(6);
    expect(amb.variants.b).toEqual({ passed: 0, scored: 18, accuracy: 0 });
    expect(amb.variants.m!.accuracy).toBe(1);
  });

  it("is deterministic and honours the requested baseline", () => {
    expect(analyzeRun(rows, variants)).toEqual(result);
    const vsMini = analyzeRun(rows, variants, { baselineId: "m" });
    expect(vsMini.comparisons.map((c) => c.variantId)).toEqual(["b", "x"]);
    expect(vsMini.comparisons[0]!.accuracy!.verdict).toBe("worse");
  });

  it("calls small differences inconclusive", () => {
    const close: typeof spec = {};
    for (let i = 0; i < 10; i++) close[`i-${i}`] = { category: "c", b: [i % 2 === 0], m: [i % 3 === 0], x: [true] };
    const r = analyzeRun(rowsFor(close), variants);
    expect(r.variants[0]!.accuracy!.ciMethod).toBe("wilson");
    expect(r.comparisons[0]!.accuracy!.verdict).toBe("no_clear_difference");
    expect(r.comparisons[0]!.accuracy!.minDetectable).toBeGreaterThan(0.3);
  });

  it("counts errored attempts as wrong and handles unscored runs", () => {
    const withError = rowsFor({ a: { category: "c", b: [true], m: [true], x: [true] } });
    withError[1] = { ...withError[1]!, status: "errored", pass: false, latencyMs: null };
    const r = analyzeRun(withError, variants);
    expect(r.variants[1]).toMatchObject({ successRate: 0, accuracy: { value: 0 } });

    const unscored = analyzeRun(rowsFor({ a: { category: "c", b: [true], m: [true], x: [true] } }, () => ({ pass: null })), variants);
    expect(unscored.scored).toBe(false);
    expect(unscored.variants[0]!.accuracy).toBeNull();
    expect(unscored.comparisons[0]!.accuracy).toBeNull();
    expect(unscored.categories).toEqual([]);
  });
});

describe("changedItems", () => {
  const rows = rowsFor({
    same: { category: "c", b: [true], m: [true], x: [true] },
    fixed: { category: "c", b: [false], m: [true], x: [false] },
    broke: { category: "c", b: [true], m: [true], x: [false] },
  });
  it("finds disagreements, regressions and fixes", () => {
    expect([...changedItems(rows, "disagree", "b")].sort()).toEqual(["broke", "fixed"]);
    expect([...changedItems(rows, "regressions", "b")]).toEqual(["broke"]);
    expect([...changedItems(rows, "regressions", "b", "m")]).toEqual([]);
    expect([...changedItems(rows, "fixes", "b", "m")]).toEqual(["fixed"]);
  });
});
