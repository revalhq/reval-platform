"use client";

import { Badge, cx, Select, Table, Td, Th } from "@/components/ui";
import { duration } from "@/lib/format";
import { usd } from "@/lib/usage";
import type { Comparison, MatrixChanges, RunAnalysis, RunVariant, Verdict } from "@/lib/types";

const pct = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
const signed = (x: number, digits = 0) => `${x > 0 ? "+" : x < 0 ? "−" : "±"}${Math.abs(x).toFixed(digits)}`;
const pts = (x: number) => `${signed(x * 100)} pts`;
const times = (r: number | null) => (r === null ? null : `×${r < 10 ? r.toFixed(r < 1 ? 2 : 1) : Math.round(r)}`);

const VERDICT: Record<Verdict, { label: string; tone: "green" | "red" | "zinc" }> = {
  better: { label: "Better", tone: "green" },
  worse: { label: "Worse", tone: "red" },
  no_clear_difference: { label: "No clear difference", tone: "zinc" },
  not_enough_data: { label: "Not enough data", tone: "zinc" },
};

const verdictText = (v: Verdict) => (v === "better" ? "text-emerald-700" : v === "worse" ? "text-red-700" : "text-zinc-900");

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { label, tone } = VERDICT[verdict];
  return <Badge tone={tone} className="whitespace-nowrap">{label}</Badge>;
}

function Sub({ children, title }: { children: React.ReactNode; title?: string }) {
  return <div className="text-[11px] whitespace-nowrap text-zinc-500 tabular-nums" title={title}>{children}</div>;
}

/** "−0.0021 [−0.003, −0.001]" style interval for a comparison, using the given formatter. */
function interval(c: Comparison, format: (x: number) => string) {
  return c.ci95 ? `95% CI ${format(c.ci95[0])} to ${format(c.ci95[1])}` : "Not enough items for an interval";
}

/**
 * Each variant against the chosen baseline, paired by item. Colours follow the verdict (the 95% interval
 * of the difference excludes zero), not the raw number, so noise isn't shown as a win.
 */
