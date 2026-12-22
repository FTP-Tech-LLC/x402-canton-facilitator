import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SettleResponse } from "@ftptech/x402-canton-core";
import type { ScanClient } from "@ftptech/x402-canton-ledger";
// Value import:
//   - getEventTrafficSummaryWithFallback: per-event traffic-burn attribution
//     fetch (fire-and-forget after a successful settle).
import { getEventTrafficSummaryWithFallback } from "@ftptech/x402-canton-ledger";
import {
  runValidation,
  clientIp,
  type ValidationServices,
} from "./common.js";
import {
  createSlidingWindowLimiter,
  createCircuitBreaker,
  isTrafficError,
  provesNothingCommitted,
  isSubmissionAlreadyInFlight,
  type SlidingWindowConfig,
  type CircuitBreakerConfig,
} from "../rate-limit.js";
import { PAYMENT_BODY_LIMIT, validateFacilitatorRequestShape } from "./validate-body.js";
import { claimedRepeatKey, inlineRepeatOf, isInlineCarriage } from "./inline-transfer.js";
import { ScanBudgetRefusedError } from "../scan-budget.js";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Rate-limit bucket for ONE payment, whichever carriage brought it.
 *
 * The bucket must be per-payment: too coarse and honest merchants throttle each
 * other, too fine (or attacker-varied) and it bounds nothing. Returns `null`
 * when no payment identity can be derived, so the caller can fall back to the
 * IP bucket rather than pooling those requests under a shared constant.
 *
 * The inline key is derived from `preparedTxHash`, NOT from the transaction
 * text. Decoding here is out of the question — it runs before validation, so a
 * decompression bomb would land in the very code meant to bound abuse — but
 * hashing the base64 text was wrong for a subtler reason: gzip is not
 * canonical. Re-compressing the SAME transaction yields different bytes, so an
 * honest retry landed in a fresh bucket and the per-payment limit bounded
 * nothing it was meant to bound.
 *
 * `preparedTxHash` is client-supplied and unverified at this point, and that is
 * acceptable: an attacker who varies it only splits their OWN buckets while
 * still sitting inside the per-IP one, whereas an honest client retrying the
 * same payment now keys consistently.
 *
 * The hash is CANONICALISED before keying, and that is load-bearing. An earlier
 * version of this comment claimed "the decoder pins the field to canonical hex,
 * so one payment has exactly one spelling of it" — it does not. The decoder
 * accepts any even-length lower-case hex up to 128 chars, and the payer-proof
 * verifier deliberately treats the bare 64-char digest and the 68-char
 * `1220`-prefixed multihash as THE SAME hash. So one payment had two valid
 * spellings, each opening its own bucket with its own quota, and the per-payment
 * cap bounded half of what it claimed. `canonicalTxHashHex` is the verifier's
 * own rule, imported rather than re-implemented, so the two cannot drift apart
 * again.
 */
