// Weekly Recommendations engine cron — Mondays 06:00 UTC.
//
// For each active client:
//   For each enabled rule in chapter_recommendations.rules:
//     Run rule evaluator (pre-written SQL, parameterized by client + window)
//     If fired:
//       Compute severity bucket (rule-declared or coarse default)
//       Render card text via Claude (or fallback template substitution)
//       writeFindingRow:
//         if active finding exists for (client, rule, subject):
//           UPDATE in place — new state via bucket comparison, append to history
//         else:
//           INSERT new row — set prior_finding_id if a resolved row exists
//   Mark stale findings as 'resolved' when this run didn't refire them
//   (compared by last_observed_at vs run_started_at)
//
// Part 2 (write-time dedup) — one row per active finding for a (client, rule,
// subject), updated in place as long as the finding is active. Substance
// change is detected via severity-band bucketing (escalation-asymmetric —
// escalation triggers state='changed', de-escalation while still triggering
// is state='standing' with confidence attenuation captured on the row).
// See CLAUDE.md "Recommendations dedup Part 2" for the design rationale.
//
// Failure surfacing: any cron-level error → GChat alert. Per-rule failures are
// caught and logged but don't kill the run.

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { unauthorizedIfNotCron } from "@/app/lib/monitoring/auth";
import { postToGChat } from "@/app/lib/monitoring/gchat";
import { RULE_EVALUATORS } from "@/app/lib/recommendations/rules";
import { renderRecommendationCard } from "@/app/lib/claude/render-card";
import type { RuleEvaluationResult } from "@/app/lib/recommendations/types";

// 800 = Vercel Pro max. 300 was too tight: EOS alone now needs ~2-4 min and the
// run was killed mid-client on Dec 21 and Dec 28 2026, leaving its run row
// 'running' (stuck-run alerts) and skipping every client after it.
export const maxDuration = 800;

// Time limits, so the engine stops itself before Vercel kills it:
//   RULE_TIMEOUT_MS   one rule evaluation (its SQL + Claude render + write).
//                     A rule over this is abandoned and counted as timed out.
//   RUN_DEADLINE_MS   the whole invocation. Rules not started by then are
//                     skipped and the client's run is closed as 'error' with
//                     the reason, instead of being left 'running'.
// Rules that time out or are skipped never resolve their existing findings
// (see markStaleAsResolved), so a slow week cannot wipe a client's cards.
const RULE_TIMEOUT_MS = 90_000;
const RUN_DEADLINE_MS = 720_000;
// Clients run in parallel so one slow client cannot starve the rest.
const CLIENT_CONCURRENCY = 4;

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

const TRAILING_WINDOW_DAYS = 7;

type RuleConfig = {
  rule_id: string;
  theme: string;
  name: string;
  severity_weight: "high" | "medium" | "low";
  phrasing_template: { headline: string; story: string };
  action_template: { action: string };
  action_type: "mechanical" | "analytical" | "strategic_prompting";
  enabled: boolean;
};

// Flywheel — a "surprise" is an emerging-pattern / outlier finding that is new
// or newly escalated this run. Collected per client and posted as one digest to
// Chapter Data Alerts so an operator can review it and, if it's worth watching
// everywhere, promote the pattern to a named rule that runs for all tenants.
type SurpriseFinding = {
  client_key: string;
  rule_id: string;
  rule_name: string;
  subject_key: string | null;
  headline: string;
  confidence: string;
  state: "new" | "changed";
};

type RunSummary = {
  client_key: string;
  ok: boolean;
  rules_evaluated: number;
  rules_fired: number;
  rules_skipped: number;
  api_calls: number;
  fallback_renders: number;
  surprises: SurpriseFinding[];
  error?: string;
};