export function BaselineComparison({ analysis, variants, onBaseline, onShowChanges }: {
  analysis: RunAnalysis;
  variants: RunVariant[];
  onBaseline: (variantId: string) => void;
  onShowChanges: (changes: MatrixChanges, variantId: string) => void;
}) {
  const baselineId = analysis.baselineVariantId;
  const byVariant = new Map(analysis.variants.map((v) => [v.variantId, v]));
  const cmp = new Map(analysis.comparisons.map((c) => [c.variantId, c]));
  const hasCost = analysis.variants.some((v) => v.metadata.costUsd);
  const hasBot = analysis.variants.some((v) => v.metadata.botLatencyMs);
  const hasQuestions = analysis.variants.some((v) => v.metadata.questionsAsked);
  const repeats = analysis.maxRepeats > 1;
  const mde = analysis.comparisons.map((c) => c.accuracy?.minDetectable).filter((x): x is number => typeof x === "number");

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 px-4 py-2.5 text-sm">
        <label htmlFor="baseline" className="text-zinc-600">Compare with</label>
        <div className="w-48">
          <Select id="baseline" value={baselineId ?? ""} onChange={(e) => onBaseline(e.target.value)}>
            {variants.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </Select>
        </div>
        <span className="text-xs text-zinc-500">
          Paired by item: {analysis.items} items{repeats && `, up to ${analysis.maxRepeats} repeats each (averaged per item)`}.
        </span>
      </div>
      <Table>
        <thead className="bg-zinc-50">
          <tr>
            <Th>Variant</Th>
            {analysis.scored && <Th className="text-right">Accuracy</Th>}
            {analysis.scored && <Th>vs baseline</Th>}
            {analysis.scored && repeats && <Th className="text-right">Consistent</Th>}
            {hasCost && <Th className="text-right">Avg cost</Th>}
            {hasCost && analysis.scored && <Th className="text-right">Cost per correct</Th>}
            <Th className="text-right">Latency p50</Th>
            {hasBot && <Th className="text-right">Bot time p50</Th>}
            {hasQuestions && <Th className="text-right">Questions</Th>}
            {analysis.scored && <Th className="text-right">Items changed</Th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100">
          {variants.map((v) => {
            const s = byVariant.get(v.id);
            if (!s) return null;
            const c = cmp.get(v.id);
            const isBase = v.id === baselineId;
            const acc = c?.accuracy;
            return (
              <tr key={v.id} className={cx(isBase && "bg-zinc-50/60")}>
                <Td>
                  <span className="font-mono text-sm font-medium text-zinc-900">{v.name}</span>
                  {isBase && <Badge className="ml-2">baseline</Badge>}
                </Td>
                {analysis.scored && (
                  <Td className="text-right tabular-nums">
                    <div className="text-zinc-900">{pct(s.accuracy?.value)}</div>
                    {s.accuracy?.ci95 && (
                      <Sub title={s.accuracy.ciMethod === "item_bootstrap"
                        ? "95% interval, resampling items (repeats of an item are not independent)" : "95% Wilson interval"}>
                        {pct(s.accuracy.ci95[0])}–{pct(s.accuracy.ci95[1])}
                      </Sub>
                    )}
                  </Td>
                )}
                {analysis.scored && (
                  <Td>
                    {isBase ? <span className="text-zinc-400">—</span> : acc ? (
                      <div className="flex flex-col items-start gap-1">
                        <span className="flex items-center gap-2">
                          <span className={cx("font-semibold whitespace-nowrap tabular-nums", verdictText(acc.verdict))}>{pts(acc.diff)}</span>
                          <VerdictBadge verdict={acc.verdict} />
                        </span>
                        <Sub title={`p = ${acc.pValue?.toFixed(3) ?? "—"} (paired sign-flip test), ${acc.pAdjusted?.toFixed(3) ?? "—"} after Holm correction across variants`}>
                          {acc.ci95 ? `${pts(acc.ci95[0])} to ${pts(acc.ci95[1])}` : "no interval"}
                          {acc.pAdjusted !== null && ` · p ${acc.pAdjusted < 0.001 ? "< 0.001" : `= ${acc.pAdjusted.toFixed(3)}`}`}
                        </Sub>
                      </div>
                    ) : <span className="text-zinc-400">—</span>}
                  </Td>
                )}
                {analysis.scored && repeats && (
                  <Td className="text-right tabular-nums">
                    <div className="text-zinc-900" title="Items that gave the same answer in every repeat">{pct(s.consistency)}</div>
                    <Sub title="Items answered correctly in every repeat">{pct(s.allRepeatsCorrect)} all right</Sub>
                  </Td>
                )}
                {hasCost && (
                  <Td className="text-right tabular-nums">
                    <div className={cx(c?.costUsd ? verdictText(c.costUsd.verdict) : "text-zinc-900")}
                      title={c?.costUsd ? interval(c.costUsd, usd) : undefined}>
                      {s.metadata.costUsd ? usd(s.metadata.costUsd.mean) : "—"}
                    </div>
                    {c?.costUsd?.ratio !== null && c?.costUsd?.ratio !== undefined && <Sub>{times(c.costUsd.ratio)} baseline</Sub>}
                  </Td>
                )}
                {hasCost && analysis.scored && (
                  <Td className="text-right tabular-nums">
                    <div className="text-zinc-900" title="Total cost / correct answers">{s.costPerCorrect === null ? "—" : usd(s.costPerCorrect)}</div>
                    {c?.costPerCorrect?.ratio != null && <Sub>{times(c.costPerCorrect.ratio)} baseline</Sub>}
                  </Td>
                )}
                <Td className="text-right tabular-nums">
                  <div className={cx(c?.latencyP50 ? verdictText(c.latencyP50.verdict) : "text-zinc-900")}
                    title={c?.latencyP50 ? interval(c.latencyP50, (x) => `${signed(x / 1000, 1)}s`) : "Solver wall time per attempt"}>
                    {duration(s.latency?.p50)}
                  </div>
                  <Sub>p95 {duration(s.latency?.p95)}</Sub>
                </Td>
                {hasBot && (
                  <Td className="text-right tabular-nums">
                    <div className="text-zinc-900" title="Time spent inside the app under test (botLatencyMs), per attempt">
                      {duration(s.metadata.botLatencyMs?.p50)}
                    </div>
                    <Sub>p95 {duration(s.metadata.botLatencyMs?.p95)}</Sub>
                  </Td>
                )}
                {hasQuestions && (
                  <Td className="text-right tabular-nums">
                    <div className="text-zinc-900">{s.metadata.questionsAsked ? s.metadata.questionsAsked.mean.toFixed(1) : "—"}</div>
                    <Sub>avg per attempt</Sub>
                  </Td>
                )}
                {analysis.scored && (
                  <Td className="text-right text-xs whitespace-nowrap tabular-nums">
                    {isBase || !c ? <span className="text-zinc-400">—</span> : (
                      <span className="inline-flex gap-2">
                        <button type="button" disabled={c.regressions.length === 0}
                          onClick={() => onShowChanges("regressions", v.id)}
                          className={cx("font-medium", c.regressions.length ? "text-red-700 hover:underline" : "text-zinc-400")}
                          title="Items this variant got right less often than the baseline">
                          {c.regressions.length} worse
                        </button>
                        <button type="button" disabled={c.fixes.length === 0}
                          onClick={() => onShowChanges("fixes", v.id)}
                          className={cx("font-medium", c.fixes.length ? "text-emerald-700 hover:underline" : "text-zinc-400")}
                          title="Items this variant got right more often than the baseline">
                          {c.fixes.length} better
                        </button>
                      </span>
                    )}
                  </Td>
                )}
              </tr>
            );
          })}
        </tbody>
      </Table>
      <p className="border-t border-zinc-100 px-4 py-2.5 text-xs text-zinc-500">
        A difference is called better or worse only when its 95% interval ({analysis.resamples.toLocaleString()} bootstrap
        resamples of the items) excludes zero.
        {mde.length > 0 && (
          <> With {analysis.items} items, accuracy differences smaller than about{" "}
            <span className="font-medium text-zinc-700">{Math.round(Math.max(...mde) * 100)} points</span> can’t be told apart
            reliably; add items to detect smaller ones.</>
        )}
      </p>
    </>
  );
}

const shade = (acc: number | null) =>
  acc === null ? "" : acc >= 0.9 ? "bg-emerald-50" : acc >= 0.7 ? "bg-lime-50" : acc >= 0.5 ? "bg-amber-50" : "bg-red-50";

/** Accuracy per item category (an item metadata field) and variant. */
export function CategoryTable({ analysis, variants }: { analysis: RunAnalysis; variants: RunVariant[] }) {
  return (
    <Table>
      <thead className="bg-zinc-50">
        <tr>
          <Th><span className="font-mono normal-case">{analysis.groupBy}</span></Th>
          <Th className="w-20 text-right">Items</Th>
          {variants.map((v) => (
            <Th key={v.id} className="text-right">
              <span className={cx("normal-case", v.id === analysis.baselineVariantId && "underline decoration-dotted")}
                title={v.id === analysis.baselineVariantId ? "Baseline" : undefined}>{v.name}</span>
            </Th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-zinc-100">
        {analysis.categories.map((c) => (
          <tr key={c.value ?? "\u0000none"}>
            <Td>{c.value ?? <span className="text-zinc-400">(none)</span>}</Td>
            <Td className="text-right text-zinc-600 tabular-nums">{c.items}</Td>
            {variants.map((v) => {
              const cell = c.variants[v.id];
              return (
                <Td key={v.id} className={cx("text-right tabular-nums", shade(cell?.accuracy ?? null))}>
                  <div className="text-zinc-900">{pct(cell?.accuracy)}</div>
                  {cell && cell.scored > 0 && <Sub>{cell.passed}/{cell.scored}</Sub>}
                </Td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
