import { NextRequest, NextResponse } from "next/server";
import postgres from "postgres";
import { postToGChat } from "@/app/lib/monitoring/gchat";
import { unauthorizedIfNotCron } from "@/app/lib/monitoring/auth";

// Refreshes snapshots that DEPEND on the dashboard MVs being fresh:
//   - PER_CLIENT: journey_resolved_v1 (one row per client)
//   - GLOBAL:     attribution_linear_chapter_v1 + purchase_channel_final_v1
//
// Split out from /api/internal/cron/refresh-dashboard-mvs on June 15 after
// the bundled cron blew the 800s Vercel timeout — MV refresh alone is taking
// 10-13 min on cold buffers (REFRESH MATERIALIZED VIEW CONCURRENTLY scans
// source tables to compute diff even when there are zero new rows), so the
// snapshot loops never reached completion. Splitting gives each section its
// own budget.
//
// maxDuration bumped 300 -> 800 (Vercel Pro max) because the location-axis
// incrementality snapshot runs the slow per-identity region-resolution RPC
// (~75-130s on the largest client) via the direct connection (10-min statement
// timeout); the wall-clock budget, not the DB, is the constraint.
//
// Schedule: 04:25 UTC, 25 minutes after refresh-dashboard-mvs starts. By
// then the MV refresh has had time to complete (typical ~7-10 min) and the
// snapshots read fresh source data.
export const maxDuration = 800;

type SnapshotResult =
  | { snapshot: string; client_key: string; ok: true; refresh_ms: number; rows: number }
  | { snapshot: string; client_key: string; ok: false; error: string };

type GlobalSnapshotResult =
  | { snapshot: string; ok: true; refresh_ms: number; rows: number }
  | { snapshot: string; ok: false; error: string };

const PER_CLIENT_SNAPSHOTS = [
  {
    snapshot: "journey_resolved_v1",
    refreshFn: "chapter_reporting.refresh_journey_resolved_v1",
  },
];

// Sprint 9 Phase 2 — snapshot the 3 dashboard RPCs measured >1s on EOS.
// Each entry pre-aggregates the RPC's default-arg result into a jsonb blob.
// Page wrappers do snapshot-first lookup; non-default-arg calls fall back
// to the live RPC.
// Windows the Customer Journeys range picker offers. Keep in sync with
// JOURNEYS_SNAPSHOT_WINDOWS in dashboard-rpc.ts.
const JOURNEYS_SNAPSHOT_WINDOWS = [7, 14, 30, 90] as const;

const DASHBOARD_RPC_SNAPSHOTS = [
  {
    snapshot: "incrementality_snapshot_v1 (90d subscriber)",
    sqlTemplate: `
      INSERT INTO chapter_reporting.incrementality_snapshot_v1
        (client_key, cohort_axis, window_days, rows, snapshot_ts_hi)
      SELECT $1::text, 'subscriber', 90,
             COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb), now()
      FROM chapter_reporting.incrementality_channel_overview(
        $1::text,
        (now() - interval '90 days')::timestamptz,
        now(),
        'subscriber'
      ) t
      ON CONFLICT (client_key, cohort_axis, window_days) DO UPDATE SET
        rows = EXCLUDED.rows,
        snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
        built_at = now()
    `,
  },
  {
    // location axis is slow live (per-identity region-resolution join, ~75-130s on
    // the largest client) — it exceeded the dashboard PostgREST timeout and rendered
    // the location cohort tab empty. Snapshot it here (same pattern as subscriber) so
    // the tab reads from the snapshot instead of the live RPC.
    snapshot: "incrementality_snapshot_v1 (90d location)",
    sqlTemplate: `
      INSERT INTO chapter_reporting.incrementality_snapshot_v1
        (client_key, cohort_axis, window_days, rows, snapshot_ts_hi)
      SELECT $1::text, 'location', 90,
             COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb), now()
      FROM chapter_reporting.incrementality_channel_overview(
        $1::text,
        (now() - interval '90 days')::timestamptz,
        now(),
        'location'
      ) t
      ON CONFLICT (client_key, cohort_axis, window_days) DO UPDATE SET
        rows = EXCLUDED.rows,
        snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
        built_at = now()
    `,
  },
  {
    // value_band is fast live (~110ms) but snapshot it too so the wrapper can serve
    // all three axes uniformly from the snapshot at the default window.
    snapshot: "incrementality_snapshot_v1 (90d value_band)",
    sqlTemplate: `
      INSERT INTO chapter_reporting.incrementality_snapshot_v1
        (client_key, cohort_axis, window_days, rows, snapshot_ts_hi)
      SELECT $1::text, 'value_band', 90,
             COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb), now()
      FROM chapter_reporting.incrementality_channel_overview(
        $1::text,
        (now() - interval '90 days')::timestamptz,
        now(),
        'value_band'
      ) t
      ON CONFLICT (client_key, cohort_axis, window_days) DO UPDATE SET
        rows = EXCLUDED.rows,
        snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
        built_at = now()
    `,
  },
  {
    snapshot: "contribution_snapshot_v1 (90d)",
    sqlTemplate: `
      INSERT INTO chapter_reporting.contribution_snapshot_v1
        (client_key, window_days, rows, snapshot_ts_hi)
      SELECT $1::text, 90,
             COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb), now()
      FROM chapter_reporting.contribution_overview(
        $1::text,
        (now() - interval '90 days')::timestamptz,
        now()
      ) t
      ON CONFLICT (client_key, window_days) DO UPDATE SET
        rows = EXCLUDED.rows,
        snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
        built_at = now()
    `,
  },
  // Customer Journeys: build EVERY window the dashboard's range picker offers,
  // not just 30d. Previously only 30d was snapshotted, so switching to 7/14/90d
  // fell through to the live RPC, which blew PostgREST's 8s timeout and rendered
  // the page blank. Affordable now that the live RPCs are ~30s instead of 281s
  // (the JOIN human_ids -> EXISTS rewrite; the JOIN's cardinality misestimate
  // was driving a 25M-row merge join).
  ...JOURNEYS_SNAPSHOT_WINDOWS.flatMap((days) => [
    {
      snapshot: `journeys_overview_list_snapshot_v1 (${days}d, default filters)`,
      sqlTemplate: `
        INSERT INTO chapter_reporting.journeys_overview_list_snapshot_v1
          (client_key, window_days, rows, snapshot_ts_hi)
        SELECT $1::text, ${days},
               COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb), now()
        FROM chapter_reporting.journeys_overview_list(
          $1::text,
          (now() - interval '${days} days')::timestamptz,
          now(),
          NULL,
          NULL,
          50
        ) t
        ON CONFLICT (client_key, window_days) DO UPDATE SET
          rows = EXCLUDED.rows,
          snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
          built_at = now()
      `,
    },
    {
      snapshot: `journeys_overview_stats_snapshot_v1 (${days}d, default filters)`,
      sqlTemplate: `
        INSERT INTO chapter_reporting.journeys_overview_stats_snapshot_v1
          (client_key, window_days, stats, snapshot_ts_hi)
        SELECT $1::text, ${days}, to_jsonb(t), now()
        FROM chapter_reporting.journeys_overview_stats(
          $1::text,
          (now() - interval '${days} days')::timestamptz,
          now(),
          NULL,
          NULL
        ) t
        ON CONFLICT (client_key, window_days) DO UPDATE SET
          stats = EXCLUDED.stats,
          snapshot_ts_hi = EXCLUDED.snapshot_ts_hi,
          built_at = now()
      `,
    },
  ]),
];