export async function GET(req: NextRequest) {
  const unauthorized = unauthorizedIfNotCron(req);
  if (unauthorized) return unauthorized;

  // One-shot verification affordance — `?test_flywheel=1` posts a clearly-marked
  // SAMPLE surprise digest to the Chapter Data Alerts space (to confirm routing +
  // format) without running the engine. Cron-auth gated like the rest of the route.
  if (new URL(req.url).searchParams.get("test_flywheel") === "1") {
    const sample: SurpriseFinding[] = [
      { client_key: "eos_fabrics", rule_id: "R6.3", rule_name: "Outlier behavior detected", subject_key: "revenue", headline: "Daily revenue hit $3,120 this day — outside the normal range of $400-$1,900.", confidence: "strong", state: "new" },
      { client_key: "not_so_cavalier", rule_id: "R6.2", rule_name: "Sustained directional trend across the lifecycle", subject_key: "time_to_close", headline: "Median time-to-close rose for 5 consecutive periods.", confidence: "moderate", state: "changed" },
    ];
    try {
      await postToGChat({ text: "🧪 *TEST (sample data)* — " + buildSurpriseDigest(sample) });
      return NextResponse.json({ ok: true, test_flywheel: "posted" });
    } catch (err) {
      return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  const summaries: RunSummary[] = [];
  let topLevelError: string | null = null;
  const deadline = Date.now() + RUN_DEADLINE_MS;

  try {
    // Active clients from client_secrets (the source-of-truth for "is this
    // client operational right now").
    const { data: clients, error: clientsErr } = await supabase
      .schema("chapter_config")
      .from("client_secrets")
      .select("client_key")
      .is("revoked_at", null);
    if (clientsErr) throw clientsErr;
    // Only clients that have the full Chapter dashboard ('chapter' in
    // tools_enabled): that is the only place Recommendations are shown.
    // Tools-only clients (ACJ: Chapter Links; self-serve trials) are skipped.
    // A client gets Recommendations again as soon as 'chapter' is added.
    const { data: dashClients, error: dashErr } = await supabase
      .schema("chapter_config")
      .from("clients")
      .select("client_key")
      .contains("tools_enabled", ["chapter"]);
    if (dashErr) throw dashErr;
    const withDashboard = new Set((dashClients ?? []).map((r) => r.client_key as string));
    const clientKeys = Array.from(new Set((clients ?? []).map((r) => r.client_key as string)))
      .filter((k) => withDashboard.has(k));

    // Rule config — fetched once, reused across all clients in this run.
    const { data: rules, error: rulesErr } = await supabase
      .schema("chapter_recommendations")
      .from("rules")
      .select("*")
      .eq("enabled", true);
    if (rulesErr) throw rulesErr;
    const ruleConfigs = (rules ?? []) as RuleConfig[];

    const queue = [...clientKeys];
    const worker = async () => {
      for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
        summaries.push(await runForClient(k, ruleConfigs, deadline));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CLIENT_CONCURRENCY, queue.length) }, worker));
  } catch (err) {
    // Supabase errors are plain objects (not Error instances), so `String(err)`
    // gives "[object Object]". JSON-stringify when the err isn't an Error to
    // surface the actual `code`/`details`/`hint`/`message`. Always log the raw
    // value too — Vercel's logger expands objects so the trace is intact.
    topLevelError = err instanceof Error
      ? err.message
      : (err && typeof err === "object" ? safeStringify(err) : String(err));
    console.error("[refresh-recommendations] top-level error (raw):", err);
    console.error("[refresh-recommendations] top-level error (str):", topLevelError);
  }

  // GChat alert on any failure.
  const failures = summaries.filter((s) => !s.ok);
  if (topLevelError || failures.length > 0) {
    const lines: string[] = [];
    lines.push(`🚨 *Recommendations cron — issues*`);
    if (topLevelError) lines.push(`  ❌ top-level: ${topLevelError.slice(0, 200)}`);
    for (const f of failures) {
      lines.push(`  ❌ \`${f.client_key}\` — ${(f.error ?? "unknown").slice(0, 160)}`);
    }
    try {
      await postToGChat({ text: lines.join("\n") });
    } catch (err) {
      console.error("[refresh-recommendations] GChat post failed:", err);
    }
  }

  // Flywheel — post new/escalated outlier + emerging-pattern findings to the
  // Chapter Data Alerts space (same webhook as the operational alerts) so an
  // operator can review a surprise and promote worthwhile patterns to named
  // rules that then run for every tenant. Silent when there's nothing new.
  const surprises = summaries.flatMap((s) => s.surprises ?? []);
  if (surprises.length > 0) {
    try {
      await postToGChat({ text: buildSurpriseDigest(surprises) });
    } catch (err) {
      console.error("[refresh-recommendations] flywheel GChat post failed:", err);
    }
  }

  return NextResponse.json({
    ok: !topLevelError && failures.length === 0,
    summaries,
    top_level_error: topLevelError,
  });
}

