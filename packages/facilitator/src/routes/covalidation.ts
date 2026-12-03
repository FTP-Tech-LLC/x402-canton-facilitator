/**
 * Co-validated onboarding, the parts that are not routes: which bundles a
 * finalize may name (staged at prepare), the co-host breaker, how a failure
 * is classified, and the time slices that keep one finalize inside the
 * wallet's client timeout.
 */
import { createHash } from "node:crypto";
import { cantonErrorId } from "@ftptech/x402-canton-ledger";

/** Canton ids (HTTP 409, gRPC ALREADY_EXISTS) of an allocation that was already done:
 *  - EXTERNAL_PARTY_ALREADY_EXISTS: the party's PartyToParticipant is fully
 *    authorized (every host consented), PartyOps.allocateExternalParty.
 *  - TOPOLOGY_MAPPING_ALREADY_EXISTS: the same mapping with the same keys is
 *    already in the topology state. */
const ALREADY_ALLOCATED_CODES: ReadonlySet<string> = new Set([
  "EXTERNAL_PARTY_ALREADY_EXISTS",
  "TOPOLOGY_MAPPING_ALREADY_EXISTS",
]);

/** The participant says these exact topology transactions are already in place.
 *  Same-set re-submissions while the mapping is still a proposal are ignored by
 *  Canton and answer 200, so only the two ids above need handling. */
export function isAlreadyAllocated(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown };
  if (e?.code !== "HTTP_ERROR" || e.status !== 409) return false;
  const id = cantonErrorId(err);
  return id !== undefined && ALREADY_ALLOCATED_CODES.has(id);
}

/** A step of co-validated finalize that did not finish (or failed in a way a
 *  repeat may fix). The work is idempotent: the answer is 503 + Retry-After. */
export class CovalidationPendingError extends Error {
  constructor(what: string) {
    super(what);
    this.name = "CovalidationPendingError";
  }
}

/**
 * Transient: our time slice ran out, the network failed, the partner answered
 * 5xx, 408 or 429. A repeat can succeed, so it is "pending", not a refusal.
 * Anything else (a definite 4xx) is final.
 */
export function isTransientError(err: unknown): boolean {
  if (err instanceof CovalidationPendingError) return true;
  const e = err as { code?: unknown; status?: unknown };
  if (e?.code === "TIMEOUT" || e?.code === "TRANSPORT_ERROR") return true;
  if (e?.code !== "HTTP_ERROR" || typeof e.status !== "number") return false;
  return e.status >= 500 || e.status === 408 || e.status === 429;
}

/**
 * Does this failure say a HOST is unhealthy (and so feed the breaker)? Timeouts,
 * network errors, 5xx, 408, and 401/403/404 (the proxy or its credentials
 * are broken). Other 4xx (400, 409, 422...) judge the request, not the host:
 * still a final refusal, but no reason to stop offering co-validation.
 */
export function isHostLevelFailure(err: unknown): boolean {
  // A 429 is the partner asking us to slow down: pending, but not a sick host.
  if ((err as { status?: unknown })?.status === 429) return false;
  if (isTransientError(err)) return true;
  const e = err as { code?: unknown; status?: unknown };
  return e?.code === "HTTP_ERROR" && (e.status === 401 || e.status === 403 || e.status === 404);
}

/** The name part of a participant uid: a label safe for logs and answers. */
export function hostLabel(uid: string): string {
  return uid.split("::")[0] ?? uid;
}

/** Time slices of one co-validated finalize, kept under the wallet's 120 s
 *  client timeout. */
export const COVALIDATION_ALLOCATE_TIMEOUT_MS = 20_000;
/** The whole finalize, from its first call. */
export const COVALIDATION_TOTAL_BUDGET_MS = 100_000;
/** One activation look at our participant. */
export const ACTIVATION_GET_TIMEOUT_MS = 10_000;
/** Between activation looks. */
export const ACTIVATION_POLL_MS = 1_500;
/** Retry-After sent with covalidation_pending. */
export const COVALIDATION_RETRY_AFTER_S = 5;

/** Reject after `ms` with a pending error. For calls that cannot be aborted
 *  (our own participant's client); co-host calls abort for real. */
export function withinSlice<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CovalidationPendingError(`${what} did not answer in ${ms} ms`)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** sha256 over the onboarding transactions, order-preserving and
 *  length-prefixed, so no two different lists share a key. */