export function settlePaymentRateKey(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;

  if (typeof p["preparedTransaction"] === "string" && p["preparedTransaction"]) {
    const h = p["preparedTxHash"];
    if (typeof h === "string" && h.length > 0) {
      // Unparseable spellings still get a bucket — keyed on the raw string, so
      // junk cannot collapse into the honest payment's bucket and evict it.
      const canonical = canonicalTxHashHex(h) ?? h;
      return `tx:${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
    }
    // A carriage with no hash at all cannot be keyed per payment; the caller
    // falls back to the IP bucket rather than pooling these under a constant.
    return null;
  }
  return null;
}
import { canonicalTxHashHex } from "../canton/payer-proof.js";
import { SUBMIT_FLOOR_MS, SubmissionOutcomeUnknownError } from "../canton/transfer-factory.js";
import type { TransferFactoryService } from "../canton/transfer-factory.js";
import {
  completionWaitOf,
  isFinalRejection,
  isInputContentionError,
  isInsufficientFundsError,
  isMediatorTimeoutError,
  unresponsiveParties,
} from "../canton/ledger-errors.js";
import type { InlineSettleRecord, InlineSettleStore } from "../db/inline-settle-store.js";
import type { AttributionStore } from "../db/attribution-store.js";
import type { FacilitatorMetrics, SettleResult } from "../metrics.js";

/**
 * Dependencies for /settle. The ONLY settlement method handled is
 * transfer-factory ("V3", 1-tx meta-transaction): the FACILITATOR relays the
 * payer-signed TransferFactory_Transfer (ExecuteSubmission) after confirming the
 * merchant holds a live TransferPreapproval, in ONE tx (sponsored gas).
 *
 * The transfer-factory dep and the attribution deps are OPTIONAL so a deploy (or
 * a unit test) can omit them; the settle branch fails closed if its deps are
 * absent, and attribution is simply skipped when unwired.
 */
export interface SettleRouteServices extends ValidationServices {
  /** transfer-factory ("V3") settle: relay the payer-signed
   *  TransferFactory_Transfer (ExecuteSubmission) after confirming the merchant
   *  holds a live TransferPreapproval. OPTIONAL — a tf payload fails closed when
   *  it is absent. services.ts wires it when tfEnabled. */
  transferFactory?:
    | (Pick<TransferFactoryService, "preapprovalKind" | "execute"> &
        Partial<Pick<TransferFactoryService, "resolveDispatched" | "ledgerEnd" | "ledgerEndFor">>)
    | undefined;
  /**
   * Rollout stage for the unknown-outcome guard (config.settleDispatchMarkMode).
   *
   *   off      no mark is written, and one found reads as never seen.
   *            THE DEFAULT.
   *   observe  the mark is written, and meeting an unresolved one is counted
   *            and logged, then the request proceeds. No resolve call, so no
   *            added ledger read and no added latency: this mode answers "how
   *            often does this actually happen", and nothing else.
   *   enforce  an unresolved mark is resolved, and stays 503 if it cannot be.
   *
   * input_contention and insufficient_balance tell the payer to pay again, so
   * only enforce answers them, after tombstoning the bytes; off and observe
   * answer execute_failed instead.
   */
  settleDispatchMark?: "off" | "observe" | "enforce" | undefined;
  /** How a repeat of a settled payment and an unknown outcome are answered
   *  (config.settleAnswers): "spec" (default) or "legacy". */
  settleAnswers?: "spec" | "legacy" | undefined;
  /** transfer-factory master switch (config.tfEnabled). When false/absent a
   *  transfer-factory /settle is rejected fail-closed with
   *  invalid_exact_canton_transfer_factory_disabled BEFORE any ledger work
   *  (provably inert when off). SEPARATE from the optional deps. */
  tfEnabled?: boolean;
  /** INLINE settle idempotency (db/inline-settle-store.ts). Keyed on the
   *  recomputed transaction hash. OPTIONAL: absent → a retry re-relays, which
   *  the ledger still refuses, so the cost is traffic rather than money. */
  inlineSettles?:
    | (Pick<
        InlineSettleStore,
        "getRecord" | "recordDispatched" | "recordSettled" | "clearDispatched"
      > &
        Partial<Pick<InlineSettleStore, "recordRejected">>)
    | undefined;
  /** /settle operational guards. Absent → disabled (tests). */
  settleRateLimit?: SlidingWindowConfig;
  settleBreaker?: CircuitBreakerConfig;
  /** Registry token ids by admin, for the metrics' instrument label. */
  tokenInstruments?: Record<string, { id: string }> | undefined;
  /** Budget for one /settle from its arrival, ms (config.settleDeadlineMs):
   *  the relay's execute and completion wait end by then, so merchants with a
   *  65 s budget always get an answer. Absent: no budget. */
  settleDeadlineMs?: number | undefined;
  /** Per-payment traffic-burn attribution (M2/M3/M4). OPTIONAL: absent (or its
   *  inner store undefined) → attribution is skipped. Recorded keyed by the
   *  settlement updateId. */
  attribution?: AttributionStore | undefined;
  /** SV ScanClients tried in order for the fire-and-forget traffic fetch. */
  attributionScanClients?: ScanClient[];
  /** Strict-attribution flag (see services.ts). It does NOT gate a settle whose
   *  payment is already committed: attribution is best-effort telemetry
   *  reconciled by the repair worker, so this flag does not fail any settle. */
  attributionRequired?: boolean | undefined;
  /** Prometheus metrics. OPTIONAL: absent → /settle records nothing (unit
   *  tests / a deploy that opted out of /metrics still settle normally). When
   *  present, every outcome increments settle_total{result}, 429/503 refusals
   *  bump ratelimit_rejected_total{scope=settle}/breaker_open_total, and the
   *  handler latency is observed into the settle duration histogram. */
  metrics?: FacilitatorMetrics | undefined;
}

/**
 * Pick the active OpenMiningRound deterministically (audit finding H2).
 *
 * `opensAt` (splice-amulet Round.daml) is the time after which transfers
 * may use a round. Among rounds already open (`opensAt <= now`) the
 * highest `round.number` is the current one. A missing `opensAt` is
 * treated as eligible (the validator scan-proxy / older shapes omit it);
 * if none are eligible we fall back to the highest-number round overall so
 * selection is never worse than the previous positional `[0]`. A
 * malformed `round.number` sorts last but stays usable as a last resort.
 *
 * Exported for direct unit testing.
 */
export function selectActiveOpenRound<
  T extends {
    contract: { payload: { round: { number: string }; opensAt?: string } };
  }
>(rounds: readonly T[], nowMs: number): T | undefined {
  if (rounds.length === 0) return undefined;
  const scored = rounds.map((r) => {
    let num: bigint;
    try {
      num = BigInt(r.contract.payload.round.number);
    } catch {
      num = -1n;
    }
    const opensAtMs = r.contract.payload.opensAt
      ? Date.parse(r.contract.payload.opensAt)
      : NaN;
    return { r, num, opensAtMs };
  });
  // Eligible = opensAt unknown (assume usable) OR already open.
  const eligible = scored.filter(
    (x) => !Number.isFinite(x.opensAtMs) || x.opensAtMs <= nowMs
  );
  const pool = eligible.length > 0 ? eligible : scored;
  pool.sort((a, b) => (a.num < b.num ? 1 : a.num > b.num ? -1 : 0));
  return pool[0]?.r;
}

/** Tombstones this process remembers beyond the store. */
const BURIED_MAX = 10_000;

/** The answers that tell the payer nothing moved and they may pay again: only
 *  given once the bytes are dead (see bury). */
type NothingMoved = "invalid_exact_canton_input_contention" | "invalid_exact_canton_insufficient_balance";


export async function registerSettleRoute(
  app: FastifyInstance,
  svc: SettleRouteServices
): Promise<void> {
  const limiter = createSlidingWindowLimiter(svc.settleRateLimit);
  const breaker = createCircuitBreaker(svc.settleBreaker);
  const metrics = svc.metrics;
  // The instrument label of the request being handled, for every outcome
  // recorded on its way, the helpers below included.
  const instrumentOf = new AsyncLocalStorage<string>();
  const countSettle = (result: SettleResult): void =>
    metrics?.recordSettle(result, instrumentOf.getStore());
  // Tombstones written by this process, kept until their bytes have surely
  // expired: they still hold when a later store read fails or reads as empty.
  const buried = new Map<string, { errorReason: NothingMoved; until: number }>();
  const buriedTtlMs = ((svc.inline?.maxExecuteBeforeSeconds ?? 600) + 60) * 1000;
  /** Rollout stage for the unknown-outcome guard; see SettleRouteServices. */
  const markMode = svc.settleDispatchMark ?? "off";
  /** How repeats and unknown outcomes are answered; see answerSettledRecord. */
  const answers = svc.settleAnswers ?? "spec";
  app.post(
    "/settle",
    { bodyLimit: PAYMENT_BODY_LIMIT },
    async (req, reply): Promise<SettleResponse | { error: string }> => {
      // Observe the settle handler latency on EVERY return path (the histogram
      // covers the transfer-factory relay execute). endTimer is
      // a no-op stub when metrics are unwired. An IIFE keeps the whole handler
      // body in this closure scope (limiter/breaker/metrics/failed) while the
      // try/finally guarantees the timer is observed regardless of return path.
      const endTimer = metrics?.settleDuration.startTimer() ?? (() => {});
      const instrument = settleInstrumentLabel(
        req.body,
        svc.inline?.tokenRegistries,
        svc.tokenInstruments
      );
      try {
        return await instrumentOf.run(instrument, async (): Promise<SettleResponse | { error: string }> => {
      const nowMs = Date.now();
      const settleBy = svc.settleDeadlineMs ? nowMs + svc.settleDeadlineMs : undefined;
      // Operational guards (settle pays GS traffic). Breaker first: when the
      // settle circuit is OPEN, refuse before doing any work.
      if (breaker.isOpen(nowMs)) {
        // breaker-OPEN means the facilitator's traffic is likely exhausted and
        // every settle is being refused (503) — this is page-worthy, so it logs
        // at ERROR (not WARN) for grepability/alerting, and bumps both the
        // dedicated breaker counter and settle_total{result=breaker_open}.
        req.log.error(
          "settle circuit breaker OPEN — refusing settle (facilitator traffic likely exhausted)"
        );
        metrics?.breakerOpenTotal.inc();
        countSettle("breaker_open");
        return reply
          .code(503)
          .send({ error: "facilitator_traffic_unavailable" });
      }
      const shape = validateFacilitatorRequestShape(req.body);
      if (!shape.ok) {
        // Malformed body — a 400 shape reject, recorded under validation_failed.
        req.log.info({ reason: shape.error }, "settle rejected: malformed body");
        countSettle("validation_failed");
        return reply.code(400).send({ error: shape.error });
      }
      const body = shape.body;

      // Rate-limit per payment AND per client IP, plus globally (after shape, so
      // malformed bodies do not consume quota). The wire `payer` claim is gone,
      // so this bucket keys on the payment identity derived from the inline
      // payload (the canonicalised preparedTxHash): it bounds a caller HAMMERING
      // a single payment. Per-payer VOLUME is charged by its own bucket further
      // down, where the decoded and signature-checked payer is a fact rather than
      // a claim (search "PER-PAYER VOLUME").
      //
      // CRITICAL: the /settle caller is the MERCHANT (the merchant calls
      // /settle, not the payer), so one IP aggregates every agent paying through
      // that merchant. The IP key therefore gets its OWN, higher cap
      // (settleRateMaxPerIp) rather than the low per-key cap — otherwise N
      // agents behind one merchant share a single bucket, the 11th settle/min
      // 429s, and the merchant surfaces that to the agent as a 502 (the observed
      // "3+ agents → 502"). The global cap is enforced once regardless of key
      // count (allowKeys does not double-spend it). The IP key is unchanged.
      const refKey = settlePaymentRateKey(body.paymentPayload?.payload);
      const ipKey = `ip:${clientIp(req)}`;
      const ipCap = svc.settleRateLimit?.maxPerIp ?? 0;
      // A payload we cannot key falls back to the IP bucket ALONE rather than
      // to a shared constant, so an unkeyable request cannot pool with others
      // into one bucket and 429 unrelated merchants — a denial of service handed
      // to the caller for free.
      // ADMISSION ONLY — the global budget is deliberately NOT charged here.
      // Anything that arrives pays the per-payment and per-IP caps, which is
      // what they are for. The global cap is the budget for submissions that
      // burn Global Synchronizer traffic, and it is charged just before the
      // submit that spends it (search chargeGlobal below). Spending it on
      // arrival meant well-formed nonsense — bodies that pass shape validation
      // and are then refused by the real checks — drained the same budget as
      // real payments, so two IPs could deny settlement to every merchant.
      if (
        !limiter.allowKeys(
          refKey ? [refKey, { key: ipKey, max: ipCap }] : [{ key: ipKey, max: ipCap }],
          nowMs,
          false
        )
      ) {
        req.log.warn(
          { ref: refKey ?? "unkeyed", ip: ipKey },
          "settle rate-limited"
        );
        metrics?.recordRateLimited("settle");
        countSettle("rate_limited");
        return reply.code(429).send({ error: "rate_limited" });
      }

      // 0. A REPEAT IS ANSWERED FROM ITS RECORD, BEFORE ANYTHING THAT READS THE
      //    CLOCK OR LIVE STATE.
      //
      // The record used to be read only after the full validation, whose rules
      // read the clock (expired at executeBefore - 5 s) and live Scan and
      // topology state. A repeat of a payment we had settled therefore came
      // back `invalid_exact_canton_expired` once its deadline passed (120 s by
      // default), or `preapproval_missing` when Scan stumbled, and a merchant
      // told the payer to pay again for a payment that had gone through.
      // Looked up here by the client's claimed hash, which costs one read and
      // no hashing when there is no record (every first settle); answered only
      // when the bytes hash to that key and are a transfer of exactly what this
      // route asks for (inlineRepeatOf).
      //
      // Under "spec" only, where the answer is a refusal carrying the updateId.
      // Under "legacy" it is a success, and giving it past the deadline would
      // let a merchant that keeps no record of its own serve the payment for as
      // long as the record lives (24 h); legacy reads the record after
      // validation, as before. A dispatched record is answered here only where
      // the mark is trusted (enforce); observe counts it once, further down.
      if (
        answers === "spec" &&
        svc.inlineSettles &&
        svc.tfEnabled !== false &&
        body.paymentRequirements.network === svc.network &&
        isInlineCarriage(body.paymentPayload?.payload)
      ) {
        const claimed = claimedRepeatKey(body);
        const known = claimed ? await readRecord(claimed) : null;
        if (known === "unreadable") return storeUnavailable(req, reply);
        if (claimed && known && (known.state !== "dispatched" || markMode === "enforce")) {
          const repeat = await inlineRepeatOf(body, {
            facilitatorParty: svc.facilitatorParty,
            ...(svc.inline?.acceptedFeePayers?.length ? { acceptedFeePayers: svc.inline.acceptedFeePayers } : {}),
            ...(svc.inline?.registryTrustedParties ? { registryTrustedParties: svc.inline.registryTrustedParties } : {}),
            ...(svc.inline?.tokenRegistries ? { tokenRegistries: svc.inline.tokenRegistries } : {}),
          });
          if (repeat && repeat.key === claimed) {
            const answer = await answerRecord(req, reply, claimed, {
              payer: repeat.payer,
              merchant: body.paymentRequirements.payTo,
              instrumentAdmin: body.paymentRequirements.extra?.instrumentId?.admin ?? "",
            });
            if (answer) return answer;
          }
        }
      }

      // 1. Re-verify (defense in depth).
      let v: Awaited<ReturnType<typeof runValidation>>;
      try {
        v = await runValidation(body, svc, Date.now());
      } catch (err) {
        // The shared Scan budget shed the Rule 7 lookup (an unserved merchant
        // while Scan is busy). Nothing was decided and nothing submitted. 503,
        // not success:false, because a refusal becomes a 402 and the shipped
        // client then pays again. Express and next answer a non-2xx /settle
        // that is not the pending answer with 502 "do NOT pay again; retry the
        // same payment", and the shipped client re-sends that same payment on a
        // 5xx, twice by default, never a new one; a 5xx still there after that
        // is PAYMENT_UNCONFIRMED. Rare by construction: /verify read the same
        // record moments before, so it is usually cached.
        if (err instanceof ScanBudgetRefusedError) {
          req.log.warn({ reason: err.reason }, "settle: Rule 7 lookup shed by the Scan budget");
          metrics?.recordRateLimited("scan");
          countSettle("scan_busy");
          return reply
            .code(503)
            .header("Retry-After", String(err.retryAfterSeconds))
            .send({ error: "scan_busy" });
        }
        throw err;
      }
      if (!v.ok) {
        // A validation reject was previously SILENT — a whole class of rejects
        // (counter_not_ready, merchant_not_registered, transfer_command_not_found,
        // amount/nonce/expiry, already_settled) returned to the client with zero
        // server signal. Log one line with the discriminated reason + payer +
        // method so merchant-misconfig and dead-zone rejects are visible; the
        // metric collapses them to validation_failed (the precise reason is in
        // the log).
        req.log.warn(
          {
            reason: v.reason,
            payer: v.payer,
            method: body.paymentPayload?.payload?.assetTransferMethod,
          },
          "settle validation failed"
        );
        // No payer in the answer: a refusal names one only once it is proven,
        // and these can come before the signature check.
        return failed(v.reason);
      }

      // 1b. transfer-factory ("V3", 1-tx meta-transaction) path: the facilitator
      //     RELAYS the payer-signed TransferFactory_Transfer (ExecuteSubmission)
      //     and pays the GS traffic; with the merchant's TransferPreapproval it
      //     completes in ONE tx, funds direct to the merchant. Shape: master gate
      //     → idempotency → preapproval gate → execute → funds-moved gate →
      //     attribution. Signs nothing: the prepared tx + payer signature arrive
      //     inline in the payment payload.
      if (v.method === "transfer-factory-inline") {
        // INLINE relay. Everything the scheme requires was already proven in
        // validation — amount, receiver, instrument, proven payer, preapproval,
        // memo, inputs, and the payer's signature over these exact bytes. What
        // is left is to submit them.
        if (!svc.tfEnabled) {
          return failed("invalid_exact_canton_transfer_factory_disabled");
        }
        const tfSvc = svc.transferFactory;
        if (!tfSvc) {
          req.log.warn(
            { payer: v.payer },
            "/settle: inline payload but the TransferFactoryService is not wired"
          );
          return failed("unexpected_canton_ledger_error");
        }

        // IDEMPOTENCY. The ledger already makes a replay harmless — the signed
        // transfer names specific input holdings, so a second submission finds
        // them archived and is rejected. But we only learn that BY SUBMITTING,
        // and every submission burns Global-Synchronizer traffic. So a retry of
        // a settle we already completed returns the recorded answer instead of
        // paying to be told "already spent".
        //
        // Keyed on the RECOMPUTED hash the verifier proved against the bytes,
        // never on the client's claimed hash: the claim is accepted in two
        // spellings, so a caller could re-spell it into a fresh bucket and make
        // us relay the same transaction twice.
        const idemKey = v.preparedTxHashHex;
        if (idemKey && svc.inlineSettles) {
          const answer = await answerRecord(req, reply, idemKey, {
            payer: v.payer,
            merchant: v.merchant,
            instrumentAdmin: v.instrumentAdmin,
          });
          if (answer) return answer;
        }

        // `signedBy` is the payer's own NAMESPACE fingerprint, and deliberately
        // not the identifier the key lookup reports.
        //
        // Canton names a key by its Fingerprint: hex, computed over the
        // serialized SigningPublicKey proto. A JWKS `kid` is something else
        // entirely — an RFC 7638 JWK thumbprint, base64url over sorted JWK
        // JSON — built for JWT key selection, with no mapping back to a
        // Fingerprint. Feeding a thumbprint here yields a syntactically valid
        // identifier that names no key the participant knows, so the relayed
        // signature is rejected at execute and reads like a signature failure.
        //
        // An external party lives in the namespace of its signing key, so for
        // the single-key case this IS that key's fingerprint. For a party that
        // published a second key and signed with it, we cannot name the right
        // key from any source available today; the submission then fails at the
        // participant, which is the correct fail-closed outcome rather than a
        // confident wrong answer.
        const signedBy = v.payer.split("::")[1] ?? "";
        // A party that published more than one protocol signing key may have
        // signed with one we cannot name, and the participant will then reject
        // a perfectly good signature. That rejection is indistinguishable from
        // a forged one in the logs, so say it here, once, while we still know.
        if ((v.publishedProtocolKeys ?? 1) > 1) {
          req.log.warn(
            { payer: v.payer, keys: v.publishedProtocolKeys },
            "/settle: payer publishes multiple protocol signing keys; signedBy can only name the namespace key — a rejection here is a key-selection mismatch, not a bad signature"
          );
        }

        // Refused before any budget is charged or mark written; execute keeps
        // the last check.
        if (settleBy !== undefined && settleBy - Date.now() < SUBMIT_FLOOR_MS) {
          return tooLate(req, reply, { payer: v.payer, merchant: v.merchant });
        }

        // PER-PAYER VOLUME, charged here because here is the first place the
        // payer is a fact rather than a claim.
        //
        // An inline payment is not bounded by any prepare-time cap: the payer
        // prepares the transaction and hands us the finished bytes, so nothing
        // was counted upstream. The residual gates are per-PAYMENT (which a
        // payer varies for free — every new payment is a new bucket) and per-IP
        // (which is the MERCHANT's IP, deliberately capped high enough to front
        // many agents). One payer could therefore drive our traffic spend without
        // limit through an honest busy merchant.
        //
        // Placed after the idempotency check on purpose: a retry answered from
        // the record burns no traffic, so it must not burn the payer's budget
        // either. And placed here rather than at admission because only the
        // decoded, signature-checked `act_as` is unforgeable — the wire has no
        // payer field to key on, which is exactly why this cap could not live
        // up there.
        const payerCap = svc.settleRateLimit?.maxPerPayer ?? 0;
        if (
          payerCap > 0 &&
          !limiter.allowKeys(
            [{ key: `payer:${v.payer}`, max: payerCap }],
            Date.now(),
            false
          )
        ) {
          req.log.warn(
            { payer: v.payer, merchant: v.merchant },
            "settle refused: inline per-payer volume cap"
          );
          metrics?.recordRateLimited("settle");
          countSettle("rate_limited");
          return reply.code(429).send({ error: "rate_limited" });
        }

        // CHARGE THE GLOBAL BUDGET, here and not at admission: this is the
        // line past which we spend Global Synchronizer traffic, so this is
        // where the budget for spending it belongs.
        if (!limiter.allowKeys([], Date.now())) {
          req.log.warn({ payer: v.payer }, "settle refused: global traffic budget exhausted");
          metrics?.recordRateLimited("settle");
          countSettle("rate_limited");
          return reply.code(429).send({ error: "rate_limited" });
        }
        // WRITE THE INTENT BEFORE THE SUBMISSION LEAVES.
        //
        // Everything past this line can commit on the ledger whether or not we
        // observe it: /execute is asynchronous, and the completion poll gives
        // up at its deadline (CANTON_X402_COMPLETION_WAIT_MS). The row
        // written here is what lets the NEXT request know that a submission for
        // these bytes is already out there, instead of concluding "never seen"
        // and relaying again.
        //
        // Fail-open by design (see the store): if the write fails we proceed
        // unguarded rather than refuse an honest payment over a database blip.
        // One id per relay attempt: a poll must never take an earlier relay's
        // completion of the same bytes for its own.
        const inlineSubmissionId = `x402-inline-${refKey ?? "unkeyed"}-${randomUUID()}`;
        // Captured BEFORE the mark is written, so the row can never point at a
        // window that starts after the submission it describes.
        //
        // Skipped entirely when the guard is off. The offset exists only to
        // resolve a mark, and off writes no mark — so reading it would add a
        // ledger round-trip to the money path that the build in production
        // does not make. `off` has to mean identical latency too, not just an
        // identical response body.
        let inlineBegin: number | undefined;
        // Id of the participant the offset was read on; the execute and any
        // later resolve must use the same one (offsets are local to it).
        let inlineParticipant: string | undefined;
        if (markMode !== "off") {
          try {
            if (typeof tfSvc.ledgerEndFor === "function") {
              const le = await tfSvc.ledgerEndFor(v.payer);
              inlineBegin = le.offset;
              inlineParticipant = le.participant;
            } else {
              inlineBegin =
                typeof tfSvc.ledgerEnd === "function" ? await tfSvc.ledgerEnd() : undefined;
            }
          } catch {
            // Not fatal: without it the mark still blocks a second relay, it
            // just cannot be resolved automatically. Refusing the payment
            // because a read failed would be the worse trade.
            inlineBegin = undefined;
          }
        }
        // Answer a duplicate of a settle that is relaying these same bytes right
        // now: wait for it to record its result and answer with that, exactly
        // as a sequential retry would be answered; 503 if it has not finished.
        const answerFromSibling = async (
          store: NonNullable<SettleRouteServices["inlineSettles"]>,
          key: string,
          how: string
        ): Promise<SettleResponse | { error: string }> => {
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => setTimeout(r, 500));
            const sib = await store.getRecord(key).catch(() => null);
            const settled = sib?.state === "settled" ? sib.updateId : null;
            if (settled) {
              req.log.info(
                { payer: v.payer, merchant: v.merchant, updateId: settled },
                `/settle: concurrent duplicate answered from the sibling's record (${how})`
              );
              // The sibling relayed it and answers success; this duplicate is a
              // repeat of a settled payment.
              return answerSettledRecord(settled, v.payer);
            }
          }
          // The sibling has not finished within the window. Report something
          // the caller should RETRY rather than something that reads as
          // "this payment is void" — the submission is still in flight and
          // paying again would be the wrong response.
          req.log.warn(
            { payer: v.payer, merchant: v.merchant },
            "/settle: concurrent duplicate still in flight after waiting; outcome UNKNOWN"
          );
          return inconclusive(reply, { hash: idemKey ?? "", payer: v.payer });
        };
        // Whether a mark guards a retry of this submission. Without one (off,
        // or a write that failed) an unknown outcome keeps its answer from
        // before the guard: telling the caller to retry would relay again.
        let markGuards = false;
        if (idemKey && svc.inlineSettles && markMode !== "off") {
          const first = await svc.inlineSettles.recordDispatched(idemKey, {
            submissionId: inlineSubmissionId,
            ...(inlineBegin !== undefined ? { beginExclusive: inlineBegin } : {}),
            ...(inlineParticipant !== undefined ? { participant: inlineParticipant } : {}),
          });
          if (first === "unrecorded" && markMode === "enforce") return storeUnavailable(req, reply);
          markGuards = first !== "unrecorded";
          if (!first) {
            // A concurrent settle recorded these bytes between our read and
            // our write, and is relaying them now. A second relay is harmless
            // only on the same participant, which refuses it as already in
            // flight. With two participants it can land on the other one, meet
            // inputs the first has consumed, and come back as contention —
            // "nothing moved, retry" — while the first commits.
            if (markMode === "enforce") {
              return answerFromSibling(svc.inlineSettles, idemKey, "no second submit");
            }
            countSettle("outcome_unknown_observed");
            req.log.warn(
              { payer: v.payer, merchant: v.merchant, idemKey },
              "/settle: [observe] a concurrent settle already dispatched this transaction — " +
                "enforce would wait for it instead of relaying; proceeding as today"
            );
          }
        }
        let ex;
        try {
          ex = await tfSvc.execute({
            payer: v.payer,
            preparedTransaction: v.preparedTransaction,
            hashingSchemeVersion: v.hashingSchemeVersion,
            partySignatures: {
              signatures: [
                {
                  party: v.payer,
                  signatures: [
                    {
                      format: "SIGNATURE_FORMAT_CONCAT",
                      signature: v.signatureB64,
                      signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
                      signedBy,
                    },
                  ],
                },
              ],
            },
            submissionId: inlineSubmissionId,
            ...(inlineBegin !== undefined ? { beginExclusive: inlineBegin } : {}),
            ...(inlineParticipant !== undefined ? { participant: inlineParticipant } : {}),
            instrumentAdmin: v.instrumentAdmin,
            ...(settleBy !== undefined ? { deadline: settleBy } : {}),
          });
        } catch (e) {
          // Not sent: too little of the settle deadline was left. Nothing is on
          // its way, so this relay's mark goes and the same payment can return.
          if ((e as { code?: unknown } | null)?.code === "NOT_SENT") {
            if (idemKey && svc.inlineSettles) {
              await svc.inlineSettles.clearDispatched(idemKey, inlineSubmissionId);
            }
            return tooLate(req, reply, { payer: v.payer, merchant: v.merchant });
          }
          const timedOut = isMediatorTimeoutError(e) && isFinalRejection(e);
          // An unread completion says nothing about traffic, whatever its
          // diagnostics say: never transient, never fed to the breaker.
          const unknown = e instanceof SubmissionOutcomeUnknownError;
          // The participant is already executing this exact submission, because
          // an identical /settle is in flight beside us. That is Canton's own
          // dedup working — the reason a duplicate settle cannot double-spend —
          // and reporting it as a failure would be the one answer guaranteed to
          // cause harm: a caller told "your payment failed" while it succeeds
          // may pay again. So wait for the sibling to record its result and
          // answer with it, exactly as a sequential retry would be answered.
          if (isSubmissionAlreadyInFlight(e) && idemKey && svc.inlineSettles) {
            return answerFromSibling(
              svc.inlineSettles,
              idemKey,
              "participant deduped; no second submit"
            );
          }
          // ONLY "the participant never answered" is unknown. An HTTP_ERROR
          // means it DID answer and the body says what it decided — a traffic
          // ABORTED there is a definite rejection and must keep its existing
          // classification. The dangerous case is the client-side abort: a 45s
          // timeout on a submit the participant may already have sequenced.
          // (The message-level /ABORTED/i in isTrafficError collides with the
          // abort text, which is why the code, not the message, decides here.)
          // GATE THE INTERCEPTION, NOT ITS ANSWER.
          //
          // An earlier cut gated only what `inconclusive()` RETURNED, which
          // looked equivalent and was not. The pre-guard answer is not one
          // string. THIS arm answered
          //   failed(transient ? unexpected_canton_ledger_error
          //                    : invalid_exact_canton_execute_failed)
          // while the legacy arm answered the second unconditionally, so a
          // single return cannot reproduce both — and the one it did return is
          // the more dangerous of the pair. `invalid_exact_canton_execute_failed`
          // is the only reason in the shipped client's STOP_ON_FIRST, which
          // never re-pays; `unexpected_canton_ledger_error` sits in
          // STOP_IF_REPEATED, which permits exactly one re-pay. Substituting the
          // second where production returns the first opens a double payment in
          // a case where production is safe today — under the OFF stage, the one
          // that promised to change nothing.
          //
          // So off and observe do not answer from here at all: they fall through
          // to the classification below, the pre-guard code but for two changes
          // that only take a re-pay away: an unknown outcome is never transient,
          // and a re-payable answer needs a tombstone.
          if (markMode !== "off" && markGuards && answerNeverArrived(e)) {
            if (markMode === "observe") {
              // Counted and named, then straight on. The breaker is NOT fed
              // here — the fall-through feeds it, and feeding it twice would
              // make one failure look like two to the traffic guard.
              countSettle("outcome_unknown_observed");
              req.log.warn(
                { payer: v.payer, merchant: v.merchant, err: e, completionWait: completionWaitOf(e) },
                "/settle: [observe] inline submit threw without proving nothing committed — " +
                  "enforce would answer 503 here; proceeding as today"
              );
            } else {
              if (!unknown && isTrafficError(e)) breaker.recordTrafficFailure(Date.now());
              req.log.error(
                { payer: v.payer, merchant: v.merchant, err: e, completionWait: completionWaitOf(e) },
                "/settle: inline submit threw without proving nothing committed; outcome UNKNOWN"
              );
              return inconclusive(reply, { hash: idemKey ?? "", payer: v.payer });
            }
          }
          const transient = !timedOut && !unknown && isTrafficError(e);
          // Feed the breaker. Without this the traffic-exhaustion protection
          // built for the legacy path could never open on the ONLY new money
          // path — it would watch an endpoint nobody uses.
          if (transient) breaker.recordTrafficFailure(Date.now());
          if (timedOut) {
            const reason = (await bury(idemKey, inlineSubmissionId, markGuards, "invalid_exact_canton_input_contention"))
              ? "invalid_exact_canton_input_contention"
              : "invalid_exact_canton_execute_failed";
            warnMediatorTimeout(
              req,
              { payer: v.payer, merchant: v.merchant, submissionId: inlineSubmissionId },
              (e as { completionStatus?: unknown } | null)?.completionStatus,
              "seen in the completion",
              reason
            );
            return failed(reason, undefined, "mediator_timeout");
          }
          req.log.error(
            { payer: v.payer, merchant: v.merchant, err: e, completionWait: completionWaitOf(e) },
            "/settle: inline relay failed"
          );
          // No recordSettle here: `failed()` is the single recorder, and it
          // derives the same label from the reason. Counting in both places
          // made one request increment x402_facilitator_settle_total twice,
          // so every inline failure read as two — the legacy arm below never
          // does this, and a metric that disagrees with the legacy arm is
          // worse than no metric.
          // Rejections we can prove moved nothing: the client may safely re-pay
          // over fresh holdings. Literally the same rule the legacy arm applies
          // — see definiteExecuteFailureCode, which exists because this arm once
          // carried only half of it.
          const definite = transient ? null : definiteExecuteFailureCode(e);
          if (definite) {
            // Only true while these bytes stay dead: a re-send could commit
            // once the locks go or the funds arrive.
            if (!(await bury(idemKey, inlineSubmissionId, markGuards, definite))) {
              return failed("invalid_exact_canton_execute_failed");
            }
            if (definite === "invalid_exact_canton_input_contention") {
              req.log.info(
                { payer: v.payer, merchant: v.merchant },
                "/settle: input holdings were consumed by another submission — nothing moved, retryable"
              );
            }
            return failed(definite);
          }
          if (isFinalRejection(e) && idemKey && svc.inlineSettles) {
            // KNOWN outcome, and negative: the participant refused this and
            // proved nothing committed. Drop the dispatch mark so an honest
            // re-pay is not met with a permanent 503 — the mark must mean
            // "we cannot tell", never "we once tried". Only this relay's mark.
            await svc.inlineSettles.clearDispatched(idemKey, inlineSubmissionId);
          }
          return failed(
            transient
              ? "unexpected_canton_ledger_error"
              : "invalid_exact_canton_execute_failed"
          );
        }

        if (!ex.transferred) {
          // A committed submit that moved no funds is a BURN: we paid traffic
          // for nothing, which is exactly what the breaker counts.
          breaker.recordBurn(Date.now());
          // KNOWN outcome: it committed and moved nothing, and re-running it
          // never will. Drop the dispatch mark so this hash is not answered 503
          // forever — the mark is for "we cannot tell", not for "it failed".
          if (idemKey && svc.inlineSettles) {
            await svc.inlineSettles.clearDispatched(idemKey, inlineSubmissionId);
          }
          // The submit committed but the funds did not provably move. Reported
          // as a failed settle rather than a success with an updateId: a
          // merchant must never release a resource on this.
          req.log.error(
            { payer: v.payer, merchant: v.merchant, updateId: ex.updateId },
            "/settle: inline relay committed but funds did not provably move"
          );
          // Same burn outcome the legacy arm records, under the same label, so
          // the two carriages are comparable on one dashboard. `failed()` still
          // owns the settle_total counter.
          metrics?.recordSendOutcome("committed_zero_funds_burn");
          return failed("invalid_exact_canton_execute_failed");
        }

        // MEASURE THE HEURISTIC THE GATE USED TO RELY ON.
        //
        // For a registry token the funds-moved verdict now comes from the token
        // standard's own result tag; the old signal inferred it from the ABSENCE
        // of a created event matched by TEMPLATE NAME. Nobody could say how
        // often that guess was wrong, because nothing compared it with an
        // answer. These two lines are that comparison, on live traffic.
        //
        // A stream of `disagreed` means the name-based signal was
        // mis-classifying real settlements and the tag is now catching them. A
        // stream of `unreadable` means the opposite problem: the positive proof
        // is not reaching us at all and the verdict is still the old guess.
        // Silence means the heuristic happened to be right. All three are
        // worth knowing, and none of them was observable before.
        if (ex.registrySignalDisagreement) {
          req.log.warn(
            {
              payer: v.payer,
              merchant: v.merchant,
              updateId: ex.updateId,
              tagSaid: ex.registrySignalDisagreement.tagSaid,
              nameSaid: ex.registrySignalDisagreement.nameSaid,
            },
            "/settle: registry funds-moved signals DISAGREED — the standard's result tag decided; the old template-name signal would have said otherwise"
          );
        }
        if (ex.registryTagUnreadable) {
          req.log.warn(
            { payer: v.payer, merchant: v.merchant, updateId: ex.updateId },
            "/settle: registry transfer result tag was unreadable — fell back to the template-name signal, so this verdict carries no positive proof"
          );
        }
        req.log.info(
          {
            payer: v.payer,
            merchant: v.merchant,
            updateId: ex.updateId,
            confirmInconclusive: ex.confirmInconclusive,
          },
          "/settle: inline transfer relayed"
        );
        // Success is recorded only AFTER the funds-moved gate, so a commit that
        // moved nothing can never look like a healthy settle to the breaker.
        breaker.recordSuccess(Date.now());
        // ...and only a payment that moved funds makes its merchant one we
        // serve: its Rule 7 lookups become the payment path in the shared Scan
        // budget. A valid /verify cannot, since anyone can produce one.
        svc.noteServedMerchant?.(v.merchant);

        // Record for idempotency. Best-effort by construction: the funds have
        // already moved, so a store failure must never turn a completed payment
        // into an error response. False means a concurrent repeat resolved this
        // same commit and recorded it first, and it was answered success.
        let firstAnswer = true;
        if (idemKey && svc.inlineSettles) {
          firstAnswer = await svc.inlineSettles
            .recordSettled(idemKey, ex.updateId)
            .catch(() => true);
        }

        // Attribution — same shape and same fail-open semantics as the legacy
        // arm. Without this the inline path burns traffic that no report can
        // account for, and the repair worker has nothing to reconcile.
        if (svc.attribution) {
          const attrStore = svc.attribution;
          const updateId = ex.updateId;
          try {
            await attrStore.record({
              updateId,
              payerParty: v.payer,
              merchantParty: v.merchant,
              amountAtomic: body.paymentRequirements.amount,
              network: svc.network,
            });
          } catch (err) {
            req.log.warn(
              { err, updateId },
              "attribution_record_failed (inline; fail-open, execute already committed)"
            );
          }
          const scanClients = svc.attributionScanClients ?? [];
          void (async () => {
            const summary = await getEventTrafficSummaryWithFallback(
              scanClients,
              updateId
            );
            if (summary !== null) {
              await attrStore.updateTrafficSummary(updateId, summary);
            }
          })().catch(() => {});
        }

        if (!firstAnswer) return answerSettledRecord(ex.updateId, v.payer);
        countSettle("ok");
        return {
          success: true,
          payer: v.payer,
          transaction: ex.updateId,
          network: svc.network,
        };
      }

      // Defensive: unreachable once every method is handled above.
      return failed("unexpected_canton_ledger_error");
        });
      } finally {
        endTimer();
      }
    }
  );

  /**
   * Did the participant fail to ANSWER at all? Only then is the outcome of a
   * submit genuinely unknown. `TIMEOUT` (our own 45s abort) and
   * `TRANSPORT_ERROR` (socket died) mean the request may have been sequenced
   * and only the reply was lost. Any HTTP status — including 5xx — means it
   * answered, and the existing classification of that answer stands.
   */
  function answerNeverArrived(err: unknown): boolean {
    // The submit is TWO ledger calls, not one. This predicate only ever knew
    // about the first: TIMEOUT / TRANSPORT_ERROR are what the request() wrapper
    // raises when the participant never answered the /execute POST.
    //
    // The second call is the completion poll that runs whenever /execute
    // answers without an updateId — which is its documented normal behaviour.
    // Its give-up error carries a code this predicate did not know, so an
    // accepted-and-possibly-committing submission was reported to the merchant
    // as a definite payment rejection. TransferFactoryService now names that
    // state, and it belongs here.
    if (err instanceof SubmissionOutcomeUnknownError) return true;
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "TIMEOUT" || code === "TRANSPORT_ERROR") return true;

    // An HTTP_ERROR used to end the question: "it DID answer and the body says
    // what it decided". True of the PARTICIPANT — but the participant is not
    // the only thing that can produce one. A 502/504 from the socat/nginx
    // bridge in front of it is the proxy saying it has no answer, and we were
    // reading that as the participant's refusal and telling the merchant the
    // payment was rejected.
    //
    // So the question is not the status class, it is whether a VERDICT came
    // back. Two shapes prove one did:
    //   - a definite 4xx (provesNothingCommitted, the same helper the faucet
    //     money path uses): the participant processed the request and refused;
    //   - a sequencer/traffic ABORTED body. Measured in this repo's own
    //     fixtures, that verdict arrives as HTTP 500/503 — so a status-only
    //     rule would have flipped every honest traffic rejection into an
    //     unknown outcome, which is why the body has to decide here.
    // Anything else with no verdict in it is exactly what it looks like: no
    // answer.
    if (code !== "HTTP_ERROR") return false;
    if (provesNothingCommitted(err)) return false;
    return !isTrafficError(err);
  }

  /**
   * One warn line per mediator timeout, carrying the completion status as the
   * participant sent it (code, message, details), so the next one names the
   * confirmer that stayed silent.
   */
  function warnMediatorTimeout(
    req: FastifyRequest,
    who: { payer: string; merchant: string; submissionId: string | undefined },
    completion: unknown,
    how: string,
    errorReason: string
  ): void {
    req.log.warn(
      {
        ...who,
        instrument: instrumentOf.getStore(),
        errorReason,
        completion,
        unresponsiveParties: unresponsiveParties(completion),
      },
      `/settle: mediator timeout ${how}; nothing moved`
    );
  }

  /** The idempotency record for `key`, as this mark mode lets it be read:
   *  the store's, else this process's tombstone; "unreadable" when the store
   *  failed with no tombstone here and the mark is enforced. */
  async function readRecord(key: string): Promise<InlineSettleRecord | null | "unreadable"> {
    const dead = buried.get(key);
    const mirrored: InlineSettleRecord | null =
      dead && dead.until > Date.now() ? { state: "rejected", errorReason: dead.errorReason } : null;
    if (!svc.inlineSettles) return mirrored;
    let r: InlineSettleRecord | null;
    try {
      r = await svc.inlineSettles.getRecord(key);
    } catch {
      // A tombstone may be behind the failure: enforced, nothing is relayed
      // on that guess. Otherwise the store fails open, as it always did.
      return mirrored ?? (markMode === "enforce" ? "unreadable" : null);
    }
    if (!r) return mirrored;
    // With the mark off, a dispatched row from a previous enforce/observe run
    // must read as "never seen", or turning the flag back off would not
    // actually restore the old behaviour. Settled records still answer, as
    // they always did, and so does a tombstone: its payer was told to pay
    // again, so these bytes must never be relayed.
    return markMode === "off" && r.state === "dispatched" ? null : r;
  }

  /**
   * Make these bytes dead before telling the payer nothing moved: a tombstone
   * answered with `errorReason` until the sweep, remembered by this process
   * until the bytes have expired. False when it cannot be written (mark not
   * enforced, no mark of this relay, or the store failed): the payer must then
   * not be told that. A mark that is not enforced goes then, as the outcome is
   * known; an enforced one stays, and its repeat is resolved from the ledger.
   */
  async function bury(
    key: string | undefined,
    submissionId: string,
    guarded: boolean,
    errorReason: NothingMoved
  ): Promise<boolean> {
    if (markMode !== "enforce") {
      if (key && svc.inlineSettles) await svc.inlineSettles.clearDispatched(key, submissionId);
      return false;
    }
    if (!guarded || !key || !svc.inlineSettles?.recordRejected) return false;
    if (!(await svc.inlineSettles.recordRejected(key, submissionId, errorReason))) return false;
    buried.set(key, { errorReason, until: Date.now() + buriedTtlMs });
    while (buried.size > BURIED_MAX) buried.delete(buried.keys().next().value!);
    return true;
  }

  /** 503 with nothing relayed: the record of these bytes cannot be read or written. */
  function storeUnavailable(req: FastifyRequest, reply: FastifyReply): { error: string } {
    req.log.error("settle refused: the settle record store failed; nothing relayed");
    countSettle("store_unavailable");
    void reply.code(503).header("Retry-After", "3");
    return { error: "settle_store_unavailable" };
  }

  /** 503 with nothing relayed: too little of the settle deadline is left. */
  function tooLate(req: FastifyRequest, reply: FastifyReply, who: object): { error: string } {
    req.log.warn(who, "settle refused: too little of the settle deadline left to relay; nothing submitted");
    countSettle("settle_deadline");
    void reply.code(503).header("Retry-After", "1");
    return { error: "settle_deadline" };
  }

  /**
   * The answer the record for `idemKey` gives, or null to go on and relay.
   *
   * IDEMPOTENCY. The ledger already makes a replay harmless — the signed
   * transfer names specific input holdings, so a second submission finds them
   * archived and is rejected. But we only learn that BY SUBMITTING, and every
   * submission burns Global-Synchronizer traffic. So a settle we already
   * completed is answered from the record instead of paying to be told
   * "already spent". Keyed on the RECOMPUTED hash the verifier proved against
   * the bytes, never on the client's claimed hash alone: the claim is accepted
   * in two spellings, so a caller could re-spell it into a fresh bucket.
   */
  async function answerRecord(
    req: FastifyRequest,
    reply: FastifyReply,
    idemKey: string,
    who: { payer: string; merchant: string; instrumentAdmin: string }
  ): Promise<SettleResponse | { error: string } | null> {
    const record = await readRecord(idemKey);
    if (record === "unreadable") return storeUnavailable(req, reply);
    if (record?.state === "settled") {
      req.log.info(
        { payer: who.payer, merchant: who.merchant, updateId: record.updateId, answers },
        "/settle: repeat of a settled payment answered from the idempotency record (no relay, no traffic burned)"
      );
      return answerSettledRecord(record.updateId, who.payer);
    }
    if (record?.state === "rejected") {
      req.log.info(
        { payer: who.payer, merchant: who.merchant, errorReason: record.errorReason },
        "/settle: repeat of a payment refused for good, answered from its record; not relayed"
      );
      return failed(
        record.errorReason === "invalid_exact_canton_insufficient_balance"
          ? "invalid_exact_canton_insufficient_balance"
          : record.errorReason === "invalid_exact_canton_input_contention"
            ? "invalid_exact_canton_input_contention"
            : "invalid_exact_canton_execute_failed",
        who.payer
      );
    }
    if (record?.state === "dispatched" && markMode === "observe") {
      // Measurement only. Counted and named, then straight on to the normal
      // path — the caller sees exactly what it sees today.
      countSettle("outcome_unknown_observed");
      req.log.warn(
        { payer: who.payer, merchant: who.merchant, idemKey },
        "/settle: [observe] this transaction was already dispatched with no recorded " +
          "outcome — enforce would not relay it again; proceeding as today"
      );
      return null;
    }
    if (record?.state === "dispatched") {
      // GO AND LOOK BEFORE SAYING "I DO NOT KNOW".
      //
      // The mark carries the submissionId and the ledger offset from just
      // before the submit, so the completion for it is a READ away — no second
      // submission, no traffic. `resolveDispatched` is optional on the service
      // on purpose: an older wiring, or a test double, may not have it, which
      // is "unknown", not a crash.
      const tfSvc = svc.transferFactory;
      const resolved =
        tfSvc &&
        typeof tfSvc.resolveDispatched === "function" &&
        record.submissionId !== undefined &&
        record.beginExclusive !== undefined
          ? await tfSvc.resolveDispatched({
              payer: who.payer,
              submissionId: record.submissionId,
              beginExclusive: record.beginExclusive,
              ...(record.participant !== undefined ? { participant: record.participant } : {}),
              instrumentAdmin: who.instrumentAdmin,
            })
          : { state: "unknown" as const };
      if (resolved.state === "settled" && resolved.transferred) {
        // Answered with success once, as the scheme says, then recorded: a
        // later repeat meets the settled record, and so does a concurrent one
        // that recorded it a moment after this.
        req.log.info(
          { payer: who.payer, merchant: who.merchant, updateId: resolved.updateId },
          "/settle: resolved a previously unknown inline outcome — it had settled; recording and answering success"
        );
        svc.noteServedMerchant?.(who.merchant);
        const first = (await svc.inlineSettles?.recordSettled(idemKey, resolved.updateId)) ?? true;
        if (!first) return answerSettledRecord(resolved.updateId, who.payer);
        countSettle("ok");
        return { success: true, payer: who.payer, transaction: resolved.updateId, network: svc.network };
      }
      if (resolved.state === "rejected" && record.submissionId !== undefined) {
        const submissionId = record.submissionId;
        if (isMediatorTimeoutError(resolved.message) && isFinalRejection(resolved.message)) {
          // As on the live path: a tombstone, or no "nothing moved" answer.
          const reason = (await bury(idemKey, submissionId, true, "invalid_exact_canton_input_contention"))
            ? "invalid_exact_canton_input_contention"
            : "invalid_exact_canton_execute_failed";
          warnMediatorTimeout(
            req,
            { payer: who.payer, merchant: who.merchant, submissionId },
            resolved.status,
            "found on a retry",
            reason
          );
          return failed(reason, who.payer, "mediator_timeout");
        }
        req.log.info(
          { payer: who.payer, merchant: who.merchant, reason: resolved.message },
          "/settle: resolved a previously unknown inline outcome — the participant had rejected it; nothing moved"
        );
        // A duplicate says an earlier submission of these bytes committed:
        // the mark stays, and so does the answer.
        if (isFinalRejection(resolved.message)) {
          await svc.inlineSettles?.clearDispatched(idemKey, submissionId);
        }
        return failed("invalid_exact_canton_execute_failed", who.payer);
      }
      // WE ALREADY HANDED THIS TO THE PARTICIPANT AND NEVER SAW THE ANSWER.
      // Relaying again is the one thing we must not do: the submission names
      // input holdings that may already be archived, so the second attempt
      // comes back as `input_contention` — "nothing moved, retryable" — and the
      // caller would mint a FRESH transfer. One purchase, two payments.
      req.log.error(
        { payer: who.payer, merchant: who.merchant, idemKey },
        "/settle: this transaction was already dispatched and its outcome was never " +
          "recorded — refusing to relay it a second time (may be settled on-ledger)"
      );
      return inconclusive(reply, { hash: idemKey, payer: who.payer });
    }
    return null;
  }

  /**
   * A repeat of a payment that settled.
   *
   * The scheme says a facilitator MUST NOT answer a settle from a remembered
   * commit: a merchant on the official SDK keeps no record of its own, and the
   * success from our record served the same payment on every repeat until its
   * deadline. "spec" answers a refusal that still carries the updateId, which
   * our middlewares treat as the payment's ticket (served once, again only if
   * the delivery failed). "legacy" keeps the success, for middleware older than
   * express 0.2.9 / next 0.2.8, whose retry of the same payment after a failed
   * delivery depends on it.
   */
  function answerSettledRecord(updateId: string, payer: string): SettleResponse {
    if (answers === "legacy") {
      countSettle("ok");
      return { success: true, payer, transaction: updateId, network: svc.network };
    }
    countSettle("already_settled");
    return {
      success: false,
      errorReason: "invalid_exact_canton_payment_already_settled",
      transaction: updateId,
      network: svc.network,
      payer,
    };
  }

  /**
   * The outcome is UNKNOWN — we cannot say the payment failed, and saying so is
   * the one answer that costs the payer money.
   *
   * `failed()` returns {success:false}, which the shipped middlewares turn into
   * HTTP 402 (express/src/index.ts, next/src/index.ts). The paying client reads
   * that as "rejected" and re-pays: fetch.ts STOP_ON_FIRST does not contain
   * `unexpected_canton_ledger_error`, and STOP_IF_REPEATED only bites on the
   * SECOND consecutive occurrence — so the first one falls through to a fresh
   * createPaymentPayload. That re-pay is a NEW signed transfer with a new
   * commandId over the payer's remaining holdings, so neither Canton's changeId
   * dedup nor our hash-keyed idempotency catches it. The payer pays twice for
   * one purchase and the second payment exists in no record.
   *
   * So an unknown outcome must not travel as an x402 rejection at all. Answer
   * 503 instead: the middlewares below refuse to turn a non-2xx settle into a
   * 402, so the caller gets a transport error it can retry with the SAME
   * envelope, never a signal to mint a new payment.
   */
  function inconclusive(
    reply: FastifyReply,
    pending?: { hash: string; payer: string }
  ): { error: string } | SettleResponse {
    // THE SCHEME'S ANSWER (settleAnswers "spec", mark enforced):
    // `settlement_pending` with the prepared transaction's hash, which a server
    // retries with the same payment and a client does not pay again over.
    // Only under enforce, where the retry looks the submission up: without the
    // mark it would relay again, could meet its own consumed inputs as
    // contention ("nothing moved"), and the payer would be told to pay again.
    // Sent as 503 with the body: the official TS and Go servers read the body
    // of a failed settle and retry it, and our middlewares older than express
    // 0.2.9 / next 0.2.8 answer any non-2xx settle "do NOT pay again", where
    // they would turn a 200 refusal into a 402.
    if (answers === "spec" && markMode === "enforce") {
      countSettle("outcome_unknown");
      void reply.code(503).header("Retry-After", "3");
      return {
        success: false,
        errorReason: "settlement_pending",
        transaction: pending?.hash ?? "",
        network: svc.network,
        ...(pending?.payer ? { payer: pending.payer } : {}),
      };
    }
    // WHAT THIS HELPER MAY AND MAY NOT SPEAK FOR.
    //
    // Reachable from four places, and they do NOT share a pre-guard answer:
    //   * the two sibling-wait timeouts (inline and legacy). Production
    //     answered failed("unexpected_canton_ledger_error") at both — verified
    //     against the deployed source — so returning that under off/observe is
    //     the pre-guard answer verbatim, which is why this helper is allowed to
    //     answer for them.
    //   * the two unresolved-mark refusals. Marks are neither written nor read
    //     under off, so those are enforce-only and have no pre-guard answer to
    //     preserve.
    //
    // The two execute-throw sites do NOT call this under off or observe. They
    // fall through to their own classification instead, because THEIR pre-guard
    // answers differ from this one and from each other. An earlier cut routed
    // them here and silently moved an error class from the client regime that
    // never re-pays into the one that permits a re-pay. See the comment at
    // those sites.
    if (markMode === "off") {
      return failed("unexpected_canton_ledger_error");
    }
    if (markMode === "observe") {
      // Counted, then answered exactly as `off` answers it.
      countSettle("outcome_unknown_observed");
      return failed("unexpected_canton_ledger_error");
    }
    countSettle("outcome_unknown");
    void reply.code(503).header("Retry-After", "3");
    return { error: "settle_outcome_unknown" };
  }

  function failed(
    reason: ReturnType<typeof runValidation> extends Promise<infer T>
      ? T extends { ok: false; reason: infer R }
        ? R
        : never
      : never,
    payer?: string,
    result: SettleResult = classifySettleFailure(reason)
  ): SettleResponse {
    // Single recorder for every `failed()` return so settle_total{result} is
    // attributed without sprinkling .inc() across the handler. The breaker /
    // rate-limit / malformed-body refusals return via reply.send() (not
    // failed()) and are counted at their own sites, so there is no double-count.
    countSettle(result);
    // `network` is required in a SettlementResponse: the official clients reject
    // a refusal without it as malformed, and the reason never reached the payer.
    return {
      success: false,
      errorReason: reason,
      transaction: "",
      network: svc.network,
      ...(payer ? { payer } : {}),
    };
  }
}

