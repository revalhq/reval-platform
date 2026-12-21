/**
 * Scoring: compares each finished attempt's output with its item's expected value.
 *
 * Only one evaluator exists so far, `exact_match`. A run opts in with a scoring config when it is
 * created (POST /v1/runs `scoring`), or later from the portal, which re-scores the stored outputs
 * without re-running anything. Results live in `evaluations` (one row per attempt and evaluator).
 *
 *   { method: "exact_match", outputPath: "course", expectedPath: "course" }
 *
 * Paths are dot-separated (`a.b.0`); leave one out to compare the whole value. Strings are compared
 * trimmed and case-insensitively unless `caseSensitive` is set; other values by their JSON.
 * Errored and abandoned attempts count as failures, so accuracy is passed / finished attempts.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { attempts, datasetItems, evaluations, runs } from "../db/schema.js";

export const EXACT_MATCH = "exact_match";
export const EXACT_MATCH_VERSION = "1";

const PathSchema = z.string().trim().max(200).regex(/^[^.\s]+(\.[^.\s]+)*$/, "Use a dot-separated path like 'course' or 'answer.value'");

export const ScoringSchema = z.object({
  method: z.literal(EXACT_MATCH).describe("How outputs are compared with expected values"),
  outputPath: PathSchema.optional().describe("Field of the output to compare, e.g. 'course'. Omit to compare the whole output"),
  expectedPath: PathSchema.optional().describe("Field of the expected value to compare. Omit to compare the whole expected value"),
  caseSensitive: z.boolean().default(false).describe("Compare strings case-sensitively (they are always trimmed)"),
});
export type Scoring = z.infer<typeof ScoringSchema>;

const FINISHED = ["succeeded", "errored", "abandoned"] as const;

export function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const key of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(key)) current = current[Number(key)];
    else if (typeof current === "object") current = (current as Record<string, unknown>)[key];
    else return undefined;
  }
  return current;
}

/** Stable JSON: object keys sorted, so {a,b} and {b,a} compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function normalize(value: unknown, caseSensitive: boolean): string {
  if (typeof value === "string") {
    const s = value.trim();
    return `s:${caseSensitive ? s : s.toLowerCase()}`;
  }
  return `j:${canonical(value)}`;
}

export interface ExactMatchResult {
  pass: boolean;
  actual: unknown;
  expected: unknown;
  reason?: string;
}

export function exactMatch(
  scoring: Scoring,
  attempt: { status: string; output: unknown; error?: string | null },
  expected: unknown,
): ExactMatchResult {
  const want = getPath(expected, scoring.expectedPath);
  if (attempt.status !== "succeeded") {
    return { pass: false, actual: null, expected: want ?? null, reason: attempt.status };
  }
  if (want === undefined || want === null) {
    return { pass: false, actual: getPath(attempt.output, scoring.outputPath) ?? null, expected: null, reason: "no_expected_value" };
  }
  const got = getPath(attempt.output, scoring.outputPath);
  if (got === undefined) {
    return { pass: false, actual: null, expected: want, reason: "output_field_missing" };
  }
  return { pass: normalize(got, scoring.caseSensitive) === normalize(want, scoring.caseSensitive), actual: got, expected: want };
}

/**
 * Scores finished attempts of a run with the run's scoring config. With `attemptIds`, only those
 * (used as results arrive); without, every finished attempt (used when (re-)scoring from the portal).
 * Existing evaluations are replaced. Does nothing for a run without scoring.
 */
export async function scoreAttempts(db: Db, runId: string, attemptIds?: string[]): Promise<number> {
  if (attemptIds && attemptIds.length === 0) return 0;
  const [run] = await db.select({ scoring: runs.scoring }).from(runs).where(eq(runs.id, runId));
  const parsed = ScoringSchema.safeParse(run?.scoring);
  if (!parsed.success) return 0;
  const scoring = parsed.data;

  const rows = await db.select({
    id: attempts.id, status: attempts.status, output: attempts.output, error: attempts.error,
    expected: datasetItems.expected,
  }).from(attempts).innerJoin(datasetItems, eq(datasetItems.id, attempts.itemId))
    .where(and(
      eq(attempts.runId, runId),
      inArray(attempts.status, [...FINISHED]),
      attemptIds ? inArray(attempts.id, attemptIds) : undefined,
    ));
  if (rows.length === 0) return 0;

  const values = rows.map((r) => ({
    attemptId: r.id, evaluator: EXACT_MATCH, evaluatorVersion: EXACT_MATCH_VERSION,
    result: exactMatch(scoring, r, r.expected) as unknown as Record<string, unknown>,
  }));
  for (let i = 0; i < values.length; i += 500) {
    await db.insert(evaluations).values(values.slice(i, i + 500)).onConflictDoUpdate({
      target: [evaluations.attemptId, evaluations.evaluator],
      set: {
        result: sql`excluded.result`, evaluatorVersion: sql`excluded.evaluator_version`, createdAt: sql`now()`,
      },
    });
  }
  return rows.length;
}

/** Sets (or replaces) a run's scoring config and re-scores everything it has finished so far. */
export async function rescoreRun(db: Db, runId: string, scoring: Scoring): Promise<number> {
  await db.update(runs).set({ scoring }).where(eq(runs.id, runId));
  return scoreAttempts(db, runId);
}

export interface VariantScore {
  /** Finished attempts that were scored */
  scored: number;
  passed: number;
  /** passed / scored, or null before anything was scored */
  accuracy: number | null;
  /** 95% Wilson interval for the accuracy, as fractions */
  ci95: [number, number] | null;
}

export function wilson(passed: number, n: number, z = 1.96): [number, number] | null {
  if (n === 0) return null;
  const p = passed / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Exact-match accuracy per variant of a run. */
export async function scoresByVariant(db: Db, runId: string): Promise<Map<string, VariantScore>> {
  const rows = await db.select({
    variantId: attempts.variantId,
    scored: sql<number>`count(*)::int`,
    passed: sql<number>`count(*) filter (where (${evaluations.result}->>'pass')::boolean)::int`,
  }).from(evaluations).innerJoin(attempts, eq(attempts.id, evaluations.attemptId))
    .where(and(eq(attempts.runId, runId), eq(evaluations.evaluator, EXACT_MATCH)))
    .groupBy(attempts.variantId);
  return new Map(rows.map((r) => [r.variantId, {
    scored: r.scored, passed: r.passed,
    accuracy: r.scored ? r.passed / r.scored : null,
    ci95: wilson(r.passed, r.scored),
  }]));
}
