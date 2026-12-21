// Response shapes of the portal API (apps/api/src/routes/portal). Timestamps arrive as ISO strings.

export type Role = "owner" | "admin" | "member";
export type SubscriptionStatus = "inactive" | "active" | "past_due" | "canceled";
export type RunStatus = "queued" | "running" | "completed" | "cancelled";
export type AttemptStatus = "pending" | "leased" | "succeeded" | "errored" | "abandoned" | "cancelled";

export interface User { id: string; email: string; name: string }

export interface OrgSummary {
  id: string;
  name: string;
  slug: string;
  role: Role;
  subscriptionStatus: SubscriptionStatus | null;
}

export interface Me { user: User; organizations: OrgSummary[] }

export interface OrgDetail {
  organization: { id: string; name: string; slug: string; createdAt: string };
  yourRole: Role;
  subscription: { status: SubscriptionStatus; plan: string | null; currentPeriodEnd: string | null };
  usage: { period: string; attemptsSubmitted: number };
  members: { userId: string; name: string; email: string; role: Role; joinedAt: string }[];
  billingMode: "stripe" | "dev";
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdBy: string | null;
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  runCount: number;
  lastRunAt: string | null;
}

export interface Dataset {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  createdAt: string;
  latestVersion: number | null;
}

export interface DatasetVersion {
  id: string;
  version: number;
  itemCount: number;
  createdAt: string;
  createdBy: string | null;
}

export interface DatasetItem {
  id: string;
  position: number;
  externalId: string | null;
  input: unknown;
  expected: unknown;
  metadata: Record<string, unknown>;
}

export type Progress = Record<AttemptStatus, number> & { total: number; done: number };

/** A configuration under test. Single-config runs have one, named "default". */
export interface RunVariant { id: string; name: string; position: number; config: Record<string, unknown> }

export interface Run {
  id: string;
  number: number;
  name: string | null;
  status: RunStatus;
  config: Record<string, unknown>;
  tags: string[];
  repeats: number;
  timeoutMs: number;
  totalAttempts: number;
  trigger: Record<string, unknown>;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  lastActivityAt: string | null;
  project: { id: string; name: string; slug: string };
  dataset: { id: string; name: string; slug: string; version: number };
  progress: Progress;
  variants: RunVariant[];
  /** How outputs are compared with expected values; null when the run isn't scored. */
  scoring: Scoring | null;
}

export interface Scoring { method: "exact_match"; outputPath?: string; expectedPath?: string; caseSensitive: boolean }

/** Exact-match result for one attempt. */
export interface Score { pass: boolean; actual: unknown; expected: unknown; reason?: string }

export interface VariantScore { scored: number; passed: number; accuracy: number | null; ci95: [number, number] | null }

export interface VariantStats {
  variantId: string;
  progress: Progress;
  latencyP50: number | null;
  latencyP95: number | null;
  metadataTotals: Record<string, { sum: number; count: number }>;
  score: VariantScore | null;
}

export interface RunDetail {
  run: Run;
  stats: { latencyP50: number | string | null; latencyP95: number | string | null; variants: VariantStats[] };
}

export interface Attempt {
  id: string;
  status: AttemptStatus;
  repeatIndex: number;
  leaseCount: number;
  output: unknown;
  error: string | null;
  latencyMs: number | null;
  metadata: Record<string, unknown>;
  leasedAt: string | null;
  completedAt: string | null;
  variant: { id: string; name: string };
  score: Score | null;
  item: { id: string; externalId: string | null; position: number; input: unknown; expected: unknown };
}

/** One row of the run matrix: an item (and repeat) with each variant's attempt, in variant order. */
export interface MatrixRow {
  item: Attempt["item"];
  repeatIndex: number;
  attempts: Omit<Attempt, "item">[];
}

/** A configuration saved on a project; runs started without config/variants use all of them. */
export interface ProjectVariant {
  id: string;
  name: string;
  config: Record<string, unknown>;
  position: number;
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------------ variant analysis (GET …/runs/:n/analysis)

export type Verdict = "better" | "worse" | "no_clear_difference" | "not_enough_data";

export interface Comparison {
  /** Variant minus baseline */
  diff: number;
  ci95: [number, number] | null;
  ratio: number | null;
  verdict: Verdict;
  items: number;
}

export interface NumericSummary { count: number; sum: number; mean: number; p50: number; p95: number }

export interface ItemChange {
  itemId: string;
  externalId: string | null;
  position: number;
  category: string | null;
  baseline: { passed: number; scored: number };
  variant: { passed: number; scored: number };
}

export interface RunAnalysis {
  baselineVariantId: string | null;
  groupBy: string;
  items: number;
  maxRepeats: number;
  scored: boolean;
  resamples: number;
  variants: {
    variantId: string;
    name: string;
    attempts: number;
    finished: number;
    succeeded: number;
    successRate: number | null;
    accuracy: { value: number; passed: number; scored: number; ci95: [number, number] | null; ciMethod: "item_bootstrap" | "wilson" } | null;
    consistency: number | null;
    allRepeatsCorrect: number | null;
    latency: { p50: number; p95: number; count: number } | null;
    metadata: Record<string, NumericSummary>;
    costPerCorrect: number | null;
  }[];
  comparisons: {
    variantId: string;
    name: string;
    accuracy: (Comparison & { pValue: number | null; pAdjusted: number | null; minDetectable: number | null }) | null;
    costUsd: Comparison | null;
    costPerCorrect: { value: number | null; baseline: number | null; ratio: number | null } | null;
    latencyP50: Comparison | null;
    regressions: ItemChange[];
    fixes: ItemChange[];
  }[];
  categories: {
    value: string | null;
    items: number;
    variants: Record<string, { passed: number; scored: number; accuracy: number | null }>;
  }[];
}

export type MatrixChanges = "disagree" | "regressions" | "fixes";