/**
 * The named code for an execute rejection we can prove moved nothing, or null
 * when the failure is not one we can name.
 *
 * ONE copy on purpose. Both carriages relay through the same `tfSvc.execute`
 * and therefore see the same error shapes, but the rule used to live twice —
 * and the two copies disagreed. The legacy arm named both cases; the inline arm
 * carried only the contention half, under a comment claiming it made "the same
 * distinction the legacy arm makes". So an `ITR_InsufficientFunds` on the
 * inline carriage — the live MainNet money path — fell through to
 * `invalid_exact_canton_execute_failed`, the one reason the client treats as
 * ambiguous and refuses to retry (fetch.ts STOP_ON_FIRST). Nothing had moved,
 * provably, and the payer was told the payment might already have settled.
 *
 * Both arms now ask this function, so a third carriage cannot inherit half the
 * rule. Order matters: insufficient-funds is checked first because a rejection
 * naming both is about the amount, not about a contended input.
 */
type DefiniteExecuteFailure =
  | "invalid_exact_canton_insufficient_balance"
  | "invalid_exact_canton_input_contention";

function definiteExecuteFailureCode(err: unknown): DefiniteExecuteFailure | null {
  if (isInsufficientFundsError(err)) {
    return "invalid_exact_canton_insufficient_balance";
  }
  if (isInputContentionError(err)) return "invalid_exact_canton_input_contention";
  return null;
}