async function runForClient(
  clientKey: string,
  ruleConfigs: RuleConfig[],
  deadline: number,
): Promise<RunSummary> {
  const windowEnd = new Date();
  const windowStart = new Date(windowEnd.getTime() - TRAILING_WINDOW_DAYS * 24 * 3600 * 1000);

  // Open run row
  const { data: runRow, error: runErr } = await supabase
    .schema("chapter_recommendations")
    .from("runs")
    .insert({ client_key: clientKey, status: "running" })
    .select("id")
    .single();
  if (runErr || !runRow) {
    return {
      client_key: clientKey, ok: false,
      rules_evaluated: 0, rules_fired: 0, rules_skipped: 0, api_calls: 0, fallback_renders: 0,
      surprises: [],
      error: runErr?.message ?? "could not open run row",
    };
  }
  const runId = runRow.id as string;

  let evaluated = 0;
  let fired = 0;
  let skipped = 0;
  let apiCalls = 0;
  let fallbacks = 0;
  let inserted = 0;
  let updated = 0;
  const surprises: SurpriseFinding[] = [];
  // Rules that ran to completion (fired or not). Only these may resolve their
  // stale findings: a rule that errored, timed out or was skipped by the
  // deadline says nothing about whether its finding still holds.
  const completedRuleIds: string[] = [];
  const timedOut: string[] = [];
  let notStarted = 0;
  // Timestamp captured once at run start — used as the "touched this run"
  // marker for the stale-findings sweep. Any active finding whose
  // last_observed_at < run_started_at didn't fire this run → resolved.
  const runStartedAt = new Date();

  try {
    for (const ruleCfg of ruleConfigs) {
      const evaluator = RULE_EVALUATORS[ruleCfg.rule_id];
      if (!evaluator) {
        skipped++;
        continue;
      }
      if (Date.now() + 5_000 > deadline) {
        notStarted++;
        skipped++;
        continue;
      }
      evaluated++;
      const ruleBudget = Math.min(RULE_TIMEOUT_MS, deadline - Date.now());
      try {
        const outcome = await withTimeout(
          evaluateRule(ruleCfg, evaluator),
          ruleBudget,
        );
        if (outcome === TIMED_OUT) {
          timedOut.push(ruleCfg.rule_id);
          skipped++;
          console.warn(`[refresh-recommendations] rule ${ruleCfg.rule_id} timed out for ${clientKey} after ${Math.round(ruleBudget / 1000)}s`);
          continue;
        }
        completedRuleIds.push(ruleCfg.rule_id);
        if (!outcome) continue;
        const { result, rendered, writeResult } = outcome;
        if (rendered.render_method === "claude") apiCalls++;
        else fallbacks++;
        if (writeResult.action === "inserted") inserted++;
        else updated++;
        fired++;

        // Flywheel — an emerging-pattern / outlier finding that's new or newly
        // escalated is a "surprise" worth an operator's eyes this week.
        if (
          ruleCfg.theme === "emerging_patterns" &&
          (writeResult.state === "new" || writeResult.state === "changed")
        ) {
          surprises.push({
            client_key: clientKey,
            rule_id: ruleCfg.rule_id,
            rule_name: ruleCfg.name,
            subject_key: result.subject_key,
            headline: rendered.card.headline,
            confidence: result.confidence,
            state: writeResult.state,
          });
        }
      } catch (err) {
        console.warn(`[refresh-recommendations] rule ${ruleCfg.rule_id} failed for ${clientKey}:`, err);
        skipped++;
      }
    }

    async function evaluateRule(ruleCfg: RuleConfig, evaluator: (typeof RULE_EVALUATORS)[string]) {
        const result = await evaluator({
          client_key: clientKey,
          data_window_start: windowStart,
          data_window_end: windowEnd,
        });
        if (!result || !result.fired) return null;

        // Compute severity bucket. Rule-declared takes precedence; coarse
        // default handles unimplemented rules.
        const bucket = result.dedup_bucket !== undefined && result.severity_ordinal !== undefined
          ? { bucket: result.dedup_bucket, ordinal: result.severity_ordinal }
          : defaultBucket(result.data);

        // Render card text via Claude.
        const rendered = await renderRecommendationCard(
          ruleCfg.phrasing_template,
          { action: result.action_override ?? ruleCfg.action_template.action },
          result.data,
        );

        const writeResult = await writeFindingRow({
          clientKey,
          ruleCfg,
          result,
          bucket,
          rendered,
          runStartedAt,
          windowStart,
          windowEnd,
        });
        return { result, rendered, writeResult };
    }

    // Resolve stale findings — active findings whose last_observed_at is
    // older than this run's start didn't fire this run → resolved. Limited to
    // rules that ran to completion this run.
    await markStaleAsResolved(clientKey, runStartedAt, completedRuleIds);

    const incomplete = timedOut.length > 0 || notStarted > 0;
    const incompleteMsg = incomplete
      ? [
          timedOut.length ? `timed out: ${timedOut.join(", ")}` : "",
          notStarted ? `${notStarted} rule(s) not started (run deadline)` : "",
        ].filter(Boolean).join("; ")
      : null;

    await supabase
      .schema("chapter_recommendations")
      .from("runs")
      .update({
        status: incomplete ? "error" : "ok",
        error_message: incompleteMsg,
        completed_at: new Date().toISOString(),
        rules_evaluated: evaluated,
        rules_fired: fired,
        rules_skipped: skipped,
        api_calls: apiCalls,
        fallback_renders: fallbacks,
      })
      .eq("id", runId);

    console.log(`[refresh-recommendations] ${clientKey}: ${fired} fired (${inserted} inserted, ${updated} updated)`);

    return {
      client_key: clientKey, ok: !incomplete,
      rules_evaluated: evaluated, rules_fired: fired, rules_skipped: skipped,
      api_calls: apiCalls, fallback_renders: fallbacks,
      surprises,
      ...(incompleteMsg ? { error: incompleteMsg } : {}),
    };
  } catch (err) {
    const errMsg = err instanceof Error
      ? err.message
      : (err && typeof err === "object" ? safeStringify(err) : String(err));
    console.error(`[refresh-recommendations] per-client error for ${clientKey} (raw):`, err);
    await supabase
      .schema("chapter_recommendations")
      .from("runs")
      .update({
        status: "error", completed_at: new Date().toISOString(),
        rules_evaluated: evaluated, rules_fired: fired, rules_skipped: skipped,
        api_calls: apiCalls, fallback_renders: fallbacks, error_message: errMsg,
      })
      .eq("id", runId);
    return {
      client_key: clientKey, ok: false,
      rules_evaluated: evaluated, rules_fired: fired, rules_skipped: skipped,
      api_calls: apiCalls, fallback_renders: fallbacks, surprises, error: errMsg,
    };
  }
}