export function onboardingBundleKey(txs: readonly string[]): string {
  const h = createHash("sha256");
  for (const t of txs) {
    const b = Buffer.from(t, "utf8");
    const n = Buffer.alloc(4);
    n.writeUInt32BE(b.length);
    h.update(n).update(b);
  }
  return h.digest("hex");
}

export const STAGED_BUNDLE_TTL_MS = 15 * 60_000;
export const STAGED_BUNDLE_MAX = 10_000;
/** Finalizes one staged bundle may send with a signature that does not check out. */
export const STAGED_BUNDLE_MAX_ATTEMPTS = 12;

/** What prepare staged with a bundle: enough to check, before anything is
 *  charged or any partner is called, that a finalize carries the key's own
 *  signature of exactly this bundle. */
export interface StagedBundleInit {
  /** The party prepare built; the only party this bundle can become. */
  party: string;
  /** The wallet's public key, SPKI/DER. */
  publicKeyDer: Buffer;
  /** Its fingerprint: the only `signedBy` a finalize may name. */
  fingerprint: string;
  /** The multiHash prepare returned (base64): what the signature must cover. */
  multiHash: string;
}

/** A bundle this relay prepared for co-validation. */
export interface StagedBundle extends StagedBundleInit {
  expires: number;
  attempts: number;
}

/** In-memory, TTL'd, capped. Per process: a relay behind a balancer needs
 *  prepare and finalize on the same instance. */
export class StagedBundles {
  private readonly map = new Map<string, StagedBundle>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = STAGED_BUNDLE_TTL_MS,
    private readonly max = STAGED_BUNDLE_MAX
  ) {}

  stage(key: string, init: StagedBundleInit): void {
    const t = this.now();
    for (const [k, v] of this.map) {
      if (v.expires > t && this.map.size < this.max) break; // oldest first: the rest are newer
      this.map.delete(k);
    }
    this.map.delete(key);
    this.map.set(key, { ...init, expires: t + this.ttlMs, attempts: 0 });
  }

  get(key: string): StagedBundle | undefined {
    const v = this.map.get(key);
    if (!v) return undefined;
    if (v.expires <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return v;
  }

  remove(key: string): void {
    this.map.delete(key);
  }
}

export const BREAKER_FAILURES = 3;
export const BREAKER_OPEN_MS = 10 * 60_000;

/** After 3 co-host failures in a row, co-validation is not offered at prepare
 *  for 10 minutes (the normal single-host topology is). A success closes it. */
export class CoHostBreaker {
  private failures = 0;
  private openUntil = 0;
  constructor(private readonly now: () => number = Date.now) {}