/**
 * Map a failed-settle reason (CantonErrorCode) onto the coarse
 * settle_total{result} label. The precise reason is always in the log line; the
 * metric only needs the operationally-distinct buckets:
 *   - counter_not_ready  → first-payment (no TransferCommandCounter yet)
 *   - already_settled    → replay guard rejected a re-settle
 *   - ledger_error       → unexpected_canton_ledger_error (Send/scan failure)
 *   - validation_failed  → every other discriminated reject (amount/nonce/
 *                          expiry/merchant_not_registered/…)
 */
export function classifySettleFailure(reason: string): SettleResult {
  if (reason === "invalid_exact_canton_counter_not_ready") {
    return "counter_not_ready";
  }
  if (reason === "invalid_exact_canton_payment_already_settled") {
    return "already_settled";
  }
  if (reason === "unexpected_canton_ledger_error") {
    return "ledger_error";
  }
  return "validation_failed";
}

/**
 * The settle metrics' instrument label, read from the request before it is
 * validated, so it comes from configuration and never from the caller: a
 * configured registry token's id, "Amulet", or "other".
 */
export function settleInstrumentLabel(
  body: unknown,
  tokenRegistries: Record<string, string> = {},
  tokenInstruments: Record<string, { id: string }> = {}
): string {
  const instrumentId = (
    body as { paymentRequirements?: { extra?: { instrumentId?: { admin?: unknown; id?: unknown } } } } | null
  )?.paymentRequirements?.extra?.instrumentId;
  const admin = instrumentId?.admin;
  if (typeof admin === "string" && Object.hasOwn(tokenRegistries, admin) && tokenRegistries[admin]) {
    return (Object.hasOwn(tokenInstruments, admin) && tokenInstruments[admin]?.id) || admin.split("::")[0]!;
  }
  return instrumentId?.id === "Amulet" ? "Amulet" : "other";
}