// Global (non per-client) snapshot loaders.
// refresh_attribution_tables reads each client's boundary event via
// chapter_config.boundary_event() (generalized June 14, 2026).
const GLOBAL_SNAPSHOTS = [
  {
    snapshot: "attribution_tables (linear_chapter + channel_final)",
    label: "refresh_attribution_tables",
    // One run row covers both tables: the function writes them in one transaction.
    target_table: "chapter_reporting.attribution_linear_chapter_v1+purchase_channel_final_v1",
    sql: "SELECT sum(rows_written) AS rows FROM chapter_reporting.refresh_attribution_tables()",
  },
];

export async function GET(req: NextRequest) {
  const unauthorized = unauthorizedIfNotCron(req);
  if (unauthorized) return unauthorized;

  const conn = process.env.DATABASE_DIRECT_URL;
  if (!conn) {
    return NextResponse.json(
      { error: "DATABASE_DIRECT_URL not configured" },
      { status: 500 }
    );
  }

  const sql = postgres(conn, {
    ssl: "require",
    prepare: false,
    max: 1,
    keep_alive: 60,
    connect_timeout: 10,
    idle_timeout: 20,
  });

  const snapshotResults: SnapshotResult[] = [];
  const globalSnapshotResults: GlobalSnapshotResult[] = [];

  try {
    await sql`SET statement_timeout = '10min'`;

    // Global snapshot loaders — run FIRST. They read only the canonical v1/v2
    // snapshots (refreshed by the 03:30 chain), nothing this route builds, and
    // take ~1s. They used to run LAST, so whenever the per-client loops ate
    // the 800s budget (the location-axis incrementality RPC alone hit its
    // 10-min statement_timeout nightly from Nov 2 to Dec 21, 2026) Vercel
    // killed the Lambda first and these never ran, silently.
    // Each run is logged to _snapshot_runs: a killed Lambda leaves a
    // 'running' row that the stuck-runs monitor alerts on within the hour.
    for (const snap of GLOBAL_SNAPSHOTS) {
      const start = Date.now();
      const [{ run_id }] = await sql<{ run_id: string }[]>`
        INSERT INTO chapter_reporting._snapshot_runs (label, target_table, snapshot_ts_hi, started_at, status)
        VALUES (${snap.label}, ${snap.target_table}, clock_timestamp(), clock_timestamp(), 'running')
        RETURNING run_id
      `;
      try {
        const result = await sql.unsafe(snap.sql);
        const rows = Number((result[0] as { rows?: number })?.rows ?? 0);
        await sql`
          UPDATE chapter_reporting._snapshot_runs
          SET status = 'ok', finished_at = clock_timestamp(), row_count = ${rows}
          WHERE run_id = ${run_id}
        `;
        globalSnapshotResults.push({
          snapshot: snap.snapshot,
          ok: true,
          refresh_ms: Date.now() - start,
          rows,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await sql`
          UPDATE chapter_reporting._snapshot_runs
          SET status = 'error', finished_at = clock_timestamp(), error_message = ${message.slice(0, 2000)}
          WHERE run_id = ${run_id}
        `.catch(() => {});
        globalSnapshotResults.push({ snapshot: snap.snapshot, ok: false, error: message });
      }
    }

    // Per-client snapshot refresh
    const clients = await sql<{ client_key: string }[]>`
      SELECT client_key FROM chapter_config.client_secrets WHERE revoked_at IS NULL
    `;
    for (const snap of PER_CLIENT_SNAPSHOTS) {
      for (const c of clients) {
        const start = Date.now();
        try {
          const rows = await sql.unsafe(
            `SELECT rows_written FROM ${snap.refreshFn}($1::text)`,
            [c.client_key]
          );
          snapshotResults.push({
            snapshot: snap.snapshot,
            client_key: c.client_key,
            ok: true,
            refresh_ms: Date.now() - start,
            rows: Number((rows[0] as { rows_written?: number })?.rows_written ?? 0),
          });
        } catch (err) {
          snapshotResults.push({
            snapshot: snap.snapshot,
            client_key: c.client_key,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // chapter_purchase_summary_snapshot (per-client). MUST run before the
    // DASHBOARD_RPC_SNAPSHOTS below: incrementality/contribution overviews call
    // chapter_purchase_summary, which is now snapshot-backed by this table, so
    // it has to be fresh first. This also feeds Channels/Paths/Attribution +
    // channel_affinity/performance/correlation. The slow all-time aggregate
    // (chapter_purchase_summary_live, ~16s on EOS) runs here off-peak on the
    // direct connection (10min statement_timeout) instead of timing out the
    // dashboard's 8s PostgREST limit on page load. Full rebuild for now; the
    // _snapshot_runs timing tells us when to incrementalize.
    for (const c of clients) {
      const start = Date.now();
      try {
        const rows = await sql.unsafe(
          `SELECT chapter_reporting.refresh_chapter_purchase_summary_snapshot($1::text) AS rows_written`,
          [c.client_key],
        );
        snapshotResults.push({
          snapshot: "chapter_purchase_summary_snapshot",
          client_key: c.client_key,
          ok: true,
          refresh_ms: Date.now() - start,
          rows: Number((rows[0] as { rows_written?: number })?.rows_written ?? 0),
        });
      } catch (err) {
        snapshotResults.push({
          snapshot: "chapter_purchase_summary_snapshot",
          client_key: c.client_key,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Sprint 9 Phase 2 — dashboard RPC snapshots (per-client)
    for (const snap of DASHBOARD_RPC_SNAPSHOTS) {
      for (const c of clients) {
        const start = Date.now();
        try {
          await sql.unsafe(snap.sqlTemplate, [c.client_key]);
          snapshotResults.push({
            snapshot: snap.snapshot,
            client_key: c.client_key,
            ok: true,
            refresh_ms: Date.now() - start,
            rows: 0, // upsert; row count not tracked here
          });
        } catch (err) {
          snapshotResults.push({
            snapshot: snap.snapshot,
            client_key: c.client_key,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

  } finally {
    await sql.end({ timeout: 5 });
  }

  const snapFailures = snapshotResults.filter(
    (r): r is Extract<SnapshotResult, { ok: false }> => !r.ok,
  );
  const globalSnapFailures = globalSnapshotResults.filter(
    (r): r is Extract<GlobalSnapshotResult, { ok: false }> => !r.ok,
  );

  if (snapFailures.length > 0 || globalSnapFailures.length > 0) {
    const lines: string[] = [];
    if (snapFailures.length > 0) {
      lines.push(`🚨 *Per-client snapshot refresh failed* (${snapFailures.length} entries)`);
      lines.push("");
      lines.push(
        ...snapFailures.map(
          (f) => `• \`${f.snapshot}\` / \`${f.client_key}\` — ${f.error.slice(0, 200)}`,
        ),
      );
      lines.push("");
    }
    if (globalSnapFailures.length > 0) {
      lines.push(`🚨 *Global snapshot refresh failed* (${globalSnapFailures.length} entries)`);
      lines.push("");
      lines.push(
        ...globalSnapFailures.map(
          (f) => `• \`${f.snapshot}\` — ${f.error.slice(0, 200)}`,
        ),
      );
      lines.push("");
    }
    lines.push(
      "_Dashboard tiles depending on these snapshots will serve stale data until next successful refresh._",
    );
    try {
      await postToGChat({ text: lines.join("\n") });
    } catch (err) {
      console.error("[refresh-derived-snapshots] GChat post failed:", err);
    }
  }

  return NextResponse.json({
    ok: snapFailures.length === 0 && globalSnapFailures.length === 0,
    snapshot_results: snapshotResults,
    global_snapshot_results: globalSnapshotResults,
    failed_count: snapFailures.length + globalSnapFailures.length,
  });
}