  /** true when it just opened. */
  recordFailure(): boolean {
    this.failures += 1;
    if (this.failures >= BREAKER_FAILURES && this.now() >= this.openUntil) {
      this.openUntil = this.now() + BREAKER_OPEN_MS;
      this.failures = 0;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  isOpen(): boolean {
    return this.now() < this.openUntil;
  }
}

export const PARTY_CHARGE_TTL_MS = 24 * 60 * 60_000;
export const PARTY_CHARGE_MAX = 10_000;
/** Rounds one party may have sent to the partners in a sliding hour. */
export const PARTY_ROUNDS_PER_HOUR = 30;
/** Least time between two rounds of one party. */
export const PARTY_ROUND_SPACING_MS = 5_000;
/** Per-IP finalize retries a minute for a party already paid (one wallet's worth). */
export const FINALIZE_RETRY_PER_IP_PER_MIN = 12;
/** Co-host allocate rounds (one round calls every co-host once) a minute, in all. */
export const COVALIDATION_ROUNDS_PER_MIN = 20;
/** Of those, kept for callers the relay already treats as trusted (the hosted MCP). */
export const COVALIDATION_ROUNDS_RESERVED_FOR_TRUSTED = 5;

/** Why a party's next round has to wait: spacing (503) or the hour's cap (429). */
export interface RoundDenied {
  status: 429 | 503;
  retryAfterS: number;
}

/** What the relay remembers about a PAID party (see PartyCharges). */
export interface PartyCharge {
  /** Gives the daily charge back. */
  refund: (o: { minute: boolean }) => void;
  /** Our participant's allocate was fresh (not "already there") in some finalize. */
  node2Allocated: boolean;
  /** When this party's rounds to the partners were sent (last hour only). */
  rounds: number[];
  expires: number;
}

/** The daily spend is charged once per PARTY, not per bundle: a wallet that
 *  prepares again does not pay again. Only that is skipped: every finalize
 *  still goes through the per-IP limits, and what one paid party can make us
 *  send to the partners is bounded by `claimRound` (rounds actually sent, not
 *  finalizes). Success deletes the record; a refusal for good that used no
 *  round refunds and deletes it. TTL'd and capped. */
export class PartyCharges {
  private readonly map = new Map<string, PartyCharge>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = PARTY_CHARGE_TTL_MS,
    private readonly max = PARTY_CHARGE_MAX
  ) {}

  get(party: string): PartyCharge | undefined {
    const v = this.map.get(party);
    if (!v) return undefined;
    if (v.expires <= this.now()) {
      this.map.delete(party);
      return undefined;
    }
    return v;
  }

  /** The charge for `party`: the one on record, or a new one made by `charge`
   *  (undefined when `charge` refuses). Synchronous end to end, so two finalizes
   *  of one party racing never both charge. */
  chargeOnce(
    party: string,
    charge: () => false | ((o: { minute: boolean }) => void)
  ): { entry: PartyCharge; fresh: boolean } | undefined {
    const have = this.get(party);
    if (have) return { entry: have, fresh: false };
    const refund = charge();
    if (!refund) return undefined;
    const t = this.now();
    for (const [k, v] of this.map) {
      if (v.expires > t && this.map.size < this.max) break;
      this.map.delete(k);
    }
    const entry: PartyCharge = { refund, node2Allocated: false, rounds: [], expires: t + this.ttlMs };
    this.map.set(party, entry);
    return { entry, fresh: true };
  }

  delete(party: string): void {
    this.map.delete(party);
  }
}

/** May this party have another round now? Undefined: yes (the check does not
 *  record it; `recordRound` does, once the global budget agreed too). */
export function checkPartyRound(
  entry: PartyCharge,
  now: number,
  perHour = PARTY_ROUNDS_PER_HOUR,
  spacingMs = PARTY_ROUND_SPACING_MS
): RoundDenied | undefined {
  entry.rounds = entry.rounds.filter((t) => t > now - 3_600_000);
  const last = entry.rounds.at(-1);
  if (entry.rounds.length >= perHour) {
    return { status: 429, retryAfterS: Math.max(1, Math.ceil((entry.rounds[0]! + 3_600_000 - now) / 1000)) };
  }
  if (last !== undefined && now - last < spacingMs) {
    return { status: 503, retryAfterS: Math.max(1, Math.ceil((last + spacingMs - now) / 1000)) };
  }
  return undefined;
}

export function recordPartyRound(entry: PartyCharge, now: number): void {
  entry.rounds.push(now);
}

/** At most `max` rounds in any minute, all callers together: what the partners
 *  are ever asked, whoever pays for it. `reservedForTrusted` of them are for
 *  callers the relay already treats as trusted, so the hosted MCP always has room. */
export class RoundBudget {
  private readonly stamps: number[] = [];
  constructor(
    private readonly max = COVALIDATION_ROUNDS_PER_MIN,
    private readonly reservedForTrusted = COVALIDATION_ROUNDS_RESERVED_FOR_TRUSTED,
    private readonly now: () => number = Date.now
  ) {}

  take(trusted: boolean): boolean {
    const t = this.now();
    while (this.stamps.length > 0 && this.stamps[0]! <= t - 60_000) this.stamps.shift();
    const room = trusted ? this.max : Math.max(0, this.max - this.reservedForTrusted);
    if (this.stamps.length >= room) return false;
    this.stamps.push(t);
    return true;
  }
}

const STANDARD_BASE64_SIGNATURE_BYTES = 64;

/** A standard, padded base64 string for exactly 64 bytes, in its one canonical
 *  spelling. Returns the string to forward (never the caller's own text), or
 *  undefined for anything else (junk suffixes, URL alphabet, missing padding). */
export function canonicalSignatureBase64(text: unknown): string | undefined {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== STANDARD_BASE64_SIGNATURE_BYTES) return undefined;
  const again = bytes.toString("base64");
  return again === text ? again : undefined;
}
