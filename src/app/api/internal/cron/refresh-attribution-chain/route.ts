// Nightly refresh of the per-client attribution chain:
//   lifecycle_chapters_snapshot → canonical_v1_snapshot → canonical_v2_snapshot
// All three stages run in one SQL call per client via
// chapter_reporting.refresh_full_attribution_chain(client_key). Posts a
// GChat alert only on failure.
//
// Sprint 1.1 — Cron parallelism.
// Clients run with bounded concurrency. At 10 clients × ~130s each, sequential
// blows Vercel's 600s maxDuration; with CONCURRENCY=5 we finish in ~5 min.
// Concurrency is bounded to avoid spiking Supabase connection load when N grows.

import { NextRequest, NextResponse } from "next/server";
import postgres from "postgres";
import { unauthorizedIfNotCron } from "../../../../lib/monitoring/auth";
import { postToGChat } from "../../../../lib/monitoring/gchat";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

const CONCURRENCY = 5;

type StageRow = {
  client_key: string;
  snapshot_ts_hi: string;
  lifecycle_inserted: string;
  lifecycle_remaining: boolean;
  canonical_v1_inserted: string;
  canonical_v2_inserted: string;
  total_elapsed: string;
};

export async function GET(req: NextRequest) {
  const authError = unauthorizedIfNotCron(req);
  if (authError) return authError;

  const directUrl = process.env.DATABASE_DIRECT_URL;
  if (!directUrl) {
    return NextResponse.json({ error: "DATABASE_DIRECT_URL not set" }, { status: 500 });
  }

  // Pool size = CONCURRENCY so workers can actually run in parallel.
  // The orchestrator SQL function sets its own statement_timeout, so we don't
  // need a session-level SET (which wouldn't apply across pooled connections anyway).
  const sql = postgres(directUrl, {
    max: CONCURRENCY,
    keep_alive: 60,
    connect_timeout: 30,
  });

  const startedAt = new Date();
  const summary: StageRow[] = [];
  const errors: { client_key: string; error: string }[] = [];

  try {
    const clients = await sql<{ client_key: string }[]>`
      SELECT DISTINCT client_key FROM chapter_config.client_secrets
      WHERE revoked_at IS NULL ORDER BY client_key
    `;

    // Bounded-concurrency worker pool. Each worker pulls from the shared
    // queue until empty. With N=3 clients and CONCURRENCY=5, all 3 run in
    // parallel and the 2 spare workers exit immediately. With N=50 and
    // CONCURRENCY=5, workers cycle through the queue 10 times.
    const queue: string[] = clients.map((c) => c.client_key);

    async function worker(): Promise<void> {
      for (;;) {
        const client_key = queue.shift();
        if (!client_key) return;
        try {
          // The orchestrator calls set_config('statement_timeout','30min')
          // INSIDE its body, but that cannot change the timer of the statement
          // already running, so the call was capped by the postgres role
          // default (30min). EOS crossed 30 min on Dec 10 2026: the whole
          // chain transaction rolled back (no _snapshot_runs rows, no alert,
          // since the Lambda is long dead by then) and the watermark never
          // advanced, so each night's affected set was bigger than the last.
          // SET LOCAL before the call is the only place the cap can be raised.
          const [row] = await sql.begin(async (tx) => {
            await tx`SET LOCAL statement_timeout = '90min'`;
            return tx<StageRow[]>`
              SELECT * FROM chapter_reporting.refresh_full_attribution_chain(${client_key})
            `;
          });
          summary.push(row);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push({ client_key, error: message });
          // Alert IMMEDIATELY, per client, rather than only in the rollup below.
          // EOS's chain currently runs ~25-37 min against this route's 600s
          // maxDuration (the retention floor is fixed at 2026-04-01, so every
          // touched canonical's full history is rewritten nightly and the depth
          // grows by a day every day). Postgres keeps executing after Vercel
          // kills the Lambda, so the data is fine — but any code AFTER the
          // worker pool resolves, including the rollup alert, never runs.
          // Failure detection itself is still covered by stuck-runs (<=1h) and
          // daily-digest staleness (<=24h); this restores the immediate signal.
          await postToGChat({
            text:
              `*Attribution chain failed* — \`${client_key}\`\n${message}`,
          }).catch(() => {});
        }
      }
    }

    const workerCount = Math.min(CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    await sql.end({ timeout: 5 });
  }

  const elapsedSec = Math.round((Date.now() - startedAt.getTime()) / 1000);

  // Rollup. Best-effort: on a long run (EOS) the Lambda is killed before this
  // is reached, which is why the per-client alert above exists.
  if (errors.length > 0) {
    await postToGChat({
      text:
        `*Attribution chain refresh — ${errors.length} client(s) failed*\n` +
        errors.map((e) => `• \`${e.client_key}\`: ${e.error}`).join("\n") +
        `\n\n_Elapsed: ${elapsedSec}s. ${summary.length} clients ran successfully._`,
    });
  }

  return NextResponse.json({
    ok: errors.length === 0,
    elapsed_sec: elapsedSec,
    concurrency: CONCURRENCY,
    runs: summary,
    errors,
  });
}
