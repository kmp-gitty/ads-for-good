// R3.2 — Lagged channel influence detected. (Theme: Channel Synergy)
//
// Stance: arriving through one channel makes a visitor measurably more likely
// to come back through another channel within weeks, so judging either channel
// on its own same-day results misses part of its effect.
//
// Source: chapter_reporting.lagged_impact_ranked — the same measure as the
// Lagged Impact page's ranked table. For every ordered channel pair (A, B) it
// compares visitors whose journey started in A with comparable visitors who
// never came through A, and reports how much more often the A group came back
// through B within `lag_days` (return-lift), with a confidence gate.
//
// History: until Dec 2026 this rule called lagged_impact_pair with arguments
// that function does not take (p_start_ts/p_end_ts instead of
// p_treatment_start/p_treatment_end/p_lag_days) and read a "correlation at
// peak lag" result it never returned. Every call errored and was skipped, so
// the rule never fired for any client.
//
// Fires on the strongest pair that clears ALL of:
//   - cell_gate_status = 'ok' (the page's own confidence gate)
//   - absolute lift >= MIN_ABS_LIFT_PP percentage points (materiality: a
//     large relative lift on a tiny base rate is not worth a card)
//   - relative lift >= MIN_REL_LIFT_PCT
//   - treated group >= MIN_TREATED_N visitors
//   - channel A is not (direct): the action is about budgeting channel A,
//     and direct traffic is not something a client can turn up or down.

import { createClient } from "@supabase/supabase-js";
import type { RuleEvaluator, RuleEvaluationResult } from "../types";
import { chapterUrl } from "@/app/chapter/_lib/urls";

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

const LAG_DAYS = 30;              // the Lagged Impact page's default lag
const TREATMENT_LOOKBACK_DAYS = 365;
const MIN_ABS_LIFT_PP = 2;
const MIN_REL_LIFT_PCT = 25;
const MIN_TREATED_N = 100;

type RankedRow = {
  channel_a: string;
  channel_b: string;
  treated_n: number;
  baseline_n: number;
  treated_return_rate: number | string;
  baseline_return_rate: number | string;
  abs_lift_pp: number | string;
  rel_lift_pct: number | string;
  cell_gate_status: string;
};

export const R3_2: RuleEvaluator = async (ctx): Promise<RuleEvaluationResult | null> => {
  const end = ctx.data_window_end;
  const start = new Date(end.getTime() - TREATMENT_LOOKBACK_DAYS * 24 * 3600 * 1000);

  const { data, error } = await supabase
    .schema("chapter_reporting")
    .rpc("lagged_impact_ranked", {
      p_client_key: ctx.client_key,
      p_treatment_start: start.toISOString(),
      p_treatment_end: end.toISOString(),
      p_lag_days: LAG_DAYS,
    });
  if (error || !Array.isArray(data)) return null;

  const candidates = (data as RankedRow[])
    .map(r => ({
      a: String(r.channel_a),
      b: String(r.channel_b),
      treated_n: Number(r.treated_n),
      treated_rate: Number(r.treated_return_rate),
      baseline_rate: Number(r.baseline_return_rate),
      abs: Number(r.abs_lift_pp),
      rel: Number(r.rel_lift_pct),
      gate: r.cell_gate_status,
    }))
    .filter(r =>
      r.gate === "ok" &&
      r.a !== r.b &&
      r.a !== "(direct)" &&
      r.treated_n >= MIN_TREATED_N &&
      r.abs >= MIN_ABS_LIFT_PP &&
      r.rel >= MIN_REL_LIFT_PCT,
    )
    .sort((x, y) => y.abs - x.abs);

  const best = candidates[0];
  if (!best) return null;

  const confidence: "strong" | "moderate" | "early_signal" =
    best.abs >= 5 && best.treated_n >= 500 ? "strong" :
    best.abs >= 3 ? "moderate" : "early_signal";

  const ordinal = best.abs >= 10 ? 3 : best.abs >= 5 ? 2 : 1;
  const band = ordinal === 3 ? "lift-10pp-plus" : ordinal === 2 ? "lift-5-10pp" : "lift-2-5pp";

  const A = titleCase(best.a);
  const B = titleCase(best.b);
  // Rates come back as fractions (0.0137 = 1.37%); lift is already in pp.
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

  return {
    rule_id: "R3.2",
    fired: true,
    subject_key: `${best.a}->${best.b}`,
    data: {
      channel_a: A,
      channel_b: B,
      lag_days: LAG_DAYS,
      rel_lift: `${Math.round(best.rel)}%`,
      abs_lift: best.abs.toFixed(1),
      treated_rate: pct(best.treated_rate),
      baseline_rate: pct(best.baseline_rate),
      treated_n: best.treated_n,
    },
    evidence: [
      {
        source: "Lagged Impact",
        fact: `${A} → ${B}: ${pct(best.treated_rate)} came back through ${B} within ${LAG_DAYS} days vs ${pct(best.baseline_rate)} of comparable visitors (+${best.abs.toFixed(1)} pp, ${best.treated_n.toLocaleString()} visitors)`,
        deeplink: chapterUrl(ctx.client_key, "connections/lagged-impact"),
      },
    ],
    confidence,
    severity_weight: "medium",
    action_type: "analytical",
    dedup_bucket: { band },
    severity_ordinal: ordinal,
  };
};

function titleCase(s: string): string {
  return s.replace(/(^|\s)\w/g, m => m.toUpperCase());
}
