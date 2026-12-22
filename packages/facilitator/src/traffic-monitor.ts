/**
 * Global Synchronizer traffic-budget monitor (proactive observability).
 *
 * On the v1 (external-party-amulet-rules) settle method, EVERY /settle burns the
 * facilitator party's GS sequencer traffic. The only prior defence was the
 * REACTIVE circuit breaker, which trips AFTER N failed Sends — i.e. once the
 * budget is already at zero and payments are already failing. This is the
 * highest-value observability gap on a live v1 deploy: there was no
 * before-the-fact signal that the budget was running low.
 *
 * This module polls `ScanClient.getTrafficStatus` on a background interval
 * (~60s, `.unref()` so it never keeps the process alive — same pattern as the
 * attribution retry worker). It WARNs while the purchased traffic left
 * (total_limit - total_consumed) is below CANTON_X402_TRAFFIC_WARN_REMAINING_MB
 * and otherwise logs the numbers at INFO every 10th poll. The consumed/limit
 * ratio is no signal: the validator buys traffic as it is used, so it stays
 * near 100%.
 *
 * getTrafficStatus needs the participant MEMBER id (e.g.
 * `PAR::ftp-validator-1::1220abc`), which the facilitator does not otherwise
 * have. It is supplied via the OPTIONAL `CANTON_FACILITATOR_MEMBER_ID` config:
 *   - set   → the monitor runs.
 *   - unset → the monitor logs ONCE that it is disabled and skips entirely
 *             (inert-safe: nothing breaks when the id is absent).
 */

import type { ScanClient } from "@ftptech/x402-canton-ledger";

/** The slice of ScanClient + logger the monitor needs (keeps it unit-testable). */
export interface TrafficMonitorDeps {
  scan: Pick<ScanClient, "getTrafficStatus">;
  synchronizerId: string;
  /** Participant MEMBER id for getTrafficStatus. */
  memberId: string;
  log: {
    info: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
  /** WARN when total_limit - total_consumed falls below this many bytes. Default 0.5 MB. */
  warnRemainingBytes?: number;
}

const DEFAULT_WARN_REMAINING_BYTES = 500_000;

/**
 * Run ONE traffic-status poll: fetch, then warn when the remaining traffic is
 * below the floor, or else log the numbers at info when `logInfo` (default
 * true). Never throws — a Scan error is logged at warn and swallowed so the
 * interval keeps polling. Returns the parsed numbers (or null on error) for
 * tests/assertions.
 *
 * Exported separately from the interval wiring so a single poll can be unit
 * tested without driving timers.
 */
export async function pollTrafficOnce(
  deps: TrafficMonitorDeps,
  opts?: { logInfo?: boolean }
): Promise<{ consumed: number; limit: number; remaining: number } | null> {
  const floor = deps.warnRemainingBytes ?? DEFAULT_WARN_REMAINING_BYTES;
  try {
    const status = await deps.scan.getTrafficStatus(
      deps.synchronizerId,
      deps.memberId
    );
    const consumed = status.traffic_status.actual.total_consumed;
    const limit = status.traffic_status.actual.total_limit;
    const remaining = limit - consumed;
    const fields = {
      memberId: deps.memberId,
      total_consumed: consumed,
      total_limit: limit,
      remaining,
    };
    if (remaining < floor) {
      deps.log.warn(
        fields,
        `facilitator GS traffic low: ${(remaining / 1_000_000).toFixed(1)} MB left (warns below ${floor / 1_000_000} MB)`
      );
    } else if (opts?.logInfo ?? true) {
      deps.log.info(fields, "facilitator GS traffic budget");
    }
    return { consumed, limit, remaining };
  } catch (err) {
    deps.log.warn(
      { err, memberId: deps.memberId },
      "traffic-status poll failed"
    );
    return null;
  }
}

const DEFAULT_INTERVAL_MS = 60_000;
const INFO_EVERY_POLLS = 10;

/**
 * Start the background traffic-budget poller. Returns the NodeJS.Timeout (so a
 * caller/test can clear it) or `null` when the monitor is disabled.
 *
 * Disabled (returns null, logs once) when:
 *   - `memberId` is unset/empty   → inert-safe: no CANTON_FACILITATOR_MEMBER_ID.
 *   - `intervalMs <= 0`           → explicitly turned off.
 *
 * The interval is `.unref()`-ed so it never holds the event loop open on
 * shutdown. A first poll runs immediately (so a misconfigured member id / Scan
 * outage surfaces at boot, not 60s later).
 */
export function startTrafficMonitor(
  deps: Omit<TrafficMonitorDeps, "memberId"> & {
    memberId: string | undefined;
  },
  opts?: { intervalMs?: number }
): NodeJS.Timeout | null {
  const intervalMs = opts?.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!deps.memberId) {
    deps.log.info(
      {},
      "GS traffic monitor disabled: set CANTON_FACILITATOR_MEMBER_ID " +
        "(the participant MEMBER id) to enable proactive traffic-budget polling"
    );
    return null;
  }
  if (intervalMs <= 0) {
    deps.log.info({}, "GS traffic monitor disabled (interval <= 0)");
    return null;
  }

  const liveDeps: TrafficMonitorDeps = { ...deps, memberId: deps.memberId };
  let polls = 0;
  const poll = () => void pollTrafficOnce(liveDeps, { logInfo: polls++ % INFO_EVERY_POLLS === 0 });
  // Fire-and-forget first poll at boot (errors are swallowed inside pollTrafficOnce).
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref();
  return timer;
}