// Part 2 write-time dedup helpers.

type FindingState = "new" | "standing" | "changed" | "resolved";
type Bucket = { bucket: Record<string, unknown>; ordinal: number };

type ActiveFinding = {
  id: string;
  state: FindingState;
  dedup_bucket: Record<string, unknown> | null;
  dedup_ordinal: number | null;
  confidence: string;
  raw_metrics: Record<string, unknown> | null;
  last_observed_at: string;
  first_observed_at: string;
  run_count: number;
  history: unknown[] | null;
};

type WriteFindingArgs = {
  clientKey: string;
  ruleCfg: RuleConfig;
  result: RuleEvaluationResult;
  bucket: Bucket;
  rendered: { render_method: "claude" | "fallback"; card: { headline: string; story: string; action: string } };
  runStartedAt: Date;
  windowStart: Date;
  windowEnd: Date;
};

// One row per active finding for a (client, rule, subject). If an active row
// exists, update it in place (state via bucket comparison, append prior
// observation to history). Otherwise insert a new row and set prior_finding_id
// if a prior resolved row exists for the same (rule, subject).
async function writeFindingRow(
  args: WriteFindingArgs,
): Promise<{ action: "inserted" | "updated"; state: FindingState; findingId: string }> {
  const { clientKey, ruleCfg, result, bucket, rendered, runStartedAt, windowStart, windowEnd } = args;

  const active = await lookupActiveFinding(clientKey, result.rule_id, result.subject_key);

  if (active) {
    // Update path: determine state via bucket comparison.
    const priorBucket = active.dedup_bucket ?? {};
    const priorOrdinal = active.dedup_ordinal ?? 0;

    let newState: FindingState;
    if (stableStringify(priorBucket) === stableStringify(bucket.bucket)) {
      newState = "standing";
    } else if (bucket.ordinal > priorOrdinal) {
      newState = "changed";
    } else {
      // De-escalation while still triggering — attenuation captured by
      // confidence transition, state stays standing.
      newState = "standing";
    }

    const priorSnapshot = {
      observed_at: active.last_observed_at,
      confidence: active.confidence,
      raw_metrics: active.raw_metrics,
      dedup_bucket: priorBucket,
      dedup_ordinal: priorOrdinal,
      state_transition_to: active.state,
    };
    const priorHistory: unknown[] = Array.isArray(active.history) ? active.history : [];
    const newHistory = [...priorHistory, priorSnapshot].slice(-20);

    const { error: updateErr } = await supabase
      .schema("chapter_recommendations")
      .from("findings")
      .update({
        state: newState,
        confidence: result.confidence,
        severity_weight: result.severity_weight,
        action_type: result.action_type,
        raw_metrics: result.data,
        dedup_bucket: bucket.bucket,
        dedup_ordinal: bucket.ordinal,
        last_observed_at: runStartedAt.toISOString(),
        run_count: active.run_count + 1,
        history: newHistory,
        headline: rendered.card.headline,
        story: rendered.card.story,
        action: rendered.card.action,
        evidence: result.evidence,
        render_method: rendered.render_method,
        data_window_end: windowEnd.toISOString(),
      })
      .eq("id", active.id);

    if (updateErr) throw updateErr;

    return { action: "updated", state: newState, findingId: active.id };
  }

  // Insert path — look up the most recent resolved finding to set prior_finding_id.
  const priorResolvedId = await lookupPriorResolvedFinding(clientKey, result.rule_id, result.subject_key);
  const nowIso = runStartedAt.toISOString();

  const { data: insertedRow, error: insertErr } = await supabase
    .schema("chapter_recommendations")
    .from("findings")
    .insert({
      client_key: clientKey,
      rule_id: result.rule_id,
      theme: ruleCfg.theme,
      subject_key: result.subject_key,
      state: "new",
      confidence: result.confidence,
      severity_weight: result.severity_weight,
      action_type: result.action_type,
      raw_metrics: result.data,
      dedup_bucket: bucket.bucket,
      dedup_ordinal: bucket.ordinal,
      evidence: result.evidence,
      headline: rendered.card.headline,
      story: rendered.card.story,
      action: rendered.card.action,
      render_method: rendered.render_method,
      generated_at: nowIso,
      first_observed_at: nowIso,
      last_observed_at: nowIso,
      run_count: 1,
      history: [],
      prior_finding_id: priorResolvedId,
      data_window_start: windowStart.toISOString(),
      data_window_end: windowEnd.toISOString(),
    })
    .select("id")
    .single();

  if (insertErr || !insertedRow) throw insertErr ?? new Error("insert returned no row");

  return { action: "inserted", state: "new", findingId: insertedRow.id as string };
}

