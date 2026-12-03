/**
 * GitHub Actions runner address ranges, for refusing anonymous wallet
 * onboarding from them.
 *
 * Why: from 2026-11-26 one farm created hundreds of `agent::` wallets from
 * GitHub-hosted runners to collect starter grants and sweep them to one party,
 * and kept creating wallets after the grant budget ran out. That used up the
 * day's anonymous onboarding share, so real users got 429 (2026-11-30: 2,406
 * refused attempts from 36 runner networks). No real agent onboards from a CI
 * runner; one that has to can present a trusted key.
 *
 * GitHub publishes the ranges as `actions` and `actions_macos` in
 * https://api.github.com/meta. They are Azure ranges GitHub does not reserve for
 * runners, so other Azure customers sit in them too: the block is applied only
 * where a wallet is allocated (onboard/finalize), and its 403 says how to get
 * around it. In the 30 days to 2026-11-30, every starter grant from these
 * ranges went to the farm, and none of those wallets ever paid.
 *
 * The ranges are loaded into a `net.BlockList` and reloaded once a day. When
 * GitHub cannot be read the last list stays; with no list yet (a failed load at
 * boot) the next try comes after 30 s, doubling up to the hourly retry.
 */
import { BlockList, isIP } from "node:net";

export const GITHUB_META_URL = "https://api.github.com/meta";

export interface IpRangeBlock {
  /** True when `ip` falls in a loaded range. */
  has(ip: string): boolean;
  /** Ranges loaded (0 until the first successful load). */
  size(): number;
  /** Stops the reload timer. */
  stop(): void;
}

/** CIDR strings to a BlockList; malformed entries are skipped. */
export function blockListFrom(cidrs: readonly string[]): { list: BlockList; count: number } {
  const list = new BlockList();
  let count = 0;
  for (const c of cidrs) {
    const m = /^([^/\s]+)\/(\d{1,3})$/.exec(c.trim());
    if (!m) continue;
    const addr = m[1] as string;
    const family = isIP(addr);
    const prefix = Number(m[2]);
    if (family === 0 || prefix > (family === 4 ? 32 : 128)) continue;
    list.addSubnet(addr, prefix, family === 4 ? "ipv4" : "ipv6");
    count++;
  }
  return { list, count };
}

/** True when `ip` is in `list`. An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`)
 *  is checked as IPv4, and a zone id (`%eth0`) is dropped. */
export function inBlockList(list: BlockList, ip: string): boolean {
  const bare = ip.replace(/%.*$/, "");
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare);
  const addr = mapped ? (mapped[1] as string) : bare;
  const family = isIP(addr);
  if (family === 0) return false;
  return list.check(addr, family === 4 ? "ipv4" : "ipv6");
}

interface BlockLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/**
 * Loads GitHub's Actions ranges now and every `refreshMs` after a success,
 * every `retryMs` after a failure. `ready` settles after the first attempt,
 * whatever its outcome.
 */
export function createGithubActionsBlock(opts: {
  fetchImpl?: typeof globalThis.fetch;
  url?: string;
  refreshMs?: number;
  retryMs?: number;
  /** First retry while no list is loaded; doubles up to `retryMs`. Default 30 s. */
  firstRetryMs?: number;
  log?: BlockLog;
} = {}): IpRangeBlock & { ready: Promise<void> } {
  const f = opts.fetchImpl ?? globalThis.fetch;
  const url = opts.url ?? GITHUB_META_URL;
  const refreshMs = opts.refreshMs ?? 24 * 3600_000;
  const retryMs = opts.retryMs ?? 3600_000;
  const firstRetryMs = Math.min(opts.firstRetryMs ?? 30_000, retryMs);
  let current = { list: new BlockList(), count: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let emptyRetryMs = firstRetryMs;

  const load = async (): Promise<boolean> => {
    try {
      const res = await f(url, {
        headers: { "user-agent": "canton-x402-facilitator", accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { actions?: unknown; actions_macos?: unknown };
      const strings = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      // `actions` is the bulk of the list; an answer without it is not a list
      // to replace a loaded one with, whatever else it carries.
      const actions = strings(body.actions);
      if (actions.length === 0) throw new Error("no Actions ranges in the answer");
      const next = blockListFrom([...actions, ...strings(body.actions_macos)]);
      if (next.count === 0) throw new Error("no Actions ranges in the answer");
      current = next;
      opts.log?.info({ ranges: next.count }, "GitHub Actions ranges loaded for the onboarding block");
      return true;
    } catch (err) {
      opts.log?.warn(
        { err: err instanceof Error ? err.message : String(err), kept: current.count },
        "GitHub Actions ranges could not be loaded; keeping the last list"
      );
      return false;
    }
  };
  const schedule = (ok: boolean): void => {
    if (stopped) return;
    let delay: number;
    if (ok) delay = refreshMs;
    else if (current.count > 0) delay = retryMs;
    else {
      // Nothing loaded yet: the block is open, so retry soon.
      delay = emptyRetryMs;
      emptyRetryMs = Math.min(emptyRetryMs * 2, retryMs);
    }
    timer = setTimeout(() => {
      void load().then(schedule);
    }, delay);
    timer.unref?.();
  };
  const ready = load().then(schedule);

  return {
    has: (ip) => current.count > 0 && inBlockList(current.list, ip),
    size: () => current.count,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    ready,
  };
}
