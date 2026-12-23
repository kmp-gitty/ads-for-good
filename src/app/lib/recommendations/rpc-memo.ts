import { createClient } from "@supabase/supabase-js";

// Per-run memo for the read-only reporting RPCs the Recommendations rules share.
//
// Six rules (R2.1–R2.4, R3.2, R6.1) each called contribution_overview with the
// same (client, window) args. On EOS that RPC takes ~30s, so one client's run
// spent ~3 min recomputing an identical result, and on Dec 21 2026 it pushed
// EOS past the cron's 300s maxDuration: the Lambda was killed mid-run, the
// run row was left 'running', and every client after EOS was skipped.
//
// Keyed on the exact RPC name + args, so a rule asking for a different window
// still gets its own call. Failed calls are evicted so a later rule retries.
// TTL is short because the cron is weekly and only needs reuse within one run.

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

type RpcResult = Array<Record<string, unknown>> | null;

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; promise: Promise<RpcResult> }>();

export function memoReportingRpc(
  rpcName: string,
  clientKey: string,
  start: Date,
  end: Date,
): Promise<RpcResult> {
  const key = `${rpcName}|${clientKey}|${start.toISOString()}|${end.toISOString()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;

  const promise = (async (): Promise<RpcResult> => {
    const { data, error } = await supabase
      .schema("chapter_reporting")
      .rpc(rpcName, {
        p_client_key: clientKey,
        p_start_ts: start.toISOString(),
        p_end_ts: end.toISOString(),
      });
    if (error || !data) {
      cache.delete(key);
      return null;
    }
    return data as Array<Record<string, unknown>>;
  })();

  cache.set(key, { at: Date.now(), promise });
  return promise;
}