async function lookupActiveFinding(
  clientKey: string,
  ruleId: string,
  subjectKey: string | null,
): Promise<ActiveFinding | null> {
  let q = supabase
    .schema("chapter_recommendations")
    .from("findings")
    .select("id, state, dedup_bucket, dedup_ordinal, confidence, raw_metrics, last_observed_at, first_observed_at, run_count, history")
    .eq("client_key", clientKey)
    .eq("rule_id", ruleId)
    .neq("state", "resolved")     // Fix for the resolved-lookup bug — never treat a resolved row as prior
    .is("dismissed_at", null);
  q = subjectKey === null ? q.is("subject_key", null) : q.eq("subject_key", subjectKey);
  const { data } = await q.order("last_observed_at", { ascending: false }).limit(1).maybeSingle();
  return (data as ActiveFinding | null) ?? null;
}

async function lookupPriorResolvedFinding(
  clientKey: string,
  ruleId: string,
  subjectKey: string | null,
): Promise<string | null> {
  let q = supabase
    .schema("chapter_recommendations")
    .from("findings")
    .select("id")
    .eq("client_key", clientKey)
    .eq("rule_id", ruleId)
    .eq("state", "resolved")
    .is("dismissed_at", null);
  q = subjectKey === null ? q.is("subject_key", null) : q.eq("subject_key", subjectKey);
  const { data } = await q.order("generated_at", { ascending: false }).limit(1).maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

// Coarse default bucket for rules that don't declare their own. Looks for a
// primary numeric metric in a conventional order + quartile-buckets it.
// Rules with compound or trend-shape metrics should override with an explicit
// dedup_bucket + severity_ordinal on their RuleEvaluationResult return.
function defaultBucket(data: Record<string, unknown>): Bucket {
  const candidates = ["pct_change", "bot_share", "stitching_share", "current_share_pct", "score"];
  let primaryValue: number | null = null;
  let primaryKey: string | null = null;

  for (const key of candidates) {
    const v = data[key];
    if (typeof v === "number") {
      primaryValue = v;
      primaryKey = key;
      break;
    }
    if (typeof v === "string") {
      const parsed = parseFloat(v);
      if (!isNaN(parsed)) {
        primaryValue = parsed;
        primaryKey = key;
        break;
      }
    }
  }

  if (primaryValue === null) {
    // Rule fired without a numeric primary metric — one bucket while active,
    // so it stays 'standing' after the first observation.
    return { bucket: { band: "unmatched" }, ordinal: 1 };
  }

  if (primaryValue < 25)  return { bucket: { primary_key: primaryKey, band: "q1-0-25" }, ordinal: 1 };
  if (primaryValue < 50)  return { bucket: { primary_key: primaryKey, band: "q2-25-50" }, ordinal: 2 };
  if (primaryValue < 100) return { bucket: { primary_key: primaryKey, band: "q3-50-100" }, ordinal: 3 };
  return { bucket: { primary_key: primaryKey, band: "q4-100-plus" }, ordinal: 4 };
}

async function markStaleAsResolved(
  clientKey: string,
  runStartedAt: Date,
  completedRuleIds: string[],
): Promise<void> {
  // Any active finding whose last_observed_at is older than this run's start
  // wasn't touched by this run → the rule stopped firing for that (rule, subject).
  // Transition to state='resolved'. Only for rules that ran to completion: a
  // rule that errored or timed out must not resolve its findings.
  if (completedRuleIds.length === 0) return;
  const { error } = await supabase
    .schema("chapter_recommendations")
    .from("findings")
    .update({ state: "resolved" })
    .eq("client_key", clientKey)
    .neq("state", "resolved")
    .is("dismissed_at", null)
    .lt("last_observed_at", runStartedAt.toISOString())
    .in("rule_id", completedRuleIds);

  if (error) {
    console.warn(`[refresh-recommendations] markStaleAsResolved failed for ${clientKey}:`, error);
  }
}

// Build the flywheel digest — one message summarizing this run's new/escalated
// surprises across all clients, with the promote-to-a-named-rule call to action.
function buildSurpriseDigest(surprises: SurpriseFinding[]): string {
  const n = surprises.length;
  const lines: string[] = [];
  lines.push(`🔎 *Recommendations — ${n} new surprise${n === 1 ? "" : "s"} to review*`);
  lines.push(
    `The outlier + emerging-pattern scanner flagged ${n === 1 ? "a finding that is" : "findings that are"} new or newly escalated this run. Review, and if a pattern is worth watching everywhere, promote it to a named rule so it runs for every tenant.`,
  );
  lines.push("");
  for (const s of surprises) {
    const subj = s.subject_key ? ` · ${s.subject_key}` : "";
    lines.push(`• \`${s.client_key}\` — ${s.rule_name}${subj}: ${truncate(s.headline, 140)} _(${s.confidence}, ${s.state})_`);
  }
  lines.push("");
  lines.push(`→ Dashboard → Recommendations (Emerging Patterns)`);
  return lines.join("\n");
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

const TIMED_OUT = Symbol("timed_out");

// Resolves to TIMED_OUT if `p` hasn't settled within `ms`. The abandoned work
// keeps running in the background until the function exits; its database
// queries are capped by the server's own statement timeouts.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

// JSON.stringify with a tolerant fallback for circular refs or BigInts.
function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((v as Record<string, unknown>)[k])).join(",") + "}";
}
