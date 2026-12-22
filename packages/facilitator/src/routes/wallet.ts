/**
 * Agent-wallet RELAY routes (Phase 1 of the canton-x402-agent skill).
 *
 * An agent self-custodies its own Ed25519 key but has no Canton account, so it
 * cannot call the participant's authed JSON Ledger API directly. These endpoints
 * are a thin bridge: the agent talks plain HTTP to the facilitator, and the
 * facilitator forwards onboarding + interactive submission to the participant
 * using the validator's token. The agent's signature authorizes every action —
 * the relay never holds the key and cannot move the agent's funds.
 *
 * Gated by `enableAgentWallet` (off by default). Optional `X-Agent-Key` header
 * check (anti-abuse) when `agentWalletApiKey` is set. See
 * docs/design/agent-wallet-skill.md.
 */
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { decimalToAtomicCC, sumLedgerDecimals } from "@ftptech/x402-canton-core";
import type {
  ActiveContractsFilter,
  CantonClient,
  DisclosedContract,
  InteractivePrepareBody,
  InteractiveExecuteBody,
  LedgerTransaction,
} from "@ftptech/x402-canton-ledger";
import {
  MAX_TRANSFER_INPUTS_AMULET,
  cantonErrorId,
  ED25519_WIRE_CONSTANTS,
  MAX_TRANSFER_INPUTS_REGISTRY,
  isAcsLimitExceeded,
  queryActiveContractsBounded,
  inspectPreparedTransaction,
} from "@ftptech/x402-canton-ledger";
import { createHash, createPublicKey, randomUUID, verify as cryptoVerify } from "node:crypto";
import {
  createCircuitBreaker,
  createSlidingWindowLimiter,
  createPenaltyBox,
  provesNothingCommitted,
  type CircuitBreakerConfig,
} from "../rate-limit.js";
import type { InlineSettleStore } from "../db/inline-settle-store.js";
import { clientIp, hasTrustedKey, ipBucket, timingSafeEqualStr, trustedKeyIndex } from "./common.js";
import { createGithubActionsBlock, type IpRangeBlock } from "../github-actions-block.js";
import {
  TC_UPDATES_MAX_LIMIT,
  parseTradecraftUpdatesQuery,
  prunedOffsetOf,
  summarizeTradecraftPage,
  tradecraftReadIds,
  tradecraftUpdatesFilter,
} from "./tradecraft-updates.js";
import { TcFillIndexes, tagFromFillIndex } from "./tradecraft-fill-index.js";
import { FaucetService, FaucetPreSubmitError, type FaucetSubmit } from "../canton/faucet.js";
import { UnfundedFeePartyError } from "../canton/preapproval.js";
import { SubmissionOutcomeUnknownError } from "../canton/transfer-factory.js";
import { completionWaitOf, isFinalRejection } from "../canton/ledger-errors.js";
import type { FaucetClaimStore } from "../db/faucet-store.js";
import type { FacilitatorMetrics } from "../metrics.js";
import type { ReadProofGuard } from "./read-proof.js";
import { COOLDOWN_WAIT_SLACK_MS, ScanBudgetRefusedError, type ScanBudget } from "../scan-budget.js";
import {
  ACTIVATION_GET_TIMEOUT_MS,
  ACTIVATION_POLL_MS,
  CoHostBreaker,
  COVALIDATION_ALLOCATE_TIMEOUT_MS,
  COVALIDATION_RETRY_AFTER_S,
  COVALIDATION_TOTAL_BUDGET_MS,
  CovalidationPendingError,
  hostLabel,
  canonicalSignatureBase64,
  FINALIZE_RETRY_PER_IP_PER_MIN,
  isAlreadyAllocated,
  isHostLevelFailure,
  isTransientError,
  onboardingBundleKey,
  checkPartyRound,
  PartyCharges,
  recordPartyRound,
  type PartyCharge,
  type RoundDenied,
  RoundBudget,
  StagedBundles,
  STAGED_BUNDLE_MAX_ATTEMPTS,
  withinSlice,
} from "./covalidation.js";

/** Longest Scan cooldown a pay/prepare read off the payment path waits out once
 *  (the same as Rule 7's). */
const PAY_PREPARE_COOLDOWN_WAIT_MS = 2_000;
/** How long a finalize looks for a party our participant says already exists. */
const PARTY_LOOK_MS = 10_000;


/** Extra attempts for a starter grant to a party allocated moments ago (2.5 s
 *  apart, ~20 s in all): long enough for a new party to reach the synchronizer. */
const STARTER_GRANT_PROPAGATION_RETRIES = 8;
const STARTER_GRANT_PROPAGATION_RETRY_MS = 2_500;

/** A ledger refusal because a party is not yet known to the synchronizer — a
 *  refusal at submission, so nothing committed. */
function isUnknownInformees(err: unknown): boolean {
  const e = err as { message?: unknown; responseBody?: unknown } | null | undefined;
  return [e?.message, e?.responseBody].some(
    (v) => typeof v === "string" && v.includes("UNKNOWN_INFORMEES")
  );
}

export interface WalletRelayServices {
  /** DAML choices `/v1/wallet/submit/prepare` will build. See
   *  {@link deniedChoice} and FacilitatorConfig.walletSubmitChoiceAllowlist. */
  walletSubmitChoices: readonly string[];
  /** Templates (`Module:Entity`) submit/prepare may CREATE directly; empty or
   *  absent = no CreateCommand (see {@link deniedChoice}). */
  walletSubmitCreateTemplates?: readonly string[];
  /** Exact template/interface ids `GET /v1/wallet/:party/contracts` may list;
   *  empty or absent = that route answers 404. */
  walletReadIds?: readonly string[];
  /** Signed-read check for `GET /v1/wallet/:party/...` (see read-proof.ts).
   *  Absent = reads are not checked at all (same as mode `off`). */
  readProofGuard?: ReadProofGuard;
  /** Prometheus metrics surface (same instance as /settle). When present, relay
   *  route failures are counted on `relay_error_total{route,kind}` — the signal
   *  the CC-payment blind spot (pay/prepare failing while /settle looked healthy)
   *  needed. Optional so route tests can omit it. */
  metrics?: FacilitatorMetrics;
  /** Max /v1/wallet/submit/execute calls per (party, caller IP) per minute.
   *  `<= 0` disables. Each call is a real ledger submission. */
  submitRateMaxPerKey?: number;
  /** Per-CALLER ceiling; the per-key cap contains a caller-asserted party and
   *  therefore cannot bound a caller who varies it. */
  submitRateMaxPerIp?: number;
  /** pay/prepare admissions per minute for a caller without a trusted key: per
   *  (party, caller IP) and per caller IP. `<= 0` or absent disables each. */
  payPrepareRateMaxPerKey?: number;
  payPrepareRateMaxPerIp?: number;
  /** Is `party` a merchant on the payment path right now (paid through us, or
   *  listed by the operator)? pay/prepare's Canton Coin factory read for a
   *  caller without a trusted key is priority only for such a receiver, and
   *  best-effort for any other. Absent: every pay/prepare read is priority. */
  isPaymentPathMerchant?: (party: string, now: number) => boolean;
  /** Facilitator-wide ceiling on relay SUBMISSIONS per minute: submit/execute
   *  and preapproval/self/commit together, the two routes that spend our
   *  Global Synchronizer traffic on caller bytes. Callers without a trusted
   *  key may use three quarters of it. `<= 0` or absent disables. */
  submitRateMaxGlobal?: number;
  /** What callers without a trusted key may take of the global together, instead of three
   *  quarters of it (config.walletSubmitRateMaxAnonymous). Absent: three quarters. */
  submitRateMaxAnonymous?: number | undefined;
  /** Submissions per minute for one trusted key inside the global
   *  (config.walletSubmitRateMaxPerTrustedKey). Absent: only the global. */
  submitRateMaxPerTrustedKey?: number | undefined;
  /** Traffic breaker for the same two routes, the /settle pattern. Absent (or
   *  threshold `<= 0`) means no breaker. */
  submitBreaker?: CircuitBreakerConfig;
  /** Facilitator-wide ceiling on external-party allocations per minute. The
   *  per-IP caps are admission control and cannot bound a resource that is
   *  shared by everyone: a permanent party, our Global Synchronizer traffic,
   *  and a user-rights slot. `<= 0` disables. */
  onboardRateMaxGlobal?: number;
  /** Facilitator-wide ABSOLUTE ceiling on external-party allocations per 24h.
   *  The per-minute global bounds the burst; this bounds the TOTAL, so a script
   *  pacing under the minute cap cannot exhaust the participant's user-rights
   *  slots over a day and lock onboarding for everyone. `<= 0` disables. */
  onboardDailyMax?: number;
  /** Part of `onboardDailyMax` callers without a trusted key may use per 24h,
   *  so the rest stays for the hosted MCP and pay-proxy users. Absent: three
   *  quarters of `onboardDailyMax`. `<= 0` disables. */
  onboardDailyMaxAnonymous?: number;
  /** Part of `onboardDailyMax` callers with a trusted key may use per 24h, so
   *  accounts gathered on the hosted MCP cannot take the whole day either.
   *  Absent: three quarters of `onboardDailyMax`. `<= 0` disables. */
  onboardDailyMaxTrusted?: number;
  /** Allocations per 24h for one network (an IPv4 address, an IPv6 /64)
   *  without a trusted key. Absent: 20. `<= 0` disables. */
  onboardDailyMaxPerIp?: number;
  /** Refuse onboarding without a trusted key from GitHub Actions runner
   *  ranges, loaded from api.github.com/meta (github-actions-block.ts). */
  onboardBlockGithubActions?: boolean;
  /** The range block itself, injected by tests; otherwise built from
   *  `onboardBlockGithubActions`. */
  onboardIpBlock?: IpRangeBlock;
  /** onboard/finalize answers 503 onboarding_paused inside this window, a network topology freeze (config.walletOnboardPause). */
  onboardPause?: { fromMs: number; untilMs: number } | undefined;
  /** Per-caller cap on onboard/prepare and onboard/finalize per minute, each.
   *  Absent: `submitRateMaxPerKey`, as before. `<= 0` disables. */
  onboardRateMaxPerIp?: number;
  /** X-Agent-Key values of the services that call for many users from one IP
   *  (the hosted MCP, the pay-proxy). A request carrying one skips the per-IP
   *  caps, abuse strikes and bans; per-party and global caps still apply. */
  trustedKeys?: readonly string[];
  /** Read routes (balance, holdings, pending, tx-amulets, contracts): per
   *  caller IP, per minute. `<= 0` disables. */
  readRateMaxPerIp?: number;
  /** Reads that fetch from the SV Scan or a registry (resolve/*,
   *  holdings-scan): per caller IP, per minute. `<= 0` disables. */
  scanReadRateMaxPerIp?: number;
  /** Escalating-cooldown (penalty box) for repeat abusers on agent-side money
   *  routes. Optional so route tests can omit it; `abuseStrikesToBan <= 0`
   *  disables the mechanism. */
  abuseStrikesToBan?: number;
  abuseStrikeWindowMs?: number;
  abuseBaseBanMs?: number;
  abuseBanMultiplier?: number;
  abuseMaxBanMs?: number;
  abuseStrikeSpacingMs?: number;
  /** SELF-PROVIDER preapproval (the merchant provisions its OWN
   *  TransferPreapproval — single controller, no facilitator CanActAs). When
   *  undefined the self-preapproval routes 503. Same instance as `preapproval`. */
  selfPreapproval?:
    | {
        prepareSelfPreapproval(input: {
          party: string;
          expiresAt: string;
        }): Promise<{
          preparedTransaction: string;
          txHash: string;
          synchronizerId: string;
        }>;
        executeSelfPreapproval(input: {
          party: string;
          preparedTransaction: string;
          hashingSchemeVersion:
            | "HASHING_SCHEME_VERSION_V1"
            | "HASHING_SCHEME_VERSION_V2";
          partySignatures: {
            signatures: Array<{
              party: string;
              signatures: Array<Record<string, unknown>>;
            }>;
          };
        }): Promise<{ updateId: string }>;
      }
    | undefined;
  client: Pick<
    CantonClient,
    | "generateExternalPartyTopology"
    | "allocateExternalParty"
    | "interactiveSubmissionPrepare"
    | "interactiveSubmissionExecute"
    | "queryActiveContracts"
    | "getPartyDetails"
    | "grantUserRights"
    | "getLedgerEnd"
    | "pollCompletionUpdateId"
    // transfer-command cid resolve by the create's updateId — O(1), immune to
    // the ACS maximum-list-elements cap that the (sender, nonce) poll hits
    // once a payer accumulates enough unspent TransferCommands.
    | "getTransactionById"
    // faucet: the facilitator submits its OWN TransferFactory_Transfer to seed an
    // agent party (actAs:[facilitator]) — same submit path as settle/preapproval.
    | "submitAndWaitForTransaction"
  > &
    // Bounded ACS read (`?limit=`) for parties the plain read cannot list, and
    // a holding's HoldingV1 view by contract id for the ones a narrowed read
    // finds beyond it (readHoldingsSlice). Optional: a client without them
    // keeps the plain read and its 413.
    Partial<Pick<CantonClient, "queryActiveContractsSlice" | "getEventsByContractId" | "getUpdatesPage">>;
  synchronizerId: string;
  /** Relay's ledger user (validator m2m). Granted CanActAs on each onboarded
   * agent party so the relay can PREPARE (never sign) for it. */
  userId: string;
  /** The record /settle keeps per signed transaction (routes/settle.ts). The
   *  relay reads and writes the same record: it does not execute bytes /settle
   *  refused for good or is relaying, and /settle sees what it executed.
   *  Absent: no record, as before. */
  inlineSettles?:
    | Pick<InlineSettleStore, "getRecord" | "recordDispatched" | "recordSettled" | "clearDispatched">
    | undefined;
  /** Mark mode of that record, as on /settle. Absent: off. */
  settleDispatchMark?: "off" | "observe" | "enforce" | undefined;
  /** A party's published signing keys (DER SPKI), as /settle's payer proof
   *  reads them. The record is kept only for a transfer whose one signature
   *  covers the hash the relay computed; absent, no record is kept. */
  signerKeys?: ((party: string) => Promise<Buffer[]>) | undefined;
  /** Remember keys that verified a relay transfer, so a reader outage serves
   *  them as last known (canton/last-known-keys.ts). */
  rememberSignerKeys?: ((party: string, keys: Buffer[]) => void) | undefined;
  /** Which of our participants hosts a party, with our ledger user there
   *  (participant-router.ts). Absent — tests, or a single participant — means
   *  every call goes to `client` as `userId`, exactly as before. */
  router?:
    | {
        /** `id`: the participant's stable identity (see participant-router.ts). */
        forParty(party: string): Promise<{ client: WalletRelayServices["client"]; userId: string; id?: string }>;
        hosts(party: string): Promise<boolean | undefined>;
      }
    | undefined;
  /** Protocol version new wallets' topology is serialized for (see
   *  config.onboardTopologyProtocolVersion). Absent: the participant's own. */
  onboardTopologyProtocolVersion?: number | undefined;
  /** Co-host new wallets on this second participant too (both confirm,
   *  threshold 1), so they never need replicating. Absent: primary only. */
  onboardCoHost?:
    | {
        participantUid: string;
        client: Pick<CantonClient, "allocateExternalParty" | "grantUserRights">;
        userId: string;
        /** Gap between rights-grant attempts while the new party reaches the
         *  co-host (default 1 s, then twice that; tests shorten it). */
        grantRetryMs?: number | undefined;
        /** false: our user there holds any-party rights; grant nothing. */
        grantPartyRights?: boolean | undefined;
      }
    | undefined;
  /** Co-validated onboarding: our participant plus these co-hosts confirm,
   *  threshold 2. The co-host proxies take only POST /v2/parties/external/allocate,
   *  so there is no rights grant and no party lookup on them. Absent: off. */
  covalidation?:
    | {
        hosts: Array<{
          uid: string;
          idp: string;
          client: { allocateExternalParty(body: never, opts: { timeoutMs: number }): Promise<{ partyId: string }> };
        }>;
        threshold: number;
        activationTimeoutMs: number;
        /** What a wallet must send in `capabilities` for this host set (R9). */
        capability: string;
        /** The co-host breaker (tests inject; default: a fresh one). */
        breaker?: CoHostBreaker | undefined;
        /** Gap between activation checks (default 1.5 s; tests shorten it). */
        activationPollMs?: number | undefined;
        /** Longest one allocate call may take (default 20 s; tests shorten it). */
        allocateTimeoutMs?: number | undefined;
        /** Rounds one party may have in a sliding hour (default 30) and the least time between two (default 5 s). */
        partyRoundsPerHour?: number | undefined;
        roundSpacingMs?: number | undefined;
        /** Of the rounds a minute, how many only trusted callers may use (default 5). */
        roundsReservedForTrusted?: number | undefined;
        /** How long to look for a party our participant says exists (default 10 s; tests shorten it). */
        partyLookMs?: number | undefined;
        /** Co-host allocate rounds a minute, in all (default 20; tests lower it). */
        roundsPerMinute?: number | undefined;
        /** Budget of the whole finalize (default 100 s; tests shorten it). */
        totalBudgetMs?: number | undefined;
      }
    | undefined;
  /** false: our user on the primary holds any-party rights (CanReadAsAnyParty +
   *  CanExecuteAsAnyParty), so onboarding grants no per-party right. */
  grantPartyRights?: boolean | undefined;
  /** SV Scan base URL; the relay proxies registry resolves (factory/accept). */
  scanUrl: string;
  /** Alternate SV Scan bases the raw-fetch resolves fail over to after a
   *  transient 5xx/429 on the primary (see FacilitatorConfig.scanFallbackUrls).
   *  OPTIONAL — absent/empty means no failover (tests, default). */
  scanFallbackUrls?: string[];
  /** The process-wide outbound Scan budget (scan-budget.ts), shared with the
   *  payment path. Relay Scan reads from callers without a trusted key are its
   *  best-effort class. Absent: every read is sent and retried as before. */
  scanBudget?: ScanBudget | undefined;
  /** Non-Amulet CIP-56 instrument registries: instrument admin party →
   *  DA Registry Utility base URL (see FacilitatorConfig.tokenRegistries).
   *  When `resolve/transfer-factory` is asked for an instrument whose admin is
   *  listed here, it resolves the factory on that utility (per-registrar path)
   *  instead of the SV Scan. Absent/empty → Amulet-only. */
  tokenRegistries?: Record<string, string>;
  /**
   * The facilitator's OWN party id — the faucet submits its
   * TransferFactory_Transfer as this party (actAs:[facilitator]). OPTIONAL so
   * relay tests that exercise only the onboard/submit paths can omit it; the
   * faucet route stays disabled (503) when it is absent.
   */
  facilitatorParty?: string;
  /** Off by default; turns the whole /v1/wallet/* surface on. */
  enableAgentWallet: boolean;
  /** When set, every /v1/wallet/* call must carry `X-Agent-Key: <value>`. */
  agentWalletApiKey?: string | undefined;
  /** Agent CC faucet. undefined → POST /v1/wallet/faucet/claim returns 503
   *  (disabled). When set (and `facilitatorParty` is present), the route seeds an
   *  agent party with `amountCc` from the facilitator's OWN holdings, bounded by
   *  the ATOMIC `store.tryClaim` guard (per-party-once + rolling daily payout
   *  budget over `windowMs` + all-time `lifetimeCapCc`, durable + fail-closed)
   *  plus an in-process per-IP cap. See canton/faucet.ts + db/faucet-store.ts. */
  faucet?:
    | {
        store: FaucetClaimStore;
        amountCc: string;
        maxPerIp: number;
        dailyBudgetCc: string;
        /** All-time payout ceiling (CC). "0" disables. Enforced atomically with
         *  the party-once + daily-budget checks in `store.tryClaim`. */
        lifetimeCapCc: string;
        windowMs: number;
        /** When set, the faucet route requires header `X-Faucet-Secret: <value>`
         *  (constant-time compare) and 403s otherwise. This locks the raw faucet
         *  to trusted internal callers (the pay-proxy, which sets the header) so
         *  the public internet cannot curl it directly — the ONLY way to trigger
         *  a grant becomes the quest flow. Independent of `agentWalletApiKey`
         *  (which would gate the public self-custody onboard routes too, so it is
         *  left unset in prod). Unset here → no faucet-secret gate (dev/back-compat). */
        internalSecret?: string | undefined;
        /** Global burst cap: max claims per `burstWindowMs` across all non-exempt
         *  callers (IP-independent). `0`/undefined disables it. */
        maxGlobalPerMin?: number | undefined;
        /** Window (ms) for the global burst cap. Default 60000. */
        burstWindowMs?: number | undefined;
        /** IPs exempt from the per-IP + global-burst caps (trusted internal
         *  callers, e.g. the pay-proxy). per-party-once + budget still apply. */
        ipExempt?: readonly string[] | undefined;
        /** Pay each newly onboarded party one grant right after allocation. */
        onOnboard?: boolean | undefined;
        /** Max starter grants per client IP within `windowMs` (default 3), on
         *  top of `maxPerIp`, which they share with the claim route. `0`
         *  disables this one. */
        onboardMaxPerIp?: number | undefined;
        /** Gap between starter-grant attempts while a new party propagates
         *  (default 2.5 s; tests shorten it). */
        propagationRetryMs?: number | undefined;
        /** The Rust sender (canton/rust-submit.ts). Unset: the ledger client. */
        submit?: FaucetSubmit | undefined;
      }
    | undefined;
  /** transfer-factory ("V3") relay-pay surface. undefined → POST
   *  /v1/wallet/pay/prepare returns 503 (disabled). The relay BUILDS the
   *  TransferFactory_Transfer itself (sender = the agent party) and
   *  interactive-PREPAREs it, then returns the prepared bytes + hash for the
   *  agent to sign; the agent carries the signed transaction INLINE in its
   *  payment payload, so the relay stores nothing. */
  tfPay?:
    | {
        /** Wasted prepares one payer may spend per window before the route
         *  stops doing the expensive part. `<= 0` disables. See config. */
        wasteMax?: number;
        wasteWindowMs?: number;
        /** executeBefore horizon when the client does not request one. */
        defaultExecuteBeforeSeconds: number;
        /** Hard ceiling on a client-requested executeBefore horizon. */
        maxExecuteBeforeSeconds: number;
      }
    | undefined;
}

const AMULET_RE = /:Splice\.Amulet:Amulet$/;
const LOCKED_AMULET_RE = /:Splice\.Amulet:LockedAmulet$/;

/** Canton Coin's holding templates: the spendable Amulet, and the LockedAmulet
 *  a pending two-step transfer turns it into. Read by TEMPLATE, the class is
 *  exact: no other token's holdings count against a bounded read of it. */
const AMULET_TEMPLATE = "#splice-amulet:Splice.Amulet:Amulet";
const LOCKED_AMULET_TEMPLATE = "#splice-amulet:Splice.Amulet:LockedAmulet";

/** The token standard's holding interface: the one read that sees every
 *  instrument, Canton Coin included. */
const HOLDING_V1_INTERFACE = "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding";

/** The DA Registry Utility's holding template. Every registrar in
 *  `tokenRegistries` runs the Utility (USDCx, CBTC, …), so every token they
 *  issue is held in this one template — which is what lets a read of a
 *  registry token leave Canton Coin out. Only ever used to NARROW a read
 *  (readHoldingsSlice), and only when no Utility holding is in view: one that
 *  is carries the package name the participant actually knows, which wins. */
const REGISTRY_UTILITY_HOLDING_TEMPLATE =
  "#utility-registry-holding-v0:Utility.Registry.Holding.V0.Holding:Holding";
const REGISTRY_UTILITY_HOLDING_RE = /:Utility\.Registry\.Holding\.V0\.Holding:Holding$/;

/** Most holdings a narrowed read finds beyond the HoldingV1 slice whose views
 *  are fetched one by one (by contract id): enough to fill one transfer. */
const MAX_HOLDING_VIEW_LOOKUPS = MAX_TRANSFER_INPUTS_REGISTRY;
const HOLDING_VIEW_LOOKUP_CONCURRENCY = 8;
/** Most HoldingV1 views kept from by-id lookups (see holdingViewsByCid). */
const HOLDING_VIEW_CACHE_MAX = 10_000;
const HOLDING_V1_VIEW_SUFFIX = ":Splice.Api.Token.HoldingV1:Holding";

/** A participant REFUSAL — a 4xx: not found, a package it does not know, a
 *  list it will not return — is an answer about the request. A timeout, a
 *  transport failure, a 5xx or a 429 says nothing about the ledger: it must
 *  surface as an error (502, retryable), never be read as "not there". */
function isParticipantRefusal(err: unknown): boolean {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

/** POST to a DA Registry Utility with a bounded transient retry (network
 *  error, 429, 5xx), mirroring scanFetchRetry: registry context reads are
 *  idempotent. Returns the last response; throws only when every attempt
 *  failed before a response. */
async function registryFetchRetry(url: string, init: RequestInit): Promise<Response> {
  let res: Response | undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = undefined; // a throw on THIS attempt must not be masked by a stale response
    try {
      res = await fetch(url, init);
    } catch (err) {
      lastErr = err;
    }
    if (res?.ok) break;
    const transient = !res || res.status === 429 || res.status >= 500;
    if (transient && attempt < 3) {
      await new Promise((rr) => setTimeout(rr, 400 * 2 ** attempt + Math.floor(Math.random() * 150)));
      continue;
    }
    break;
  }
  if (!res) throw lastErr ?? new Error("registry fetch failed");
  return res;
}

/** An ACS filter for `party` over these templates (a union). */
function templatesFilter(party: string, templateIds: readonly string[]): ActiveContractsFilter {
  return {
    filtersByParty: {
      [party]: {
        cumulative: templateIds.map((templateId) => ({
          identifierFilter: {
            TemplateFilter: { value: { templateId, includeCreatedEventBlob: false } },
          },
        })),
      },
    },
  };
}

/** The package-name reference (`#name:Module:Entity`) of a contract's
 *  template — the form a TemplateFilter needs — from its created event, which
 *  carries the template by package ID. Undefined when the event does not say. */
function templateRefOf(e: { templateId?: string; packageName?: string }): string | undefined {
  const t = e.templateId ?? "";
  if (t.startsWith("#")) return t;
  const i = t.indexOf(":");
  if (i <= 0 || !e.packageName) return undefined;
  return `#${e.packageName}:${t.slice(i + 1)}`;
}

/** A ledger Decimal string above zero (exact; a Number round trip is not). */
function positiveDecimal(amount: string): boolean {
  try {
    return BigInt(decimalToAtomicCC(amount)) > 0n;
  } catch {
    return false;
  }
}

/**
 * Canton party-id shape: `<hint>::<fingerprint>` where the fingerprint is a hex
 * key hash (≥8 hex chars in practice; real ones are 60+). The faucet's recipient
 * becomes an on-ledger `receiver` party, so we reject anything that does not
 * match BEFORE any store/ledger work — garbage must never reach the ledger
 * submit (it would burn a doomed Scan/submit round-trip and the GS traffic fee).
 * Intentionally narrow (alnum + `:_-` hint, lowercase-hex fingerprint).
 */
const FAUCET_PARTY_RE = /^[A-Za-z0-9:_-]+::[0-9a-f]{8,}$/;

/** A Canton party id runs to 255 chars; a longer one is refused before it keys a budget or a log line. */
const MAX_PARTY_CHARS = 255;

/**
 * First command whose choice is not allowed, or undefined if every command
 * passes.
 *
 * Deliberately strict about SHAPE as well as choice. The shipped client sends
 * `ExerciseCommand` and nothing else, so a `CreateCommand` or an
 * `ExerciseByKeyCommand` arriving here is already off the documented path and
 * is refused rather than inspected — an allowlist that only looks at a `choice`
 * field would wave through any command shape that has no `choice` at all,
 * which is the classic way this kind of check is defeated.
 *
 * `*` anywhere in the allowlist restores the old forward-anything behaviour for
 * an operator who wants it.
 *
 * A `CreateCommand` passes only when its template's `Module:Entity` is in
 * `allowedCreates` (the package part — id or `#name` — is ignored, so an
 * upgrade does not break it). Empty `allowedCreates` keeps every create out.
 */
export function deniedChoice(
  commands: readonly unknown[],
  allowed: readonly string[],
  allowedCreates: readonly string[] = []
): string | undefined {
  if (allowed.includes("*")) return undefined;
  for (const cmd of commands) {
    if (typeof cmd !== "object" || cmd === null) return "(malformed command)";
    const keys = Object.keys(cmd as Record<string, unknown>);
    // A command is a single-key discriminated wrapper: {"ExerciseCommand": {…}}.
    // More than one key means the shape is not what the participant expects and
    // we should not be guessing which half is real.
    if (keys.length !== 1) return "(malformed command)";
    const kind = keys[0]!;
    if (kind === "CreateCommand") {
      const inner = (cmd as Record<string, unknown>)[kind];
      const templateId =
        typeof inner === "object" && inner !== null
          ? (inner as Record<string, unknown>)["templateId"]
          : undefined;
      if (typeof templateId !== "string") return "(create without a templateId)";
      const i = templateId.indexOf(":");
      const qualified = i > 0 ? templateId.slice(i + 1) : "";
      if (!allowedCreates.includes(qualified)) return `CreateCommand ${qualified || templateId}`;
      continue;
    }
    if (kind !== "ExerciseCommand") return kind;
    const inner = (cmd as Record<string, unknown>)[kind];
    const choice =
      typeof inner === "object" && inner !== null
        ? (inner as Record<string, unknown>)["choice"]
        : undefined;
    if (typeof choice !== "string") return "(command without a choice)";
    if (!allowed.includes(choice)) return choice;
  }
  return undefined;
}

/** The same bytes in standard padded base64, or null when `s` is not base64
 *  (standard or URL-safe, padding optional). The participant is sent exactly
 *  the bytes the relay read. */
export function canonicalBase64(s: unknown): string | null {
  if (typeof s !== "string" || s.length === 0) return null;
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) return null;
  const std = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (std.length % 4 === 1) return null;
  return Buffer.from(std, "base64").toString("base64");
}

/** How the settle record applies to these bytes: `key` for a transfer, with
 *  the hash the relay computed and the party that must have signed it;
 *  `none` for any other root; `unreadable` when the bytes do not decode, the
 *  tree is ambiguous or the hash is past the hashing budget. */
export type RelaySettleKey =
  | { kind: "key"; key: string; actAs: string[] }
  | { kind: "none" }
  | { kind: "unreadable" };

export async function relaySettleKey(preparedTransaction: string): Promise<RelaySettleKey> {
  let inspection: ReturnType<typeof inspectPreparedTransaction>;
  try {
    inspection = inspectPreparedTransaction(preparedTransaction);
  } catch {
    return { kind: "unreadable" };
  }
  if (!inspection.roots.some((r) => r.kind === "exercise" && r.choiceId === "TransferFactory_Transfer")) {
    return { kind: "none" };
  }
  try {
    return { kind: "key", key: await inspection.signedHashHex(RELAY_MAX_HASH_STEPS), actAs: inspection.actAs };
  } catch {
    return { kind: "unreadable" };
  }
}

/** A self-preapproval and nothing else: one root, the Amulet
 *  AmuletRules_CreateTransferPreapproval or a registry TransferPreapproval create. */
export function isSelfPreapprovalRoots(roots: ReturnType<typeof inspectPreparedTransaction>["roots"]): boolean {
  const [root] = roots;
  if (roots.length !== 1 || !root) return false;
  return (
    (root.kind === "exercise" && root.choiceId === "AmuletRules_CreateTransferPreapproval") ||
    (root.kind === "create" && root.templateEntity === "TransferPreapproval")
  );
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Hashing budget for a transaction the relay binds to its signature. Canton
 *  caps a transaction at 256 nodes and an input costs about 200 steps, so no
 *  transaction the participant accepts comes near; crafted bytes stop here. */
export const RELAY_MAX_HASH_STEPS = 64_000;

/** Body limit of the two routes that execute signed bytes: the largest real
 *  transaction is about 130 KB, a full 256-node one stays well under this. */
export const RELAY_EXECUTE_BODY_LIMIT = 4 * 1024 * 1024;

/**
 * Whether `partySignatures` is one signature by `signer` over `hashHex`, the
 * hash the relay computed. The participant checks the signature against its
 * own hash of the same bytes, so a signature that covers ours means both read
 * the same transaction: an encoding the two read differently fails here.
 */
export async function signatureCovers(
  hashHex: string,
  partySignatures: unknown,
  signer: string,
  keysOf: (party: string) => Promise<Buffer[]>,
  onVerified?: (party: string, keys: Buffer[]) => void
): Promise<"ok" | "mismatch" | "keys_unavailable"> {
  const entries = (partySignatures as { signatures?: unknown } | null)?.signatures;
  if (!Array.isArray(entries) || entries.length !== 1) return "mismatch";
  const entry = entries[0] as { party?: unknown; signatures?: unknown } | null;
  if (entry?.party !== signer || !Array.isArray(entry.signatures) || entry.signatures.length !== 1) return "mismatch";
  const b64 = (entry.signatures[0] as { signature?: unknown } | null)?.signature;
  if (typeof b64 !== "string") return "mismatch";
  const signature = Buffer.from(b64, "base64");
  if (signature.length !== 64) return "mismatch";
  let keys: Buffer[];
  try {
    keys = await keysOf(signer);
  } catch (err) {
    // Only an outage is worth a retry; a party with no key never verifies.
    return (err as { reason?: unknown } | null)?.reason === "unavailable" ? "keys_unavailable" : "mismatch";
  }
  const message = Buffer.from(hashHex, "hex");
  for (const der of keys) {
    if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
      continue;
    }
    try {
      if (cryptoVerify(null, message, createPublicKey({ key: der, format: "der", type: "spki" }), signature)) {
        onVerified?.(signer, keys);
        return "ok";
      }
    } catch {
      /* next key */
    }
  }
  return "mismatch";
}

export async function registerWalletRoutes(
  app: FastifyInstance,
  svc: WalletRelayServices
): Promise<void> {
  if (!svc.enableAgentWallet) return; // routes simply do not exist when off

  // Fail at REGISTRATION, not per request. A missing or empty allowlist would
  // otherwise surface as a 500 on every prepare — or, worse, as a relay that
  // refuses everything while looking healthy. Boot is where a misconfigured
  // gate should be noticed.
  if (!svc.walletSubmitChoices || svc.walletSubmitChoices.length === 0) {
    throw new Error(
      "wallet relay: walletSubmitChoices must list at least one DAML choice " +
        "(or [\"*\"] to prepare anything); refusing to register submit/prepare " +
        "with no policy at all"
    );
  }

  const isTrusted = (req: FastifyRequest): boolean => hasTrustedKey(req, svc.trustedKeys);

  // Wallet farms run on GitHub-hosted runners (see github-actions-block.ts).
  // Allocating a wallet (onboard/finalize) without a trusted key from those
  // ranges is refused before any limiter is charged, so a farm cannot use up
  // the day's anonymous share. onboard/prepare stays open: it allocates
  // nothing, and `import` (a wallet restore) needs only it.
  const runnerBlock: IpRangeBlock | undefined =
    svc.onboardIpBlock ??
    (svc.onboardBlockGithubActions ? createGithubActionsBlock({ log: app.log }) : undefined);
  if (runnerBlock) app.addHook("onClose", async () => runnerBlock.stop());
  const refuseRunner = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (!runnerBlock || isTrusted(req)) return false;
    const ip = clientIp(req);
    if (!runnerBlock.has(ip)) return false;
    req.log.warn({ network: ipBucket(ip) }, "wallet relay: onboarding from a GitHub Actions runner refused");
    reply.code(403).send({
      error:
        "new wallets cannot be created from this network: it is in the cloud ranges GitHub Actions uses. " +
        "Create the wallet from another network, use the hosted MCP at https://pay.ftptech.xyz/mcp, or ask FTP for an API key",
    });
    return true;
  };

  // A network topology freeze (CANTON_X402_WALLET_ONBOARD_PAUSED_FROM/_UNTIL): no party can be allocated, so
  // finalize says so plainly instead of failing at the participant. Checked before any limit is charged.
  // prepare stays open: it allocates nothing, and `import` needs it. Outside the window nothing changes.
  const refusePaused = (reply: FastifyReply): boolean => {
    const pause = svc.onboardPause;
    const now = Date.now();
    if (!pause || now < pause.fromMs || now >= pause.untilMs) return false;
    const until = new Date(pause.untilMs).toISOString().replace(".000Z", "Z");
    reply.header("retry-after", String(Math.ceil((pause.untilMs - now) / 1000)));
    reply.code(503).send({
      error: "onboarding_paused",
      message: `new wallets are paused until ${until} for a Canton network upgrade; retry after that time`,
    });
    return true;
  };

  // Shared API-key gate. Returns true if the request may proceed.
  const authed = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (!svc.agentWalletApiKey) return true;
    if (req.headers["x-agent-key"] === svc.agentWalletApiKey) return true;
    if (isTrusted(req)) return true;
    reply.code(401).send({ error: "missing or invalid X-Agent-Key" });
    return false;
  };

  // Escalating cooldown for repeat abusers (ToS "temporary suspension"). Fed by
  // the agent-side routes' OWN per-IP refusals below (strikeAbuse) and checked
  // at each agent-side entry (penaltyBlocked). Keyed on the caller IP. NOT used
  // on /settle, where the IP is the merchant aggregating many agents. Shared
  // across the agent-side routes, so a ban earned on one applies to all.
  const penaltyBox = createPenaltyBox({
    strikesToBan: svc.abuseStrikesToBan ?? 0,
    strikeWindowMs: svc.abuseStrikeWindowMs ?? 600_000,
    baseBanMs: svc.abuseBaseBanMs ?? 3_600_000,
    multiplier: svc.abuseBanMultiplier ?? 2,
    maxBanMs: svc.abuseMaxBanMs ?? 86_400_000,
    strikeSpacingMs: svc.abuseStrikeSpacingMs ?? 60_000,
  });
  /** True (and replies 429) when the caller IP is under an active ban. Call at
   *  the top of an agent-side handler, before any work. Never for a trusted
   *  request: a ban on the IP it shares must not refuse its own calls. */
  const penaltyBlocked = (
    req: FastifyRequest,
    reply: FastifyReply,
    where: string
  ): boolean => {
    if (isTrusted(req)) return false;
    const now = Date.now();
    const until = penaltyBox.bannedUntil(clientIp(req), now);
    if (!until) return false;
    const retryAfter = Math.ceil((until - now) / 1000);
    req.log.warn({ where, ip: clientIp(req), retryAfter }, "wallet relay: caller under abuse cooldown");
    reply
      .code(429)
      .header("Retry-After", String(retryAfter))
      .send({ error: "temporarily suspended for repeated abuse", retryAfterSeconds: retryAfter });
    return true;
  };
  /** Record one abuse strike for the caller IP. Call where an agent-side route
   *  refuses the caller for its OWN per-IP cap (repeated refusals escalate).
   *  A trusted request is never struck. */
  const strikeAbuse = (req: FastifyRequest): void => {
    if (isTrusted(req)) return;
    penaltyBox.strike(clientIp(req), Date.now());
  };
  /** IP-keyed budgets count a trusted request apart from the unkeyed requests
   *  its users can make it send from the same IP: no per-IP cap (0), and
   *  "trusted" in place of the IP in a per-party key. */
  const ipCap = (req: FastifyRequest, cap: number): number => (isTrusted(req) ? 0 : cap);
  const ipOrTrusted = (req: FastifyRequest): string => (isTrusted(req) ? "trusted" : clientIp(req));

  /** No global cap per tier: these reads are on the payment path and a refusal
   *  earns no strike, so a few IPs at their cap could refuse every wallet. */
  const readLimiter = createSlidingWindowLimiter({ maxPerPayer: 0, maxGlobal: 0, windowMs: 60_000 });
  const readAllowed = (
    req: FastifyRequest,
    reply: FastifyReply,
    where: string,
    tier: "ledger" | "scan" = "ledger",
    own?: { key: string; maxPerIp: number; maxGlobal: number }
  ): boolean => {
    if (penaltyBlocked(req, reply, where)) return false;
    const ip = clientIp(req);
    const keys: { key: string; max: number }[] = [];
    if (!isTrusted(req)) {
      keys.push({
        key: `${tier}:ip:${ip}`,
        max: tier === "scan" ? (svc.scanReadRateMaxPerIp ?? 120) : (svc.readRateMaxPerIp ?? 600),
      });
      if (own) keys.push({ key: `${own.key}:ip:${ip}`, max: own.maxPerIp });
    }
    if (own) keys.push({ key: own.key, max: own.maxGlobal });
    const ok = readLimiter.allowKeys(keys, Date.now());
    if (ok) return true;
    req.log.warn({ where, ip }, "wallet relay: read rate-limited");
    reply
      .code(429)
      .header("Retry-After", "60")
      .send({ error: "too many wallet reads; retry in a minute" });
    return false;
  };
  /** Signed-read check for the per-party reads; true = go on. Trusted keys are exempt. */
  const readProven = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> =>
    svc.readProofGuard
      ? svc.readProofGuard(req, reply, isTrusted(req), {
          key: ipBucket(clientIp(req)),
        })
      : true;
  /** One more ledger read inside a request already allowed, charged to the
   *  same per-IP budget. A refusal sends nothing: the caller drops the extra. */
  const readBudget = (req: FastifyRequest): boolean =>
    isTrusted(req) || readLimiter.allowKeys([{ key: `ledger:ip:${clientIp(req)}`, max: svc.readRateMaxPerIp ?? 600 }], Date.now());

  /**
   * Distinct parties WE HOST that the participant has refused to read for us
   * recently.
   *
   * A 403 on an ACS read means our ledger user may not read THAT party. For a
   * party this participant does not host, that is the participant answering
   * the caller's question correctly — never our failure, and never counted
   * here (see `isHostedHere`): counting those let a caller who swept parties
   * that live elsewhere flip every refusal to 502 + "read rights broken". If
   * our own read rights broke, the refusals would appear across the parties we
   * do host, so among THOSE the count of distinct parties is the discriminator
   * between one stray refusal and "we are broken".
   *
   * Bounded and self-clearing: entries age out of the window, and the map is
   * swept whenever it is consulted.
   */
  const refusedParties = new Map<string, number>();
  const REFUSED_WINDOW_MS = 300_000;
  /** Distinct parties within the window that make this OUR problem, not a
   *  caller's. Two is a coincidence; four is a pattern. */
  const REFUSED_DISTINCT_FOR_OURS = 4;

  /** Did the participant refuse to READ this party for us? */
  const isReadRefusal = (err: unknown): boolean =>
    (err as { code?: unknown })?.code === "HTTP_ERROR" &&
    (err as { status?: unknown })?.status === 403;

  /** The ledger interpreted our command and REFUSED it (`DAML_FAILURE`): an
   *  expired payee preapproval, stale inputs, a holding the sender no longer
   *  owns. That is the caller's situation to fix, not an outage of ours. A 502
   *  here told every client "retry me" for something no retry can change and
   *  lit our own error metric for a merchant's lapsed preapproval
   *  (2026-09-07): 53 red lines, none of them about us. */
  const isLedgerRefusal = (err: unknown): boolean => {
    const e = err as { code?: unknown; status?: unknown; responseBody?: unknown };
    return (
      e?.code === "HTTP_ERROR" &&
      e?.status === 400 &&
      typeof e?.responseBody === "string" &&
      e.responseBody.includes('"code":"DAML_FAILURE"')
    );
  };

  const noteRefusal = (party: string, now: number): number => {
    for (const [k, at] of refusedParties) {
      if (now - at > REFUSED_WINDOW_MS) refusedParties.delete(k);
    }
    refusedParties.set(party, now);
    return refusedParties.size;
  };

  /**
   * Does this participant host `party`? Asked of the participant itself
   * (GET /v2/parties/{party}, `isLocal`), only after a read was refused, and
   * remembered for a while: hosting does not change between requests, and a
   * caller sweeping parties must not turn into one lookup per request.
   * undefined = the participant could not say (the lookup failed), which is
   * NOT evidence of a stranger and is never remembered.
   */
  const hostedCache = new Map<string, { hosted: boolean; at: number }>();
  const HOSTED_TTL_MS = 600_000;
  const HOSTED_CACHE_MAX = 10_000;
  const isHostedHere = async (party: string): Promise<boolean | undefined> => {
    // With two participants, "here" is either of them; the router keeps its
    // own cache with the same rules.
    if (svc.router) return svc.router.hosts(party);
    const now = Date.now();
    const hit = hostedCache.get(party);
    if (hit && now - hit.at < HOSTED_TTL_MS) return hit.hosted;
    let hosted: boolean;
    try {
      hosted = (await svc.client.getPartyDetails(party))?.isLocal === true;
    } catch {
      return undefined;
    }
    hostedCache.delete(party);
    while (hostedCache.size >= HOSTED_CACHE_MAX) {
      const oldest = hostedCache.keys().next().value;
      if (oldest === undefined) break;
      hostedCache.delete(oldest);
    }
    hostedCache.set(party, { hosted, at: now });
    return hosted;
  };

  /** The participant that hosts `party`, and our ledger user there. Every
   *  read, prepare and execute for a party goes through this; onboarding and
   *  anything not tied to one party stays on the primary (`svc.client`). */
  const ledgerFor = async (
    party: string
  ): Promise<{ client: WalletRelayServices["client"]; userId: string }> =>
    svc.router ? svc.router.forParty(party) : { client: svc.client, userId: svc.userId };

  /**
   * 503 for a submission that WAS accepted by the participant but whose outcome
   * we could not read. Deliberately not a 502: a 5xx that reads as "it failed"
   * invites the caller to run the same money-moving command again over fresh
   * inputs. The submissionId goes in the body because it is the one thing that
   * makes the outcome recoverable — the caller can look the completion up rather
   * than guess.
   */
  const outcomeUnknown = (reply: FastifyReply, where: string, submissionId: string | undefined) =>
    reply.code(503).header("Retry-After", "3").send({
      error: "submission_outcome_unknown",
      where,
      ...(submissionId !== undefined ? { submissionId } : {}),
      detail:
        submissionId !== undefined
          ? "the submission was accepted and may commit; do NOT resubmit — look up this submissionId before retrying"
          : "the submission was accepted and may commit; do NOT sign a new one — retry this call with the same bytes later",
    });

  /** 429 with nothing submitted: the settle record cannot be read or written.
   *  A 4xx, so a wallet reads it as refused, not as possibly committed. */
  const settleStoreUnavailable = (req: FastifyRequest, reply: FastifyReply) => {
    req.log.error("submit/execute refused: the settle record store failed; nothing submitted");
    return reply.code(429).header("Retry-After", "3").send({
      error: "settle_store_unavailable",
      detail: "nothing was submitted; retry this call later",
    });
  };

  /** 503 with nothing submitted: these bytes are already being submitted and
   *  their outcome is not known yet. A 5xx, so a wallet does not sign anew. */
  const stillInFlight = (req: FastifyRequest, reply: FastifyReply) => {
    req.log.warn("submit/execute refused: this transaction is already in flight; nothing submitted");
    return reply.code(503).header("Retry-After", "3").send({
      error: "submission_outcome_unknown",
      where: "submit/execute",
      detail:
        "this transaction was already submitted and may commit; do NOT sign a new one — retry this call later",
    });
  };

  /** Whether the settle record already answered for these bytes (true: the
   *  reply is sent, submit nothing). Mirrors /settle's reading: a tombstone
   *  holds in every mode, an in-flight mark only under enforce. Never returns
   *  the reply itself: it is thenable, and awaiting it yields undefined. */
  const answerSettleRecord = async (
    req: FastifyRequest,
    reply: FastifyReply,
    key: string,
    markMode: "off" | "observe" | "enforce"
  ): Promise<boolean> => {
    let record: Awaited<ReturnType<InlineSettleStore["getRecord"]>>;
    try {
      record = (await svc.inlineSettles?.getRecord(key)) ?? null;
    } catch {
      if (markMode !== "enforce") return false;
      settleStoreUnavailable(req, reply);
      return true;
    }
    if (!record) return false;
    if (record.state === "settled") {
      req.log.info({ updateId: record.updateId }, "submit/execute: already settled, answered from the settle record");
      reply.send({ updateId: record.updateId });
      return true;
    }
    if (record.state === "rejected") {
      req.log.info({ errorReason: record.errorReason }, "submit/execute refused: these bytes were refused for good");
      reply.code(409).send({
        error: "transaction_refused",
        detail: "this transaction was refused for good and nothing moved; sign a new one",
      });
      return true;
    }
    if (markMode === "enforce") {
      stillInFlight(req, reply);
      return true;
    }
    if (markMode === "observe") {
      req.log.warn("submit/execute: [observe] this transaction is already in flight; enforce would refuse it");
    }
    return false;
  };

  const relayError = async (
    reply: FastifyReply,
    where: string,
    err: unknown,
    /** The party the caller named, when the route has one. Lets a read refusal
     *  be attributed instead of counted as our failure. */
    party?: string,
    /** Extra fields for the log line (e.g. the receiver of a pay/prepare), so a
     *  refusal can be traced to a merchant without a packet capture. */
    ctx: Record<string, unknown> = {}
  ) => {
    // SHED BY THE SHARED SCAN BUDGET: not our outage and not the caller's
    // fault, so neither a 502 nor a relay_error. 503 with the wait: nothing was
    // done, and the same request can simply come back.
    if (err instanceof ScanBudgetRefusedError) {
      reply.log.warn(
        { where, ...ctx, reason: err.reason, retryAfterSeconds: err.retryAfterSeconds },
        "wallet relay: best-effort Scan read shed to keep the Scan budget for payments"
      );
      svc.metrics?.recordRateLimited("scan");
      return reply
        .code(503)
        .header("Retry-After", String(err.retryAfterSeconds))
        .send({
          error: "scan_busy",
          detail: `the relay is holding Scan reads back for payments; nothing was done, retry in ${err.retryAfterSeconds}s`,
        });
    }
    let detail = err instanceof Error ? err.message : String(err);
    // Surface the upstream Canton error code/cause (e.g. TOO_MANY_USER_RIGHTS)
    // instead of a bare "HTTP 400": the participant body carries the real reason,
    // and hiding it costs real debugging time.
    const body = (err as { responseBody?: unknown }).responseBody;
    if (typeof body === "string" && body) {
      try {
        const j = JSON.parse(body) as { code?: unknown; cause?: unknown };
        const code = typeof j.code === "string" ? j.code : undefined;
        const cause = typeof j.cause === "string" ? j.cause : undefined;
        if (code || cause) detail += ` [${code ?? "?"}${cause ? ": " + cause : ""}]`;
        else detail += ` [body: ${body.slice(0, 500)}]`;
      } catch {
        detail += ` [body: ${body.slice(0, 500)}]`;
      }
    }
    // TOO MANY HOLDINGS TO LIST IS THE PARTY'S STATE, NOT OUR OUTAGE.
    //
    // The participant caps one active-contracts response (JSON_API_MAXIMUM_
    // LIST_ELEMENTS_NUMBER). A party holding more contracts of the kind a route
    // reads cannot be listed there: merge/consolidate holdings, or raise the
    // node's element limit. /balance answered this with 413
    // holdings_exceed_node_limit, which the client branches on; every other
    // route that reads holdings answered 502, our-outage, for the same state.
    //
    // Only for the party the caller named: routes pass `party` exactly when
    // the read was that party's. The same error from our OWN holdings (faucet
    // or fee inputs, no `party`) is ours, and falls through to 502 + error.
    if (party && isAcsLimitExceeded(err)) {
      reply.log.warn(
        { where, party, ...ctx, detail },
        `wallet relay ${where}: the party's contracts exceed the participant's element limit (party state, not an outage)`
      );
      svc.metrics?.recordRelayError(where, "client");
      return reply.code(413).send({
        error: `wallet relay ${where} failed`,
        code: "holdings_exceed_node_limit",
        party,
        detail:
          "this party holds more contracts than the participant's JSON-API element cap " +
          "returns in one active-contracts response; merge/consolidate holdings, or ask the " +
          "relay operator to raise the participant's element limit. " +
          detail,
      });
    }
    // A READ REFUSAL IS NOT OUR OUTAGE — until it is.
    //
    // `level:50` has to mean "something is wrong with US", or it stops being a
    // signal. A caller naming a party this participant does not host produced a
    // 502 and an error line, so a steady 1% of such requests buried everything
    // else. (Measured: 56 of 5575, all for one party that has never paid,
    // prepared or claimed here — checked against payment_burns and
    // faucet_claims.) That is the caller's question answered, not our failure:
    // 404 says so, and says something they can act on.
    //
    // The escalation keeps this from trading one blind spot for another. If our
    // own read rights broke, refusals would not stay confined to one party, so
    // once enough DISTINCT parties are refused inside the window it goes back
    // to 502 + error — which is exactly what a real rights outage looks like.
    if (isLedgerRefusal(err)) {
      reply.log.warn(
        { where, party, ...ctx, detail },
        `wallet relay ${where}: the ledger refused the command (caller-side, not an outage)`
      );
      return reply.code(409).send({ error: "ledger_refused", detail });
    }
    if (party && isReadRefusal(err)) {
      // A party this participant does not host cannot be ours to read, however
      // many of them a caller names: 404, and kept out of the count below.
      if ((await isHostedHere(party)) === false) {
        reply.log.warn(
          { where, party, ...ctx },
          "wallet relay: the participant does not host this party — answering the caller 404 (not our failure)"
        );
        svc.metrics?.recordRelayError(where, "client");
        return reply.code(404).send({
          error: "party not readable by this facilitator",
          detail: "This facilitator's participant does not host that party. Use a party hosted here.",
        });
      }
      // Hosted here, or the participant could not say: the refusals that CAN
      // mean our own read rights broke.
      const distinct = noteRefusal(party, Date.now());
      if (distinct < REFUSED_DISTINCT_FOR_OURS) {
        reply.log.warn(
          { where, party, ...ctx, distinctRefusedParties: distinct },
          "wallet relay: the participant will not read this party for us — " +
            "answering the caller 404 (not counted as our failure)"
        );
        svc.metrics?.recordRelayError(where, "client");
        return reply.code(404).send({
          error: "party not readable by this facilitator",
          detail:
            "This facilitator's participant does not host (or cannot read) " +
            "that party. Use a party hosted here.",
        });
      }
      reply.log.error(
        { err, where, party, ...ctx, distinctRefusedParties: distinct },
        "wallet relay: read refusals across MANY parties — our participant " +
          "read rights are probably broken"
      );
      svc.metrics?.recordRelayError(where, "server");
      return reply
        .code(502)
        .send({ error: `wallet relay ${where} failed`, detail });
    }
    // Full error (incl. CantonError responseBody/code/cause via the custom pino
    // serializer) to the server log — invaluable for money-path debugging.
    reply.log.error({ err, where, ...ctx }, `wallet relay ${where} failed`);
    svc.metrics?.recordRelayError(where, "server");
    reply.code(502).send({ error: `wallet relay ${where} failed`, detail });
  };

  // ── SELF-PROVIDER preapproval: prepare (relay builds+prepares) ──
  // The merchant provisions its OWN TransferPreapproval so its incoming
  // transfer-factory payments settle direct. Single controller (the merchant),
  // so no facilitator CanActAs delegation is required. Two-step interactive:
  // /prepare returns a prepared tx the merchant signs with its OWN key, then
  // /commit executes it.
  app.post<{ Body: { party?: string; expiresAt?: string } }>(
    "/v1/wallet/preapproval/self/prepare",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      // BOUNDED LIKE EVERY OTHER PREPARE ROUTE. This one had no limiter and no
      // penalty box: each call is a participant prepare plus an ACS read of
      // whatever party the body names (our relay user can read any party on
      // the node), so one anonymous IP could loop it without end (the
      // 2026-11-07 audit, against dist: 500 calls from one address, 500
      // participant prepares, not one 429), and an IP banned on onboarding
      // went on calling it. The
      // same per-IP admission cap as submit/prepare, keyed on the caller
      // because the party in the body is caller-asserted; a trusted key skips
      // it as it does there. Refusals here earn strikes like any other.
      if (
        !onboardAllowed(req, reply, "preapproval/self/prepare", ipCap(req, svc.submitRateMaxPerKey ?? 60))
      ) {
        return;
      }
      if (!svc.selfPreapproval) {
        return reply.code(503).send({ error: "self-preapproval disabled" });
      }
      const party = req.body?.party?.trim();
      if (!party || !FAUCET_PARTY_RE.test(party)) {
        return reply.code(400).send({ error: "party required/malformed" });
      }
      const expiresAt =
        req.body?.expiresAt?.trim() ||
        new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString();
      try {
        const p = await svc.selfPreapproval.prepareSelfPreapproval({
          party,
          expiresAt,
        });
        return reply.send({ ...p, party, expiresAt });
      } catch (err) {
        // An unfunded merchant is a caller-fixable state, not a relay fault:
        // 409 + the party that must be funded, so integrators don't read it as
        // a facilitator outage (live report: a reviewer did exactly that).
        if (err instanceof UnfundedFeePartyError) {
          return reply
            .code(409)
            .send({ error: "merchant_unfunded", party: err.party, detail: err.message });
        }
        return relayError(reply, "preapproval/self/prepare", err);
      }
    }
  );

  // ── SELF-PROVIDER preapproval: commit (merchant-signed execute) ──
  app.post<{
    Body: {
      party?: string;
      preparedTransaction?: string;
      hashingSchemeVersion?: "HASHING_SCHEME_VERSION_V1" | "HASHING_SCHEME_VERSION_V2";
      partySignatures?: {
        signatures: Array<{
          party: string;
          signatures: Array<Record<string, unknown>>;
        }>;
      };
    };
  }>("/v1/wallet/preapproval/self/commit", { bodyLimit: RELAY_EXECUTE_BODY_LIMIT }, async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!svc.selfPreapproval) {
      return reply.code(503).send({ error: "self-preapproval disabled" });
    }
    const party = req.body?.party?.trim();
    const preparedTransaction = req.body?.preparedTransaction;
    const partySignatures = req.body?.partySignatures;
    if (!party || !preparedTransaction || !partySignatures) {
      return reply
        .code(400)
        .send({ error: "party, preparedTransaction, partySignatures required" });
    }
    if (party.length > MAX_PARTY_CHARS) {
      return reply.code(400).send({ error: "party is malformed" });
    }

    // SAME BUDGET AS /submit/execute, because this is the same act.
    //
    // Past this line the relay POSTs /v2/interactive-submission/execute with
    // caller-supplied bytes and spends our Global Synchronizer traffic — the
    // exact line the submit budget was written to bound. It was charged on one
    // route and not the other, so the 60/min cap bounded nothing: an anonymous
    // caller could take a prepared transaction from ANY prepare route and loop
    // it through here instead, each call costing a getLedgerEnd, a real
    // participant submission, and (on an accepted submission with no updateId)
    // a pollCompletionUpdateId that holds a connection open for up to ~40s.
    //
    // TWO keys, exactly like /submit/execute, and for the same reason.
    //
    // This route used the composite `submit:${party}|${ip}` key ALONE, with
    // `party` read straight off the body and never shape-checked. That is one
    // lesson short of where the sibling ended up: keying on the party alone
    // lets a stranger spend a victim's budget (which the pair does fix), but a
    // pair that CONTAINS a caller-asserted party still hands the caller a fresh
    // bucket per request — rotate `party` through "a", "b", "c" and the 60/min
    // cap never trips, while every admitted call costs a getLedgerEnd and a
    // real participant submission on our Global Synchronizer traffic. The
    // limiter carries no global arm either, so nothing else was holding.
    //
    // The IP key is the one a caller cannot vary from a single host, so it is
    // what actually holds; the party key stays because it is what keeps one
    // agent's traffic from spending another's budget behind a shared NAT. The
    // shape check keeps junk from becoming a Map key at all.
    //
    // Nothing here moves funds without the party's own key — the participant
    // validates partySignatures against topology — so this bounds resource
    // abuse, not theft. That is what the budget was always for.
    const submitParty = FAUCET_PARTY_RE.test(party) ? party : "unknown";
    const submitCap = svc.submitRateMaxPerKey ?? 60;
    const submitIpCap = ipCap(req, svc.submitRateMaxPerIp ?? submitCap * 4);
    const submitKeys: Array<{ key: string; max: number }> = [];
    if (submitCap > 0) {
      submitKeys.push({
        key: `submit:${submitParty}|${ipOrTrusted(req)}`,
        max: submitCap,
      });
    }
    if (submitIpCap > 0) {
      submitKeys.push({ key: `submit-ip:${clientIp(req)}`, max: submitIpCap });
    }
    if (penaltyBlocked(req, reply, "preapproval/self/commit")) return;
    const submitNow = Date.now();
    if (
      submitKeys.length > 0 &&
      !submitLimiter.allowKeys(submitKeys, submitNow, false)
    ) {
      // A strike only when the IP arm itself is exhausted. A per-PARTY refusal
      // behind a shared NAT is one wallet's overage, not the host's abuse, and
      // must not ban every other agent on that address.
      if (
        submitIpCap > 0 &&
        !submitLimiter.peek(`submit-ip:${clientIp(req)}`, submitNow, submitIpCap)
      ) {
        strikeAbuse(req);
      }
      req.log.warn(
        { party: submitParty, cap: submitCap },
        "preapproval/self/commit rate-limited"
      );
      return reply
        .code(429)
        .header("Retry-After", "60")
        .send({ error: "too many submissions" });
    }
    // The same spend line as /submit/execute: same act, same shared minute,
    // same breaker.
    const giveBack = submitSpend(req, reply, "preapproval/self/commit");
    if (!giveBack) return;
    // This route commits a self-preapproval. Anything else a party signed,
    // a payment above all, goes through submit/execute and its settle record.
    const selfPreapproval = canonicalBase64(preparedTransaction);
    let inspection: ReturnType<typeof inspectPreparedTransaction> | null = null;
    try {
      inspection = selfPreapproval ? inspectPreparedTransaction(selfPreapproval) : null;
    } catch {
      inspection = null;
    }
    if (!selfPreapproval || !inspection || !isSelfPreapprovalRoots(inspection.roots)) {
      giveBack("shared");
      return reply.code(400).send({
        error: "not_a_self_preapproval",
        detail: "this route commits a self-preapproval only; nothing was submitted",
      });
    }
    if (svc.signerKeys) {
      let hash: string | null = null;
      try {
        hash = await inspection.signedHashHex(RELAY_MAX_HASH_STEPS);
      } catch {
        hash = null;
      }
      const version = req.body?.hashingSchemeVersion ?? "HASHING_SCHEME_VERSION_V2";
      const bound =
        hash && inspection.actAs.length === 1 && inspection.actAs[0] === party && version === "HASHING_SCHEME_VERSION_V2"
          ? await signatureCovers(hash, partySignatures, party, svc.signerKeys, svc.rememberSignerKeys)
          : "mismatch";
      if (bound === "keys_unavailable") {
        giveBack();
        return reply.code(429).header("Retry-After", "3").send({
          error: "signer_keys_unavailable",
          detail: "the signer's keys could not be read; nothing was submitted, retry later",
        });
      }
      if (bound !== "ok") {
        giveBack("shared");
        return reply.code(400).send({
          error: "signature_mismatch",
          detail: "the signature does not cover this self-preapproval as the relay reads it; nothing was submitted",
        });
      }
    }
    try {
      let r: { updateId: string };
      try {
        r = await svc.selfPreapproval.executeSelfPreapproval({
          party,
          preparedTransaction: selfPreapproval,
          hashingSchemeVersion:
            req.body?.hashingSchemeVersion ?? "HASHING_SCHEME_VERSION_V2",
          partySignatures,
        });
      } catch (err) {
        noteSubmitFailure(err, giveBack, [party, ...signingParties(partySignatures)]);
        throw err;
      }
      submitBreaker.recordSuccess(Date.now());
      return reply.send(r);
    } catch (err) {
      // Accepted-but-unreadable is not "it failed" — same distinction the
      // submit/execute route above makes, and for the same reason: a 502 here
      // sends the merchant round the self-preapproval flow again and they pay a
      // second creation fee for a preapproval that committed.
      if (err instanceof SubmissionOutcomeUnknownError) {
        req.log.error(
          { party, err, completionWait: completionWaitOf(err) },
          "preapproval/self/commit: submission accepted but its completion could not be read; outcome UNKNOWN"
        );
        return reply.code(503).header("Retry-After", "3").send({
          error: "submission_outcome_unknown",
          where: "preapproval/self/commit",
          party,
          detail:
            "the preapproval submission was accepted and may commit; do NOT resubmit — check `preapproval status` for this party before retrying",
        });
      }
      return relayError(reply, "preapproval/self/commit", err);
    }
  });

  // ── REGISTRY self-preapproval: prepare (non-Amulet CIP-56, e.g. USDCx) ──
  // The DA Registry Utility analogue of the Amulet self-preapproval above. Lets a
  // self-custody wallet CREATE its own `Utility.Registry.App.V0.Model.TransferPreapproval`
  // so it can RECEIVE a registry token one-shot. A plain create (no fee, no mining
  // rounds), so this only fetches the registry operator + builds the create; the
  // wallet signs with its own key and commits via the SAME /preapproval/self/commit
  // route (that route just executes signed bytes — instrument-agnostic). The relay
  // builds the bytes, so the wallet MUST verify-before-sign
  // (assertPreparedRegistrySelfPreapproval) — never blind-sign.
  app.post<{
    Body: { party?: string; instrumentId?: { admin?: string; id?: string } };
  }>("/v1/wallet/preapproval/registry/self/prepare", async (req, reply) => {
    if (!authed(req, reply)) return;
    // Same bound as preapproval/self/prepare, for the same reason: every call
    // is a participant prepare and a GET to the registry operator, and the
    // route had neither a cap nor the penalty box.
    if (
      !onboardAllowed(
        req,
        reply,
        "preapproval/registry/self/prepare",
        ipCap(req, svc.submitRateMaxPerKey ?? 60)
      )
    ) {
      return;
    }
    const party = req.body?.party?.trim();
    const admin = req.body?.instrumentId?.admin?.trim();
    const id = req.body?.instrumentId?.id?.trim();
    if (!party || !FAUCET_PARTY_RE.test(party)) {
      return reply.code(400).send({ error: "party required/malformed" });
    }
    if (!admin || !id) {
      return reply.code(400).send({ error: "instrumentId {admin,id} required" });
    }
    const registryBaseUrl = svc.tokenRegistries?.[admin];
    if (!registryBaseUrl) {
      return reply
        .code(400)
        .send({ error: "no registry configured for this instrument admin", admin });
    }
    try {
      // Operator (a signatory of the preapproval) from the registry's own
      // authoritative endpoint — NEVER caller-supplied.
      const opRes = await fetch(
        `${registryBaseUrl}/api/utilities/v0/operator`,
        { method: "GET", headers: { accept: "application/json" } }
      );
      if (!opRes.ok) throw new Error(`operator endpoint HTTP ${opRes.status}`);
      const operator = ((await opRes.json()) as { partyId?: string }).partyId;
      if (typeof operator !== "string" || operator.length === 0) {
        throw new Error("operator endpoint returned no partyId");
      }
      const create = {
        CreateCommand: {
          templateId:
            "#utility-registry-app-v0:Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval",
          createArguments: {
            operator,
            receiver: party,
            instrumentAdmin: admin,
            instrumentAllowances: [],
          },
        },
      };
      const ledger = await ledgerFor(party);
      const prepared = await ledger.client.interactiveSubmissionPrepare({
        userId: ledger.userId,
        commandId: `registry-self-preapproval-${randomUUID()}`,
        actAs: [party],
        readAs: [party],
        synchronizerId: svc.synchronizerId,
        commands: [create],
        packageIdSelectionPreference: [],
        verboseHashing: false,
      });
      return reply.send({
        preparedTransaction: prepared.preparedTransaction,
        hash: prepared.preparedTransactionHash,
        synchronizerId: svc.synchronizerId,
        party,
        operator,
      });
    } catch (err) {
      return relayError(reply, "preapproval/registry/self/prepare", err);
    }
  });

  /** Bundles prepared for co-validation (party + whether limits were charged).
   *  A finalize naming a bundle we never prepared is not forwarded to the co-hosts. */
  const stagedBundles = new StagedBundles();
  const coHostBreaker = svc.covalidation?.breaker ?? new CoHostBreaker();
  const partyCharges = new PartyCharges();
  const roundBudget = new RoundBudget(svc.covalidation?.roundsPerMinute, svc.covalidation?.roundsReservedForTrusted);
  /** Parties with a co-validated finalize in flight: one at a time per party. */
  const inFlight = new Set<string>();
  /** A party's next round has to wait (its spacing) or is over its hour's cap. */
  class RoundDeniedError extends Error {
    constructor(readonly denied: RoundDenied) {
      super(`the party's next round is not allowed yet (${denied.status})`);
      this.name = "RoundDeniedError";
    }
  }

  /** The party is hosted on another participant than ours: ours says it already
   *  exists but it never becomes local here. Final, and nobody's host failure. */
  class PartyHostedElsewhereError extends Error {
    constructor(party: string) {
      super(`party ${party} is hosted elsewhere`);
      this.name = "PartyHostedElsewhereError";
    }
  }

  /** An allocation that Canton says is already done (a repeat of a finalize that
   *  did work, but whose answer was lost) is not an error and not yet an answer
   *  we can give: say "pending", and the wallet's next send asks the status. */
  const allocateOrPending = async <T,>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (err) {
      if (isAlreadyAllocated(err)) throw new CovalidationPendingError("the party is already allocated; the wallet checks its status");
      throw err;
    }
  };

  /** The staged key's own signature over exactly the staged multiHash, in one
   *  canonical object the relay builds itself; undefined when anything differs. */
  const verifyStagedSignature = (
    staged: { fingerprint: string; publicKeyDer: Buffer; multiHash: string },
    sigs: unknown[]
  ): { format: string; signature: string; signingAlgorithmSpec: string; signedBy: string } | undefined => {
    if (sigs.length !== 1) return undefined;
    const s = sigs[0] as Record<string, unknown>;
    if (
      s.signedBy !== staged.fingerprint ||
      s.format !== ED25519_WIRE_CONSTANTS.signatureFormat ||
      s.signingAlgorithmSpec !== ED25519_WIRE_CONSTANTS.signingAlgorithmSpec ||
      canonicalSignatureBase64(s.signature) === undefined
    ) {
      return undefined;
    }
    const wire = canonicalSignatureBase64(s.signature)!; // what is forwarded: our re-encoding
    try {
      const key = createPublicKey({ key: staged.publicKeyDer, format: "der", type: "spki" });
      const ok = cryptoVerify(null, Buffer.from(staged.multiHash, "base64"), key, Buffer.from(wire, "base64"));
      return ok
        ? {
            format: ED25519_WIRE_CONSTANTS.signatureFormat,
            signature: wire,
            signingAlgorithmSpec: ED25519_WIRE_CONSTANTS.signingAlgorithmSpec,
            signedBy: staged.fingerprint,
          }
        : undefined;
    } catch {
      return undefined;
    }
  };
  const cvOutcome = (outcome: string, host?: string): void => {
    svc.metrics?.recordCovalidation?.(outcome, host);
  };

  /** A co-host refused for good (a definite 4xx): the answer names the host by
   *  label only, never what the partner said. */
  class CovalidationHostError extends Error {
    constructor(readonly host: string) {
      super(`co-host ${host} refused the allocation`);
      this.name = "CovalidationHostError";
    }
  }

  /**
   * Allocate on every co-host in parallel; all must accept. A co-host that
   * already holds these exact transactions (a retried finalize) counts as
   * accepted. Every attempt is awaited before judging. Transient failures
   * (timeout, network, 5xx, 408, 429) make the whole step "pending"; a
   * definite refusal is final. What the partner said goes to our log only.
   */
  const allocateOnCovalidators = async (
    hosts: NonNullable<WalletRelayServices["covalidation"]>["hosts"],
    allocation: { synchronizer: string; onboardingTransactions: Array<{ transaction: string }>; multiHashSignatures: unknown[] },
    sliceMs: number,
    log: FastifyBaseLogger,
    party: string
  ): Promise<void> => {
    const results = await Promise.allSettled(
      hosts.map((h) =>
        withinSlice(
          h.client.allocateExternalParty({ ...allocation, identityProviderId: h.idp } as never, { timeoutMs: sliceMs }),
          sliceMs,
          `co-host ${hostLabel(h.uid)}`
        )
      )
    );
    let final: string | undefined;
    let anyFailed = false;
    let hostLevel = false;
    for (const [i, res] of results.entries()) {
      if (res.status !== "rejected" || isAlreadyAllocated(res.reason)) continue;
      anyFailed = true;
      const label = hostLabel(hosts[i]!.uid);
      const transient = isTransientError(res.reason);
      const partnerText = (res.reason as { responseBody?: unknown }).responseBody;
      log.error(
        {
          coHost: label,
          coHostUid: hosts[i]!.uid,
          party,
          cantonErrorId: cantonErrorId(res.reason),
          transient,
          err: res.reason instanceof Error ? res.reason.message : String(res.reason),
          partnerText: typeof partnerText === "string" ? partnerText.slice(0, 300) : undefined,
        },
        "onboard/finalize: co-host allocate failed"
      );
      cvOutcome("host_error", label);
      svc.metrics?.recordRelayError("onboard/finalize:co-host-allocate", "server");
      if (!transient) final ??= label;
      hostLevel ||= isHostLevelFailure(res.reason);
    }
    if (anyFailed) {
      // Only a failure that says the HOST is unhealthy feeds the breaker; a 400
      // or 409 judges the request and must not let anyone switch co-validation off.
      if (hostLevel) countHostFailure(log, party);
      if (final !== undefined) throw new CovalidationHostError(final);
      throw new CovalidationPendingError("a co-host did not answer in time");
    }
  };

  /** One host-level failure for the breaker; logs and counts when it opens. */
  const countHostFailure = (log: FastifyBaseLogger, party: string): void => {
    if (coHostBreaker.recordFailure()) {
      log.error({ party }, "covalidation: 3 co-host failures in a row, co-validation is not offered for 10 minutes");
      cvOutcome("breaker_open");
    }
  };

  /** Our participant. When it already holds the fully authorized party (a
   *  retry), the staged party id is the answer: it is never read from text. */
  const allocateOnNode2 = async (
    allocation: Parameters<WalletRelayServices["client"]["allocateExternalParty"]>[0],
    stagedParty: string,
    sliceMs: number,
    charge: { node2Allocated: boolean },
    budgetEnd: number,
    lookMs: number
  ): Promise<{ partyId: string; fresh: boolean }> => {
    try {
      const out = await withinSlice(svc.client.allocateExternalParty(allocation), sliceMs, "our participant");
      charge.node2Allocated = true;
      return { ...out, fresh: true };
    } catch (err) {
      if (isAlreadyAllocated(err)) {
        // Ours from an earlier finalize here: the retry's usual case.
        if (charge.node2Allocated) return { partyId: stagedParty, fresh: false };
        // Never allocated by us: it must turn up as local on our participant within a
        // short look (a lost answer, a restart), or it lives elsewhere.
        const seen = await settleLook(stagedParty, Math.min(lookMs, budgetEnd - Date.now()));
        if (seen === "local") return { partyId: stagedParty, fresh: false };
        // Never a final answer from a failed read.
        if (seen === "error") throw new CovalidationPendingError("could not read the party on our participant");
        throw new PartyHostedElsewhereError(stagedParty);
      }
      if (isTransientError(err)) {
        cvOutcome("node2_error");
        throw err instanceof CovalidationPendingError ? err : new CovalidationPendingError("our participant failed transiently");
      }
      cvOutcome("node2_error");
      throw err;
    }
  };

  /** One read of the party on our participant. "error": the read failed or timed
   *  out, which says nothing about the party. "absent": not listed (Canton may not
   *  list known non-local parties at all, so that can mean either). */
  type PartyLook = "local" | "nonlocal" | "absent" | "error";
  const lookParty = async (party: string, ms: number): Promise<PartyLook> => {
    if (ms <= 0) return "error";
    try {
      const d = await withinSlice(svc.client.getPartyDetails(party), Math.min(ACTIVATION_GET_TIMEOUT_MS, ms), "party look");
      return d === undefined ? "absent" : d.isLocal === true ? "local" : "nonlocal";
    } catch {
      return "error";
    }
  };

  /** Look until the party is local or `ms` is up. Returns the last answer; "error"
   *  only when no read ever succeeded, so a failing read never reads as "elsewhere". */
  const settleLook = async (party: string, ms: number): Promise<PartyLook> => {
    const deadline = Date.now() + Math.max(0, ms);
    let last: PartyLook = "error";
    for (;;) {
      const seen = await lookParty(party, deadline - Date.now());
      if (seen === "local") return seen;
      if (seen !== "error") last = seen;
      if (Date.now() + 500 > deadline) return last;
      await new Promise((res) => setTimeout(res, 500));
    }
  };

  /** A co-validated party hosts on three participants and is local on ours only
   *  once all have consented, so wait until our participant says so. */
  const awaitActivation = async (
    party: string,
    timeoutMs: number,
    pollMs: number,
    budgetEnd: number,
    log: FastifyBaseLogger,
    countBreaker: boolean
  ): Promise<void> => {
    const deadline = Math.min(Date.now() + timeoutMs, budgetEnd);
    let lastErr: unknown;
    for (;;) {
      try {
        const look = Math.min(ACTIVATION_GET_TIMEOUT_MS, deadline - Date.now());
        if (look > 0 && (await withinSlice(svc.client.getPartyDetails(party), look, "activation look"))?.isLocal === true) return;
      } catch (e) {
        // A failed or slow look is not "inactive": keep trying until the deadline.
        lastErr = e;
      }
      if (Date.now() + pollMs > deadline) {
        log.error(
          {
            party,
            hosts: svc.covalidation?.hosts.map((h) => hostLabel(h.uid)),
            timeoutMs,
            lastErr: lastErr instanceof Error ? lastErr.message : lastErr === undefined ? undefined : String(lastErr),
          },
          "onboard/finalize: co-validated party not active in time"
        );
        cvOutcome("activation_timeout");
        // A party that never activates is a host-level failure, but only when OUR allocate
        // was fresh in this finalize; otherwise it may live somewhere we do not control.
        if (countBreaker) countHostFailure(log, party);
        throw new CovalidationPendingError(`party ${party} not active on our participant after ${timeoutMs} ms`);
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
  };

  // ── Onboard: is this party active on our participant? ──
  // Lets a wallet that lost the answer to a finalize find out whether its
  // onboarding finished. Read-only; the party is public ledger data.
  app.get<{ Querystring: { party?: string } }>("/v1/wallet/onboard/status", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!onboardAllowed(req, reply, "onboard/status", ipCap(req, 120))) return;
    const party = req.query?.party;
    if (typeof party !== "string" || !/^[^:\s]+::1220[0-9a-f]{64}$/.test(party)) {
      return reply.code(400).send({ error: "party required/malformed" });
    }
    try {
      const d = await svc.client.getPartyDetails(party);
      return reply.send({ party, active: d?.isLocal === true });
    } catch (err) {
      return relayError(reply, "onboard/status", err);
    }
  });

  // ── Onboard: generate the topology for a new external party ──
  app.post<{
    Body: {
      publicKey: { format: string; keyData: string; keySpec: string };
      partyHint: string;
      /** What the wallet understands; `covalidation-v1:<hash of the host set>` = the 3-host form. */
      capabilities?: unknown;
    };
  }>("/v1/wallet/onboard/prepare", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!onboardAllowed(req, reply, "onboard/prepare", onboardIpCap(req))) return;
    const { publicKey, partyHint, capabilities } = req.body ?? ({} as never);
    if (!publicKey?.keyData || !partyHint) {
      return reply.code(400).send({ error: "publicKey and partyHint required" });
    }
    // Co-validated hosting only for a wallet that says it can check it.
    // Only the wallet's own key format: the relay must be able to check its signature
    // before it spends anything on the co-hosts. Any other format gets the single host.
    const walletKey =
      publicKey.format === ED25519_WIRE_CONSTANTS.publicKeyFormat && publicKey.keySpec === ED25519_WIRE_CONSTANTS.keySpec;
    let covalidated =
      svc.covalidation !== undefined &&
      walletKey &&
      Array.isArray(capabilities) &&
      capabilities.includes(svc.covalidation.capability);
    if (covalidated && coHostBreaker.isOpen()) {
      // Co-hosts failed 3 times in a row: the normal single-host topology,
      // not an error. Bundles already staged keep finalizing.
      req.log.warn("onboard/prepare: co-host breaker open, offering the single-host topology");
      cvOutcome("breaker_open");
      covalidated = false;
    }
    try {
      const r = await svc.client.generateExternalPartyTopology({
        synchronizer: svc.synchronizerId,
        partyHint,
        publicKey,
        localParticipantObservationOnly: false,
        // Co-hosted: both participants confirm and either one is enough
        // (threshold 1). The wallet signs threshold 1 and refuses more.
        ...(covalidated && svc.covalidation
          ? {
              otherConfirmingParticipantUids: svc.covalidation.hosts.map((h) => h.uid),
              confirmationThreshold: svc.covalidation.threshold,
            }
          : svc.onboardCoHost
            ? { otherConfirmingParticipantUids: [svc.onboardCoHost.participantUid], confirmationThreshold: 1 }
            : { confirmationThreshold: 0 }),
        // Pinned so the wallet gets a topology format it can check: after a
        // protocol upgrade the participant's default moves the party's keys
        // to a field older wallets refuse to sign.
        ...(svc.onboardTopologyProtocolVersion !== undefined
          ? { protocolVersion: svc.onboardTopologyProtocolVersion }
          : {}),
      });
      // The relay just built this party for this key (the namespace IS the
      // key's fingerprint). Remember it for read proofs; trusted only once the
      // party is really allocated (finalize).
      svc.readProofGuard?.stageKey(r.partyId, Buffer.from(publicKey.keyData, "base64"));
      if (covalidated) {
        stagedBundles.stage(onboardingBundleKey(r.topologyTransactions), {
          party: r.partyId,
          publicKeyDer: Buffer.from(publicKey.keyData, "base64"),
          fingerprint: r.publicKeyFingerprint,
          multiHash: r.multiHash,
        });
      }
      return reply.send({
        party: r.partyId,
        publicKeyFingerprint: r.publicKeyFingerprint,
        onboardingTransactions: r.topologyTransactions,
        hashToSign: r.multiHash,
      });
    } catch (err) {
      return relayError(reply, "onboard/prepare", err);
    }
  });

  // ── Onboard: finalize with the agent's multiHash signature ──
  app.post<{
    Body: {
      onboardingTransactions: string[];
      multiHashSignatures: Array<{
        format: string;
        signature: string;
        signingAlgorithmSpec: string;
        signedBy: string;
      }>;
      /** true: the wallet verified the co-validated (3-host, threshold 2) topology. */
      covalidation?: unknown;
    };
  }>("/v1/wallet/onboard/finalize", async (req, reply) => {
    if (!authed(req, reply)) return;
    // BOUND IT. This route writes a topology transaction to the Global
    // Synchronizer under OUR participant and burns OUR sequencer traffic, and
    // the party it allocates is permanent. It is also reachable anonymously —
    // authed() is a no-op when CANTON_X402_AGENT_WALLET_KEY is unset, which is
    // how production runs, because an out-of-box agent has no key to present.
    // Every other mutating route in this file (submit/execute, pay/prepare,
    // faucet/claim, preapproval/self/commit) already carries a
    // limiter; these three did not, so the cheapest way to make us pay was the
    // one door with no lock on it.
    if (refusePaused(reply)) return;
    if (refuseRunner(req, reply)) return;
    const { onboardingTransactions, multiHashSignatures, covalidation: covalidationAsked } =
      req.body ?? ({} as never);
    const covalidated = covalidationAsked === true;
    // A retry of a bundle whose limits were already charged is not charged or
    // limited again (the wallet retries a pending finalize); everything else
    // is limited as before.
    const stagedKey =
      covalidated && Array.isArray(onboardingTransactions) && onboardingTransactions.every((t) => typeof t === "string")
        ? onboardingBundleKey(onboardingTransactions)
        : undefined;
    const staged = stagedKey !== undefined ? stagedBundles.get(stagedKey) : undefined;
    const priorCharge = staged !== undefined ? partyCharges.get(staged.party) : undefined;
    // EVERY finalize passes a per-IP minute limit. The first of a party the usual one;
    // a retry of a paid party a limit sized for one wallet (it skips only the daily spend).
    if (
      !(priorCharge !== undefined
        ? onboardAllowed(req, reply, "onboard/finalize-retry", ipCap(req, FINALIZE_RETRY_PER_IP_PER_MIN))
        : onboardAllowed(req, reply, "onboard/finalize", onboardIpCap(req)))
    ) {
      return;
    }
    // The shape is checked before anything is charged: a body that fails here
    // must not hold a budget slot, and one that passes reaches the participant.
    const isObject = (x: unknown): boolean => typeof x === "object" && x !== null && !Array.isArray(x);
    if (
      !Array.isArray(onboardingTransactions) ||
      onboardingTransactions.length === 0 ||
      !onboardingTransactions.every((t) => typeof t === "string" && t.length > 0) ||
      !Array.isArray(multiHashSignatures) ||
      multiHashSignatures.length === 0 ||
      !multiHashSignatures.every(isObject)
    ) {
      return reply
        .code(400)
        .send({ error: "onboardingTransactions and multiHashSignatures required" });
    }
    // The wallet signed a co-validated topology but this relay no longer (or
    // not yet) runs co-validation, e.g. prepare came before a switch-off:
    // allocating on our participant alone would leave a party that never
    // activates. Nothing is allocated or charged.
    if (covalidated && !svc.covalidation) {
      cvOutcome("disabled");
      return reply.code(409).send({ error: "covalidation_disabled" });
    }
    // Only a bundle this relay built for co-validation goes to the co-hosts:
    // they would otherwise allocate whatever any caller sends.
    if (covalidated && staged === undefined) {
      cvOutcome("unknown_bundle");
      return reply.code(409).send({ error: "covalidation_unknown_bundle" });
    }
    // One finalize in flight per party: another answers pending at once, with no
    // round, no attempt counted and no charge.
    if (staged !== undefined && inFlight.has(staged.party)) {
      return reply
        .code(503)
        .header("Retry-After", String(COVALIDATION_RETRY_AFTER_S))
        .send({ error: "covalidation_pending" });
    }
    // The signature must be the wallet's own, over exactly the bundle prepared.
    // Checked before any charge or partner call: an anonymous caller cannot make
    // us spend, or trip the co-host breaker, with a bundle it did not sign.
    let canonicalSignatures: typeof multiHashSignatures = multiHashSignatures;
    if (staged !== undefined) {
      const sig = verifyStagedSignature(staged, multiHashSignatures);
      if (sig === undefined) {
        // Only signatures that do not check out are counted per bundle: that costs
        // us a verify and nothing else, and honest retries are bounded elsewhere.
        if (++staged.attempts > STAGED_BUNDLE_MAX_ATTEMPTS) {
          return reply.code(429).header("Retry-After", "60").send({ error: "covalidation_retry_limit" });
        }
        return reply.code(400).send({ error: "invalid_signature" });
      }
      canonicalSignatures = [sig];
    }
    // THE LINE PAST WHICH WE SPEND. Everything above is cheap and refusable;
    // below, a permanent party exists and our traffic is gone. A PARTY pays
    // once: its retries and re-prepares ride on the first charge.
    // Charged once per party; the lookup and the charge are one synchronous step, so two
    // finalizes of a party racing never both pay.
    let refund: (o: { minute: boolean }) => void;
    let charge: { node2Allocated: boolean };
    let partyEntry: PartyCharge | undefined;
    if (staged !== undefined) {
      const c = partyCharges.chargeOnce(staged.party, () => onboardSpendAllowed(req, reply));
      if (!c) return;
      refund = c.entry.refund;
      charge = c.entry;
      partyEntry = c.entry;
    } else {
      const own = onboardSpendAllowed(req, reply);
      if (!own) return;
      refund = own;
      charge = { node2Allocated: false };
    }
    // `contacted` is set just before a participant is called, `written` once
    // the first one has allocated: from then on nothing charged above comes
    // back.
    let contacted = false;
    let written = false;
    // A round to the partners was sent: its cost is spent, nothing comes back.
    let roundUsed = false;
    if (staged !== undefined) inFlight.add(staged.party);
    const budgetEnd = Date.now() + (svc.covalidation?.totalBudgetMs ?? COVALIDATION_TOTAL_BUDGET_MS);
    /** A call's time: its own default, or what is left of the whole finalize. */
    const slice = (own: number, what: string): number => {
      const left = budgetEnd - Date.now();
      if (left <= 0) throw new CovalidationPendingError(`${what}: the finalize budget is spent`);
      return Math.min(own, left);
    };
    try {
      const allocation = {
        synchronizer: svc.synchronizerId,
        identityProviderId: "",
        onboardingTransactions: onboardingTransactions.map((t) => ({
          transaction: t,
        })),
        multiHashSignatures: canonicalSignatures,
      };
      let r: { partyId: string };
      if (covalidated && svc.covalidation) {
        const cv = svc.covalidation;
        const sliceMs = cv.allocateTimeoutMs ?? COVALIDATION_ALLOCATE_TIMEOUT_MS;
        const stagedParty = staged!.party; // covalidated + not staged was answered above
        const lookSlice = slice(ACTIVATION_GET_TIMEOUT_MS, "party look");
        const activate = (countBreaker: boolean) =>
          awaitActivation(stagedParty, cv.activationTimeoutMs, cv.activationPollMs ?? ACTIVATION_POLL_MS, budgetEnd, req.log, countBreaker);
        // OUR participant first, before any round to the partners: a party it already
        // has local needs no partner call, one it cannot read leaves nothing to decide.
        const seen = await lookParty(stagedParty, lookSlice);
        if (seen === "error") throw new CovalidationPendingError("could not read the party on our participant");
        if (seen === "local") {
          r = { partyId: stagedParty };
          written = true;
        } else if (seen === "nonlocal") {
          // Ours and still activating: wait for it, no round. A restart forgets that we
          // allocated it, so a party we have no record of gets the same wait; only one
          // still not local after it lives on another participant.
          r = { partyId: stagedParty };
          if (charge.node2Allocated) {
            written = true;
            await activate(false);
          } else {
            try {
              await activate(false);
            } catch (e) {
              if (e instanceof CovalidationPendingError) throw new PartyHostedElsewhereError(stagedParty);
              throw e;
            }
            written = true;
          }
        } else {
          // Not listed: a round to the partners. Its own party spacing and hour cap first,
          // then the global budget (with room kept for trusted callers).
          const denied = checkPartyRound(partyEntry!, Date.now(), cv.partyRoundsPerHour, cv.roundSpacingMs);
          if (denied) throw new RoundDeniedError(denied);
          if (!roundBudget.take(isTrusted(req))) throw new CovalidationPendingError("co-host rounds budget for this minute is spent");
          recordPartyRound(partyEntry!, Date.now());
          roundUsed = true;
          // Every co-host first, all must accept: if one refuses, nothing is done on our
          // participant (`written` stays false: a proposal on a co-host is not a party).
          // The co-hosts' own identity provider is named, no user.
          contacted = true;
          await allocateOnCovalidators(cv.hosts, allocation, slice(sliceMs, "co-hosts"), req.log, stagedParty);
          const ownSlice = slice(sliceMs, "our participant"); // before the call is made
          const own = await allocateOnNode2(allocation, stagedParty, ownSlice, charge, budgetEnd, cv.partyLookMs ?? PARTY_LOOK_MS);
          r = { partyId: own.partyId };
          if (r.partyId !== stagedParty) {
            throw new Error(`our participant allocated ${r.partyId}, not the prepared ${stagedParty}`);
          }
          written = true;
          await activate(own.fresh);
          coHostBreaker.recordSuccess(); // the whole co-validated onboarding worked
        }
      } else {
        // A co-hosted party needs each hosting participant's own consent, so it
        // is allocated on both; it becomes active only once both have. The
        // co-host goes first: if it refuses, nothing was done on the primary.
        if (svc.onboardCoHost) {
          contacted = true;
          await allocateOrPending(() => svc.onboardCoHost!.client.allocateExternalParty(allocation));
          written = true;
        }
        contacted = true;
        r = await allocateOrPending(() => svc.client.allocateExternalParty(allocation));
        written = true;
      }
      if (!covalidated && svc.onboardCoHost && svc.onboardCoHost.grantPartyRights !== false) {
        // The co-host learns that the party is active from the synchronizer, on
        // its own clock, so the first grant can come too early: retry briefly.
        // Still not fatal — the wallet works through the primary — but a party
        // left without our rights on the co-host breaks the day the co-host
        // becomes the primary, so it is counted and logged as an error.
        const coHost = svc.onboardCoHost;
        const gap = coHost.grantRetryMs ?? 1_000;
        let granted = false;
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3 && !granted; attempt++) {
          if (attempt > 0) await new Promise((res) => setTimeout(res, gap * attempt));
          try {
            await coHost.client.grantUserRights(coHost.userId, r.partyId);
            granted = true;
          } catch (grantErr) {
            lastErr = grantErr;
          }
        }
        if (!granted) {
          svc.metrics?.recordRelayError("onboard/finalize:co-host-rights", "server");
          req.log.error(
            { err: lastErr, party: r.partyId },
            "onboard/finalize: grantUserRights on the co-host failed after retries — " +
              "grant it before the co-host becomes the primary"
          );
        }
      }
      // Let the relay user PREPARE interactive submissions for this external
      // party. Execute still needs the agent's own signature, so this is NOT
      // custody (standard CIP-0103 hosting; m2m user has ParticipantAdmin).
      // Best-effort: the relay user has ParticipantAdmin and can PREPARE
      // interactive submissions for this external party WITHOUT a per-party
      // CanActAs grant (existing agents already pay via that path). Newer Canton
      // rejects a CanActAs grant on an EXTERNAL party (HTTP 400); that must NOT
      // abort onboarding, since the party is already allocated and usable.
      if (svc.grantPartyRights !== false) {
        try {
          if (covalidated) {
            const grantSlice = slice(svc.covalidation?.allocateTimeoutMs ?? COVALIDATION_ALLOCATE_TIMEOUT_MS, "rights grant");
            await withinSlice(svc.client.grantUserRights(svc.userId, r.partyId), grantSlice, "rights grant");
          } else {
            await svc.client.grantUserRights(svc.userId, r.partyId);
          }
        } catch (grantErr) {
          // Out of time: answer so the wallet retries (the grant is idempotent).
          if (grantErr instanceof CovalidationPendingError) throw grantErr;
          req.log.warn(
            { err: grantErr, party: r.partyId },
            "onboard/finalize: grantUserRights failed (non-fatal; relay user has ParticipantAdmin)"
          );
        }
      }
      // A NEW WALLET STARTS FUNDED. The grant is reserved here, before the
      // answer (the caller's faucet caps, then party-once + daily budget +
      // lifetime cap in one statement), so "scheduled" is only ever said
      // about a grant that will be paid; the transfer itself runs in the
      // background, because the party is seconds old and may need a few
      // retries before the synchronizer knows it. A refusal or a store error
      // is logged and never fails the onboarding: the wallet itself was
      // created.
      svc.readProofGuard?.seedKey(r.partyId);
      let grant = false;
      // A caller that already hung up (its own timeout) never sees the answer:
      // do not spend a grant on a wallet it has dropped.
      const clientGone = req.raw.socket?.destroyed === true || reply.raw.destroyed === true;
      if (clientGone) req.log.warn({ party: r.partyId }, "onboard/finalize: caller gone, no starter grant reserved");
      if (faucetCfg?.onOnboard === true && faucetSvc !== undefined && !clientGone) {
        const party = r.partyId;
        try {
          const reason = starterGrantCapped(req) ?? (await reserveFaucetGrant(party, req.ip));
          if (reason === "ok") {
            chargeStarterGrant(req);
            grant = true;
            void payReservedFaucetGrant(party, req.ip, req.log, STARTER_GRANT_PROPAGATION_RETRIES).then(
              (out) => {
                if (out.kind === "failed") {
                  req.log.warn({ party, err: out.err }, "starter grant failed");
                }
              }
            );
          } else {
            req.log.warn({ party, reason }, "starter grant refused");
          }
        } catch (err) {
          req.log.warn(
            { err: err instanceof Error ? err.message : String(err), party },
            "starter grant: faucet store error (nothing reserved, nothing paid)"
          );
        }
      }
      // The bundle is spent only now, with the answer: a failure after
      // activation (a rights grant that timed out) must leave the retry working.
      if (stagedKey !== undefined) stagedBundles.remove(stagedKey);
      if (staged !== undefined) partyCharges.delete(staged.party);
      if (covalidated) cvOutcome("ok");
      return reply.send({
        party: r.partyId,
        ...(covalidated ? { covalidation: true } : {}),
        ...(grant
          ? { starterGrant: { status: "scheduled", amountCc: faucetCfg!.amountCc } }
          : {}),
      });
    } catch (err) {
      // Failed before anything was written. The day's slots go back, within
      // the refund budget: a participant outage or a refused body must not
      // spend the day, and an allocation that did happen behind a timeout is
      // undercounted by at most that budget. The minute's slot goes back when
      // no participant was called or one refused (a 4xx), so junk does not
      // hold the minute shared with trusted callers, while retries against a
      // struggling participant stay paced.
      if (err instanceof CovalidationPendingError) {
        // Transient: the same finalize is safe to send again, and it is not
        // charged again (the staged bundle holds the first charge). No starter
        // grant has been reserved at this point.
        req.log.warn({ err: err.message, party: staged?.party }, "onboard/finalize: co-validated onboarding pending");
        cvOutcome("pending");
        return reply
          .code(503)
          .header("Retry-After", String(COVALIDATION_RETRY_AFTER_S))
          .send({ error: "covalidation_pending" });
      }
      if (err instanceof RoundDeniedError) {
        // This party's next round has to wait, or is over its hour's cap. Nothing was sent.
        cvOutcome("round_denied");
        return reply
          .code(err.denied.status)
          .header("Retry-After", String(err.denied.retryAfterS))
          .send({ error: err.denied.status === 429 ? "covalidation_retry_limit" : "covalidation_pending" });
      }
      if (err instanceof PartyHostedElsewhereError) {
        cvOutcome("party_hosted_elsewhere");
        req.log.warn({ party: staged?.party }, "onboard/finalize: our participant has this party but it is not local here");
        // Free only when no round was sent: after one, it would be a free replay.
        if (!roundUsed) {
          refund({ minute: true });
          if (staged !== undefined) partyCharges.delete(staged.party);
        }
        return reply.code(409).send({ error: "party_hosted_elsewhere" });
      }
      // Failed for good (not pending): the charge comes back when nothing was written.
      // A round that was sent is not given back (the charge record stays, so the next
      // send is not charged again either).
      if (!written && !roundUsed) {
        refund({ minute: !contacted || provesNothingCommitted(err) || err instanceof CovalidationHostError });
        if (staged !== undefined) partyCharges.delete(staged.party);
      }
      if (err instanceof CovalidationHostError) {
        return reply.code(502).send({ error: "covalidation_host_error", host: err.host });
      }
      return relayError(reply, "onboard/finalize", err);
    } finally {
      if (staged !== undefined) inFlight.delete(staged.party);
    }
  });

  // ── Submit: prepare an interactive submission (agent will sign the hash) ──
  app.post<{ Body: InteractivePrepareBody }>(
    "/v1/wallet/submit/prepare",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!onboardAllowed(req, reply, "submit/prepare", ipCap(req, svc.submitRateMaxPerKey ?? 60))) return;
      const body = req.body;
      if (!body?.commands?.length || !body?.actAs?.length) {
        return reply.code(400).send({ error: "commands and actAs required" });
      }
      if (!Array.isArray(body.actAs) || body.actAs.some((p) => typeof p !== "string" || p.length > MAX_PARTY_CHARS)) {
        return reply.code(400).send({ error: "actAs must be a list of party ids" });
      }
      // WHAT we will build, not just for whom.
      //
      // This route is reachable without a credential, on purpose: it is how the
      // published agent wallet works with no signup. But open onboarding was
      // never meant to mean "build me any transaction you like" — `commands`
      // used to be forwarded verbatim, so anyone could point our participant at
      // arbitrary DAML and make it do unbounded work at our expense.
      //
      // Nobody could move someone else's funds that way: execute checks the
      // party's signature against topology, and the faucet has its own secret.
      // So this is resource abuse, not theft — which is why the answer is a
      // narrow allowlist rather than shutting the relay.
      const denied = deniedChoice(
        body.commands,
        svc.walletSubmitChoices,
        svc.walletSubmitCreateTemplates ?? []
      );
      if (denied !== undefined) {
        req.log.warn(
          { denied: denied.slice(0, MAX_PARTY_CHARS), actAs: body.actAs.slice(0, 3), actAsCount: body.actAs.length },
          "wallet relay: refused submit/prepare for a choice outside the allowlist"
        );
        return reply.code(400).send({
          error: "choice_not_allowed",
          detail:
            `this relay prepares only: ${svc.walletSubmitChoices.join(", ")}. ` +
            `Refused: ${denied}`,
        });
      }
      try {
        // Prepare where the (first) acting party is hosted, as our user there.
        const ledger = await ledgerFor(body.actAs[0]!);
        const r = await ledger.client.interactiveSubmissionPrepare({
          ...body,
          // The agent cannot know the participant user; the relay acts as the
          // hosting user (which holds CanActAs on the agent party).
          userId: ledger.userId,
          synchronizerId: body.synchronizerId || svc.synchronizerId,
          packageIdSelectionPreference: body.packageIdSelectionPreference ?? [],
          verboseHashing: body.verboseHashing ?? false,
        });
        return reply.send({
          preparedTransaction: r.preparedTransaction,
          hash: r.preparedTransactionHash,
        });
      } catch (err) {
        return relayError(reply, "submit/prepare", err);
      }
    }
  );

  // ── Submit: execute with the agent's party signature ──
  app.post<{ Body: InteractiveExecuteBody }>(
    "/v1/wallet/submit/execute",
    { bodyLimit: RELAY_EXECUTE_BODY_LIMIT },
    async (req, reply) => {
      if (!authed(req, reply)) return;
      const body = req.body;
      if (!body?.preparedTransaction) {
        return reply.code(400).send({ error: "preparedTransaction required" });
      }
      const preparedTransaction = canonicalBase64(body.preparedTransaction);
      if (!preparedTransaction) {
        return reply.code(400).send({ error: "preparedTransaction must be base64" });
      }
      // Bound the submission BEFORE it happens — past this line we spend real
      // Global Synchronizer traffic on someone else's bytes.
      // The key must be a BOUNDED value. This one is read straight out of the
      // request body — an arbitrary caller string, as long as the body limit
      // allows — and went into the limiter's Map as a key, so a caller could
      // grow that Map by whatever it liked simply by varying the field. Keep
      // it only when it looks like a party; anything else shares one bucket.
      const claimedParty = body.partySignatures?.signatures?.[0]?.party;
      if (typeof claimedParty === "string" && claimedParty.length > MAX_PARTY_CHARS) {
        return reply.code(400).send({ error: "partySignatures party is malformed" });
      }
      const submitParty =
        typeof claimedParty === "string" && FAUCET_PARTY_RE.test(claimedParty)
          ? claimedParty
          : "unknown";
      // TWO keys, exactly like /settle, and for the same reason. The party is
      // caller-asserted: the shape check above stops junk from becoming a Map
      // key, but a well-formed party is trivial to mint, so a composite key
      // that CONTAINS it still hands the caller a fresh bucket per request and
      // the per-key cap bounds nothing. The IP key is the one a caller cannot
      // vary from a single host, so it is what actually holds; the party key
      // stays because it is what keeps one agent's traffic from spending
      // another's budget behind a shared NAT.
      const submitCap = svc.submitRateMaxPerKey ?? 60;
      const submitIpCap = ipCap(req, svc.submitRateMaxPerIp ?? submitCap * 4);
      const submitKeys: Array<{ key: string; max: number }> = [];
      if (submitCap > 0) {
        submitKeys.push({
          key: `submit:${submitParty}|${ipOrTrusted(req)}`,
          max: submitCap,
        });
      }
      if (submitIpCap > 0) {
        submitKeys.push({ key: `submit-ip:${clientIp(req)}`, max: submitIpCap });
      }
      if (penaltyBlocked(req, reply, "submit/execute")) return;
      const submitNow = Date.now();
      if (
        submitKeys.length > 0 &&
        !submitLimiter.allowKeys(submitKeys, submitNow, false)
      ) {
        // Strike only when the IP arm itself is exhausted (see
        // preapproval/self/commit): a per-party refusal is not host abuse.
        if (
          submitIpCap > 0 &&
          !submitLimiter.peek(`submit-ip:${clientIp(req)}`, submitNow, submitIpCap)
        ) {
          strikeAbuse(req);
        }
        req.log.warn(
          { party: submitParty, cap: submitCap },
          "submit/execute rate-limited"
        );
        return reply
          .code(429)
          .header("Retry-After", "60")
          .send({ error: "too many submissions" });
      }
      try {
        // Execute, and read the completion, on the participant hosting the
        // signing party: the offset and the completion stream are local to it.
        const ledger: { client: typeof svc.client; userId: string; id?: string } =
          submitParty !== "unknown" ? await ledgerFor(submitParty) : { client: svc.client, userId: svc.userId };
        // Breaker and global arm, here and not at admission: this is the line
        // past which the caller's bytes spend our traffic.
        const giveBack = submitSpend(req, reply, "submit/execute");
        if (!giveBack) return;
        // The same bytes may reach /settle as a payment. One record per signed
        // transaction across both routes: bytes whose payer was told nothing
        // moved stay dead, and a copy never runs beside one already in flight.
        const markMode = svc.settleDispatchMark ?? "off";
        let settleKey: string | null = null;
        if (svc.inlineSettles && svc.signerKeys) {
          const k = await relaySettleKey(preparedTransaction);
          let refusal: { status: number; error: string; detail: string } | null = null;
          if (k.kind === "unreadable") {
            refusal = { status: 400, error: "transaction_unreadable", detail: "this transaction could not be read; nothing was submitted" };
          } else if (k.kind === "key") {
            const [signer] = k.actAs;
            const bound =
              k.actAs.length === 1 && signer !== undefined && signer === submitParty &&
              body.hashingSchemeVersion === "HASHING_SCHEME_VERSION_V2"
                ? await signatureCovers(k.key, body.partySignatures, signer, svc.signerKeys, svc.rememberSignerKeys)
                : "mismatch";
            if (bound === "ok") settleKey = k.key;
            else if (bound === "keys_unavailable") {
              refusal = { status: 429, error: "signer_keys_unavailable", detail: "the signer's keys could not be read; nothing was submitted, retry later" };
            } else {
              refusal = { status: 400, error: "signature_mismatch", detail: "the signature does not cover this transaction as the relay reads it; nothing was submitted" };
            }
          }
          if (refusal && markMode === "enforce") {
            // Bytes that cost a decode and a hash keep the caller's own slot; an
            // outage of ours gives it back.
            giveBack(refusal.status === 429 ? undefined : "shared");
            req.log.warn({ party: submitParty, error: refusal.error }, "submit/execute refused before its settle record");
            if (refusal.status === 429) reply.header("Retry-After", "3");
            return reply.code(refusal.status).send({ error: refusal.error, detail: refusal.detail });
          }
        }
        if (settleKey && (await answerSettleRecord(req, reply, settleKey, markMode))) {
          giveBack();
          return reply;
        }
        // A recorded transfer gets an id only this relay knows: the completion
        // it reads, and /settle's resolve of its mark, are looked up by it.
        const submissionId = settleKey ? `relay-${randomUUID()}` : body.submissionId || randomUUID();
        let offset0: number;
        try {
          offset0 = (await ledger.client.getLedgerEnd()).offset;
        } catch (err) {
          giveBack();
          throw err;
        }
        let marked = false;
        if (settleKey && svc.inlineSettles && markMode !== "off") {
          const first = await svc.inlineSettles.recordDispatched(settleKey, {
            submissionId,
            beginExclusive: offset0,
            ...(ledger.id !== undefined ? { participant: ledger.id } : {}),
          });
          if (first !== true && markMode === "enforce") {
            giveBack();
            return first === "unrecorded" ? settleStoreUnavailable(req, reply) : stillInFlight(req, reply);
          }
          marked = first === true;
        }
        // The mark goes only when nothing can commit: a duplicate says an
        // earlier submission of these bytes did.
        const unmark = async (err: unknown): Promise<void> => {
          if (!marked || !settleKey) return;
          if ((err as { code?: unknown } | null)?.code !== "NOT_SENT" && !isFinalRejection(err)) return;
          await svc.inlineSettles?.clearDispatched(settleKey, submissionId).catch(() => undefined);
        };
        let r: Awaited<ReturnType<typeof ledger.client.interactiveSubmissionExecute>>;
        try {
          r = await ledger.client.interactiveSubmissionExecute({
            preparedTransaction,
            partySignatures: body.partySignatures,
            hashingSchemeVersion: body.hashingSchemeVersion,
            submissionId,
            ...(body.deduplicationPeriod !== undefined ? { deduplicationPeriod: body.deduplicationPeriod } : {}),
          });
        } catch (err) {
          noteSubmitFailure(err, giveBack, [submissionId, ...signingParties(body.partySignatures)]);
          await unmark(err);
          throw err;
        }
        // THE EXECUTE POST HAS RETURNED 200. The submission is accepted and will
        // be sequenced; /execute is async and normally answers `{}` with the
        // updateId arriving on the completion stream. Everything below READS the
        // outcome of something already in flight — it can classify that
        // submission, it can never unmake it.
        //
        // So a failure to read is not a failure to submit. pollCompletionUpdateId
        // gives up with INVALID_RESPONSE at its deadline and gets there on ANY failure
        // of the completion read (readCompletions turns a token-refresh 401, a
        // participant 5xx or a bridge 502/504 into an empty list). That escaped
        // into relayError as a 502 — a definite "your submission failed" — for a
        // transfer that then commits on-ledger. The caller (a `withdraw`, a
        // `claim`, a pay) reports failure and the operator runs it again, over
        // FRESH inputs: two transfers, one intended.
        //
        // The /settle twin of this bug is already fixed — see execute() in
        // canton/transfer-factory.ts, which this mirrors. SUBMISSION_FAILED keeps
        // its meaning in both: the completion ARRIVED carrying a non-zero status,
        // the participant refused it, nothing moved.
        let updateId = r.updateId;
        if (!updateId) {
          const party = body.partySignatures?.signatures?.[0]?.party;
          if (!party) {
            // Nothing to poll with, and the submission is already in flight. A
            // 200 carrying `{updateId: undefined}` would dress that unknown up
            // as a success the caller cannot verify.
            return outcomeUnknown(reply, "submit/execute", settleKey ? undefined : submissionId);
          }
          try {
            updateId = await ledger.client.pollCompletionUpdateId(
              ledger.userId,
              party,
              submissionId,
              offset0
            );
          } catch (err) {
            if ((err as { code?: unknown } | null)?.code === "SUBMISSION_FAILED") {
              await unmark(err);
              throw err;
            }
            req.log.error(
              { party, submissionId, err, completionWait: completionWaitOf(err) },
              "submit/execute: submission accepted but its completion could not be read; outcome UNKNOWN"
            );
            return outcomeUnknown(reply, "submit/execute", settleKey ? undefined : submissionId);
          }
        }
        if (settleKey && svc.inlineSettles && markMode !== "off") {
          await svc.inlineSettles.recordSettled(settleKey, updateId).catch((err: unknown) => {
            req.log.error({ err, updateId }, "submit/execute: committed, but its settle record could not be written");
          });
        }
        // Committed: the traffic was there. The breaker's rate arm counts it.
        submitBreaker.recordSuccess(Date.now());
        return reply.send({ updateId });
      } catch (err) {
        return relayError(reply, "submit/execute", err);
      }
    }
  );

  // ── Holdings: every instrument the party holds, via the HoldingV1 interface ──
  //
  // The primitive the registry-aware commands stand on. /balance answers
  // "how much Canton Coin" and nothing else, because it enumerates the Amulet
  // TEMPLATE; this answers "what does this party hold, per instrument", which
  // is the question balance/withdraw/merge need once a wallet can hold USDCx.
  //
  // Read-only, authed like the other wallet reads. `?admin=&id=` narrows to one
  // instrument; omitted, every instrument is listed. A registry admin that is
  // not configured is not an error here — reads are not gated on the registry
  // (there is nothing to route), only on what the ledger says the party owns.
  //
  // `?slice=1` reads the party's holdings bounded, instead of refusing a party
  // with more holdings than the participant lists in one read; the answer then
  // carries `complete`, false when what came back may be only part of the
  // holdings asked for. The read is narrowed to that class (readHoldingsSlice):
  // `complete` on `?admin=&id=` is about THAT instrument, not about whether the
  // wallet as a whole fits in one read. A caller that sends no `slice` keeps
  // the exact old contract (full list or 413), so an older wallet never
  // mistakes a prefix for its balance.
  //
  // `?class=registry` (no admin/id) lists every instrument except Canton Coin —
  // the registry tokens — and with `slice=1` its `complete` is about them alone,
  // so a wallet full of Canton Coin dust can still list its tokens in full. A
  // relay that predates it ignores the parameter and lists everything; callers
  // skip the Canton Coin rows themselves either way.
  app.get<{
    Params: { party: string };
    Querystring: { admin?: string; id?: string; slice?: string; class?: string };
  }>(
    "/v1/wallet/:party/holdings",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!readAllowed(req, reply, "holdings")) return;
      if (!(await readProven(req, reply))) return;
      const party = req.params.party;
      const { admin, id } = req.query;
      if ((admin && !id) || (!admin && id)) {
        return reply.code(400).send({ error: "admin and id must be given together" });
      }
      const registryOnly = req.query.class === "registry";
      if (req.query.class !== undefined && !registryOnly) {
        return reply.code(400).send({ error: "class must be 'registry' when given" });
      }
      if (registryOnly && admin) {
        return reply
          .code(400)
          .send({ error: "class=registry lists every registry token; it takes no admin/id" });
      }
      const slice = req.query.slice === "1";
      try {
        const instrument = admin && id ? { admin, id } : undefined;
        const { rows, complete } = slice
          ? await readHoldingsSlice(party, instrument, registryOnly)
          : { rows: await readHoldingsV1(party, instrument, registryOnly), complete: true };
        // Group per instrument so a caller sees totals without summing strings.
        const byInstrument = new Map<
          string,
          { admin: string; id: string; holdings: typeof rows }
        >();
        for (const h of rows) {
          const key = `${h.admin}|${h.id}`;
          const g = byInstrument.get(key) ?? { admin: h.admin, id: h.id, holdings: [] };
          g.holdings.push(h);
          byInstrument.set(key, g);
        }
        return reply.send({
          party,
          instruments: [...byInstrument.values()].map((g) => ({
            admin: g.admin,
            id: g.id,
            // Exact BigInt sum of the ledger Decimals, not a float.
            total: sumLedgerDecimals(g.holdings.map((h) => h.amount)),
            holdings: g.holdings.map((h) => ({
              cid: h.cid,
              amount: h.amount,
              locked: h.locked,
            })),
          })),
          ...(slice ? { complete } : {}),
        });
      } catch (err) {
        return relayError(reply, "holdings", err, party);
      }
    }
  );

  // ── Balance: sum the party's Amulet (CC) holdings ──
  app.get<{ Params: { party: string } }>(
    "/v1/wallet/:party/balance",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!readAllowed(req, reply, "balance")) return;
      if (!(await readProven(req, reply))) return;
      const party = req.params.party;
      try {
        // Scope to the Amulet TEMPLATE — NOT a WildcardFilter. The loop below
        // only counts `Splice.Amulet:Amulet` contracts anyway, but a wildcard
        // pulls the party's WHOLE ACS first, so a party with >200 total
        // contracts trips Canton's /v2/state/active-contracts element cap
        // (JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED) and this route 502s —
        // breaking `claim` (final balance display) AND `pay` (tx.ts selects
        // inputHoldingCids from these holdings). Same class as the /pending fix.
        const events = await (await ledgerFor(party)).client.queryActiveContracts({
          filtersByParty: {
            [party]: {
              cumulative: [
                {
                  identifierFilter: {
                    TemplateFilter: {
                      value: {
                        templateId: "#splice-amulet:Splice.Amulet:Amulet",
                        includeCreatedEventBlob: false,
                      },
                    },
                  },
                },
              ],
            },
          },
        });
        let amulet = 0;
        let cc = 0;
        const holdings: Array<{ cid: string; amount: string }> = [];
        for (const e of events) {
          if (AMULET_RE.test(e.templateId ?? "")) {
            amulet++;
            const amt = (e.createArgument as { amount?: { initialAmount?: string } })
              ?.amount?.initialAmount;
            if (amt) {
              cc += Number(amt);
              holdings.push({ cid: e.contractId, amount: amt });
            }
          }
        }
        return reply.send({ party, amulet, cc: cc.toFixed(10), holdings });
      } catch (err) {
        // The element cap bounds RESULT size, so a party holding more amulets
        // than the participant's JSON-API limit cannot be enumerated even with
        // the template-scoped filter above: relayError answers that 413
        // holdings_exceed_node_limit, for this route and every other.
        return relayError(reply, "balance", err, party);
      }
    }
  );

  // ── Scan registry proxy (the agent has no Scan access) ──
  // These raw-fetch registry/DSO resolves bypass ScanClient, so they carry
  // their OWN bounded retry + SV failover. The public SV Scan sheds load with
  // transient 503s; without this a single upstream 503 surfaced as a relay 502
  // and failed the agent's onboard/claim (dev-reported). All are idempotent
  // reads, so retry + failover are safe. `base + path` per attempt; a real
  // non-2xx (404/400) is returned immediately for the caller to handle.
  const scanBases = (): string[] =>
    [
      svc.scanUrl.replace(/\/$/, ""),
      ...(svc.scanFallbackUrls ?? []).map((u) => u.replace(/\/$/, "")),
    ].filter((u, i, a) => u && a.indexOf(u) === i);
  //
  // `priority` is the read's class in the shared outbound Scan budget
  // (scan-budget.ts). True — the default — is the payment path and our own
  // work: counted, never refused, retried as below. False is a relay read an
  // anonymous caller asked for: every attempt must be admitted by the budget,
  // and a 429 ends it at once, with no retry and no failover. A 429 is DA
  // saying our one egress address is over its budget; eight more attempts per
  // read were the multiplier that let a few IPs exhaust it for /settle too.
  const scanFetchRetry = async (
    path: string,
    init: RequestInit,
    priority = true
  ): Promise<Response> => {
    const budget = svc.scanBudget;
    let lastErr: unknown;
    let lastRes: Response | undefined;
    for (const base of scanBases()) {
      for (let attempt = 0; ; attempt++) {
        const url = `${base}${path}`;
        const refused = budget?.admit(priority, Date.now(), url);
        if (refused) throw refused;
        let res: Response | undefined;
        try {
          res = await fetch(url, init);
        } catch (err) {
          lastErr = err; // network/transport fault — transient
        }
        if (res?.ok) return res;
        if (res?.status === 429 && budget?.enabled && budget.isScan(url)) {
          const refusal = budget.noteRateLimited(Date.now(), url);
          if (!priority) {
            await res.body?.cancel().catch(() => undefined);
            throw refusal;
          }
        }
        const transient = !res || res.status === 429 || res.status >= 500;
        if (res) lastRes = res;
        if (transient && attempt < 3) {
          await new Promise((r) =>
            setTimeout(r, 400 * 2 ** attempt + Math.floor(Math.random() * 150))
          );
          continue;
        }
        if (!transient && res) return res; // real non-2xx → caller decides
        break; // transient exhausted on this base → next SV (if any)
      }
    }
    if (lastRes) return lastRes; // let the caller's !r.ok throw the upstream status
    throw lastErr ?? new Error("scan fetch failed");
  };
  let dsoCache: string | undefined;
  const getDso = async (): Promise<string> => {
    if (dsoCache) return dsoCache;
    const r = await scanFetchRetry("/api/scan/v0/dso-party-id", {
      headers: { Accept: "application/json" },
    });
    if (!r.ok) throw new Error(`dso-party-id HTTP ${r.status}`);
    dsoCache = ((await r.json()) as { dso_party_id: string }).dso_party_id;
    return dsoCache;
  };

  // ── SV Scan ACS-snapshot holdings enumeration (whale-wallet path) ──
  // The participant's /v2/state/active-contracts caps result size, so a party
  // holding more amulets than that cap cannot be enumerated through the ledger at
  // all (balance → 413 holdings_exceed_node_limit). The PUBLIC SV Scan serves the
  // same holdings from a paginated ACS snapshot with NO node cap, so the merge
  // path reads them from there instead. All reads go through scanFetchRetry (multi
  // -SV failover); paths carry the FULL `/api/scan/v0/...` prefix (scanFetchRetry
  // composes `${base}${path}` and the base has no /api/scan suffix — same as the
  // registry/DSO resolves above).

  // Discover the CURRENT migration id. Older migrations keep serving STALE
  // snapshots forever, so "the first migration that answers" is wrong — we probe
  // a descending range, keep every migration that returns a snapshot, and pick the
  // one with the LATEST record_time (that is the live migration). Cached in-process
  // for MIGRATION_ID_TTL_MS (the migration id changes at most a few times a year).
  const MIGRATION_ID_PROBE_MAX = 9; // probe 9..0 descending
  const MIGRATION_ID_TTL_MS = 3_600_000; // ~1h
  let migrationIdCache: { migrationId: number; recordTime: string; at: number } | undefined;
  const snapshotBefore = (): string => new Date().toISOString();
  /** Read the snapshot record_time for a specific migration id, or null when that
   *  migration has no snapshot before `before` (non-2xx after the bounded retries).
   *  A best-effort read the budget refused or Scan 429'd THROWS: "we did not get
   *  to ask" must never read as "this migration has no snapshot", or the walk
   *  settles on an older migration and caches its stale snapshot for an hour. */
  const snapshotTimestampFor = async (
    migrationId: number,
    before: string,
    priority: boolean
  ): Promise<string | null> => {
    const r = await scanFetchRetry(
      `/api/scan/v0/state/acs/snapshot-timestamp?before=${encodeURIComponent(before)}` +
        `&migration_id=${migrationId}`,
      { headers: { Accept: "application/json" } },
      priority
    );
    if (!r.ok) return null;
    const j = (await r.json()) as { record_time?: string };
    return typeof j.record_time === "string" ? j.record_time : null;
  };
  /** Gap between the requests of one best-effort multi-request read. Without
   *  it the probe walk and the page loop trip DA's two-request burst by
   *  themselves (unpaced sequential reads did exactly that to the attribution
   *  worker, e33dc0e), and a best-effort read is not retried. Priority reads
   *  keep their old pace and their retries. */
  const scanPace = async (priority: boolean): Promise<void> => {
    const ms = priority ? 0 : (svc.scanBudget?.paceMs ?? 0);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };
  /** The live migration id + its snapshot record_time, cached ~1h. Picks the
   *  probed migration with the LATEST record_time (not merely the first present). */
  const discoverMigration = async (
    priority: boolean
  ): Promise<{
    migrationId: number;
    recordTime: string;
  }> => {
    const now = Date.now();
    if (migrationIdCache && now - migrationIdCache.at < MIGRATION_ID_TTL_MS) {
      return {
        migrationId: migrationIdCache.migrationId,
        recordTime: migrationIdCache.recordTime,
      };
    }
    const before = snapshotBefore();
    let best: { migrationId: number; recordTime: string } | undefined;
    for (let mid = MIGRATION_ID_PROBE_MAX; mid >= 0; mid--) {
      if (mid < MIGRATION_ID_PROBE_MAX) await scanPace(priority);
      const recordTime = await snapshotTimestampFor(mid, before, priority);
      if (recordTime === null) continue;
      // Latest record_time wins — string compare is correct for ISO-8601 UTC.
      if (!best || recordTime > best.recordTime) best = { migrationId: mid, recordTime };
    }
    if (!best) throw new Error("no SV Scan ACS snapshot found for any migration id");
    migrationIdCache = { ...best, at: now };
    return best;
  };

  // ── Balance via the SV Scan ACS snapshot (paginated, no node cap) ──
  //   Whale path for `canton-agent-wallet merge`: enumerate a party's Amulet
  //   holdings from the PUBLIC snapshot when /balance 413s. The snapshot LAGS by
  //   hours; that is fine for merge (an idle wallet's amulets don't move and each
  //   cid is consumed at most once), so `recordTime` is surfaced for callers.
  const HOLDINGS_SCAN_PAGE_SIZE = 500;
  const HOLDINGS_SCAN_MAX_PAGES = 40; // bound the work: 40 * 500 = 20k amulets
  // Up to 40 Scan fetches a call, for any party the caller names: its own caps
  // inside the Scan tier. A wallet calls it once per merge run. The global cap
  // takes 20 IPs held at their own cap to exhaust, and bounds the worst case
  // at 4000 Scan pages a minute, far past the burst DA allows our one address
  // (about two rapid requests, e33dc0e). So for a caller without a trusted key
  // every page is also a best-effort read of the shared Scan budget.
  const HOLDINGS_SCAN_MAX_PER_IP = 5;
  const HOLDINGS_SCAN_MAX_GLOBAL = 100;
  app.get<{ Params: { party: string } }>(
    "/v1/wallet/:party/holdings-scan",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (
        !readAllowed(req, reply, "holdings-scan", "scan", {
          key: "holdings-scan",
          maxPerIp: HOLDINGS_SCAN_MAX_PER_IP,
          maxGlobal: HOLDINGS_SCAN_MAX_GLOBAL,
        })
      ) {
        return;
      }
      if (!(await readProven(req, reply))) return;
      const party = req.params.party;
      const priority = isTrusted(req);
      try {
        const { migrationId, recordTime } = await discoverMigration(priority);
        const holdings: Array<{ cid: string; amount: string }> = [];
        // `after` is the cursor: absent on the first request, then the previous
        // page's next_page_token. The last page omits/nulls next_page_token.
        // Scan 0.9.0 removed v0/v1 holdings/state; v2 is the same call with a
        // STRING cursor (a numeric token from an older Scan is stringified).
        let after: string | undefined;
        let pages = 0;
        let more = false;
        for (; pages < HOLDINGS_SCAN_MAX_PAGES; pages++) {
          if (pages > 0) await scanPace(priority);
          const r = await scanFetchRetry(
            "/api/scan/v2/holdings/state",
            {
              method: "POST",
              headers: { "content-type": "application/json", Accept: "application/json" },
              body: JSON.stringify({
                migration_id: migrationId,
                record_time: recordTime,
                owner_party_ids: [party],
                page_size: HOLDINGS_SCAN_PAGE_SIZE,
                ...(after !== undefined ? { after } : {}),
              }),
            },
            priority
          );
          if (!r.ok) throw new Error(`holdings/state HTTP ${r.status}`);
          const j = (await r.json()) as {
            created_events?: Array<{
              contract_id?: string;
              template_id?: string;
              create_arguments?: {
                owner?: string;
                amount?: { initialAmount?: string };
              };
            }>;
            next_page_token?: string | number | null;
          };
          for (const e of j.created_events ?? []) {
            // Keep only Amulet contracts owned by THIS party — the snapshot page
            // can carry a caller's other holding kinds / co-owned contracts.
            if (!AMULET_RE.test(e.template_id ?? "")) continue;
            if (e.create_arguments?.owner !== party) continue;
            const amt = e.create_arguments?.amount?.initialAmount;
            if (e.contract_id && amt) holdings.push({ cid: e.contract_id, amount: amt });
          }
          const token = j.next_page_token;
          if (token === undefined || token === null) {
            more = false; // last page — no cursor remains
            break;
          }
          after = String(token);
          more = true; // a token means at least one more page exists
        }
        // complete === false when we hit the page cap with a cursor still pending
        // (the caller only saw a prefix of the holdings).
        return reply.send({
          party,
          source: "scan-snapshot",
          recordTime,
          holdings,
          complete: !more,
        });
      } catch (err) {
        return relayError(reply, "holdings-scan", err);
      }
    }
  );

  // ── Resolve a transfer factory + its disclosed contracts + context ──
  //    Amulet (default): resolved on the SV Scan registry root. A non-Amulet
  //    CIP-56 token (`instrumentId.admin` listed in `tokenRegistries`) is
  //    resolved on its DA Registry Utility (per-registrar path) instead —
  //    symmetric to ScanClient.resolveTransferKind on the settle side.
  app.post<{
    Body: {
      sender: string;
      receiver: string;
      amount: string;
      meta?: Record<string, string>;
      /** Non-Amulet CIP-56 instrument to resolve. Omit for Canton Coin. */
      instrumentId?: { admin: string; id: string };
      /** The holdings the caller intends to spend. The SV Scan accepts an empty
       *  list for an Amulet resolve; a DA Registry Utility answers 400
       *  "No holdings provided" to it, so a registry resolve must carry the
       *  real cids. Optional for Amulet; required in practice for a registry
       *  token. */
      inputHoldingCids?: string[];
    };
  }>("/v1/wallet/resolve/transfer-factory", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!readAllowed(req, reply, "resolve/transfer-factory", "scan")) return;
    const { sender, receiver, amount, meta, instrumentId, inputHoldingCids } =
      req.body ?? ({} as never);
    if (!sender || !receiver || !amount) {
      return reply.code(400).send({ error: "sender, receiver, amount required" });
    }
    // A caller that names an instrument we have no registry for must get a hard
    // error, not a silent Amulet factory for the wrong asset.
    if (instrumentId?.admin && !svc.tokenRegistries?.[instrumentId.admin]) {
      return reply.code(400).send({
        error: "no registry configured for this instrument admin",
        admin: instrumentId.admin,
      });
    }
    try {
      const registryBaseUrl = instrumentId?.admin
        ? svc.tokenRegistries?.[instrumentId.admin]
        : undefined;
      // Amulet: admin = DSO, id = "Amulet". Non-Amulet: caller-supplied {admin,id}.
      const admin = registryBaseUrl ? instrumentId!.admin : await getDso();
      const id = registryBaseUrl ? instrumentId!.id : "Amulet";
      const now = Date.now();
      const reqBody = JSON.stringify({
        choiceArguments: {
          expectedAdmin: admin,
          transfer: {
            sender,
            receiver,
            amount,
            instrumentId: { admin, id },
            requestedAt: new Date(now).toISOString(),
            executeBefore: new Date(now + 3_600_000).toISOString(),
            // FORWARD THE CALLER'S HOLDINGS, DO NOT SEND AN EMPTY LIST.
            //
            // This was `inputHoldingCids: []` regardless of what the caller
            // had, and for Amulet that was invisible: the SV Scan resolves a
            // transfer kind without caring about inputs. A DA Registry Utility
            // does care — measured live, it answers 400 "No holdings provided"
            // — so every registry withdraw died here with a bare "transfer-
            // factory HTTP 400" and nothing in the log saying why. Same class
            // as the stash-probe defect found on /settle, in a second route.
            inputHoldingCids: Array.isArray(inputHoldingCids) ? inputHoldingCids : [],
            meta: { values: meta ?? {} },
          },
          extraArgs: { context: { values: {} }, meta: { values: {} } },
        },
        excludeDebugFields: true,
      });
      let r: Response;
      if (registryBaseUrl) {
        // DA Registry Utility, per-registrar path. Bounded transient-retry,
        // mirroring scanFetchRetry (idempotent registry read).
        const url = `${registryBaseUrl}/api/token-standard/v0/registrars/${encodeURIComponent(
          admin
        )}/registry/transfer-instruction/v1/transfer-factory`;
        r = await registryFetchRetry(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: reqBody,
        });
      } else {
        // Best-effort for a caller without a trusted key (scan-budget.ts).
        r = await scanFetchRetry(
          `/registry/transfer-instruction/v1/transfer-factory`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: reqBody,
          },
          isTrusted(req)
        );
      }
      if (!r.ok) throw new Error(`transfer-factory HTTP ${r.status}`);
      const j = (await r.json()) as {
        factoryId: string;
        transferKind: string;
        choiceContext: { choiceContextData: unknown; disclosedContracts: unknown[] };
      };
      return reply.send({
        factoryId: j.factoryId,
        transferKind: j.transferKind,
        transferFactoryTemplateId:
          "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory",
        instrumentId: { admin, id },
        choiceContextData: j.choiceContext.choiceContextData,
        disclosedContracts: j.choiceContext.disclosedContracts,
      });
    } catch (err) {
      return relayError(reply, "resolve/transfer-factory", err);
    }
  });

  // ── Resolve a token-standard V2 allocation / settlement factory + context ──
  //    (Tradecraft queued mode: AMMRules_CreateSettlementAllocation needs the
  //    instrument's V2 AllocationFactory; AMMRules_FundSettlementAllocation also
  //    its SettlementFactory). The agent has no Scan/registry access, so the
  //    relay forwards the caller's choice arguments to the instrument's
  //    registry — the SV Scan for Canton Coin, the configured DA Registry
  //    Utility otherwise — and returns its answer. The response decides nothing
  //    the wallet trusts: the wallet's verify-before-sign pins what the
  //    prepared transaction creates.
  const registerFactoryResolve = (route: string, registryPath: string, label: string): void => {
    app.post<{
      Body: { instrumentId?: { admin?: string; id?: string }; choiceArguments?: unknown };
    }>(route, async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!readAllowed(req, reply, `resolve/${label}`, "scan")) return;
      const { instrumentId, choiceArguments } = req.body ?? ({} as never);
      if (!instrumentId?.admin || !instrumentId.id || typeof choiceArguments !== "object" || choiceArguments === null) {
        return reply.code(400).send({ error: "instrumentId {admin,id} and choiceArguments required" });
      }
      try {
        const isAmulet = instrumentId.id === "Amulet" && instrumentId.admin === (await getDso());
        const registryBaseUrl = isAmulet ? undefined : svc.tokenRegistries?.[instrumentId.admin];
        if (!isAmulet && !registryBaseUrl) {
          return reply.code(400).send({
            error: "no registry configured for this instrument admin",
            admin: instrumentId.admin,
          });
        }
        const init = {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ choiceArguments, excludeDebugFields: true }),
        };
        const r = registryBaseUrl
          ? await registryFetchRetry(
              `${registryBaseUrl}/api/token-standard/v0/registrars/${encodeURIComponent(instrumentId.admin)}${registryPath}`,
              init
            )
          : await scanFetchRetry(registryPath, init, isTrusted(req));
        if (!r.ok) {
          // A 4xx here is the registry rejecting the arguments: say so, with its
          // reason, rather than a bare status the caller cannot act on.
          const detail = (await r.text().catch(() => "")).slice(0, 300);
          return reply.code(r.status >= 500 ? 502 : 400).send({
            error: `${label} HTTP ${r.status}`,
            detail,
          });
        }
        const j = (await r.json()) as {
          factoryId: string;
          choiceContext: { choiceContextData: unknown; disclosedContracts: unknown[] };
        };
        return reply.send({
          factoryId: j.factoryId,
          choiceContextData: j.choiceContext.choiceContextData,
          disclosedContracts: j.choiceContext.disclosedContracts,
        });
      } catch (err) {
        return relayError(reply, `resolve/${label}`, err);
      }
    });
  };
  registerFactoryResolve(
    "/v1/wallet/resolve/allocation-factory",
    "/registry/allocation-instruction/v2/allocation-factory",
    "allocation-factory"
  );
  registerFactoryResolve(
    "/v1/wallet/resolve/settlement-factory",
    "/registry/allocation/v2/settlement-factory",
    "settlement-factory"
  );

  // ── List a party's contracts of one ALLOWLISTED template or interface ──
  //    The Tradecraft queued mode needs the agent's SwapOrderBatcher, its open
  //    SwapOrders and its committed allocations (token-standard V2 interface),
  //    none of which the holdings reads cover. Only ids the operator lists in
  //    CANTON_X402_WALLET_READ_IDS are served, so the route cannot become a
  //    general ACS browser. Bounded read: `complete` false means a prefix.
  app.get<{
    Params: { party: string };
    Querystring: { templateId?: string; interfaceId?: string };
  }>("/v1/wallet/:party/contracts", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!readAllowed(req, reply, "contracts")) return;
    if (!(await readProven(req, reply))) return;
    const allowed = svc.walletReadIds ?? [];
    if (allowed.length === 0) return reply.code(404).send({ error: "not found" });
    const party = req.params.party;
    const { templateId, interfaceId } = req.query;
    const id = templateId ?? interfaceId;
    if ((templateId === undefined) === (interfaceId === undefined) || !id) {
      return reply.code(400).send({ error: "exactly one of templateId or interfaceId required" });
    }
    if (!allowed.includes(id)) {
      return reply.code(400).send({ error: "id_not_allowed", detail: `this relay lists only: ${allowed.join(", ")}` });
    }
    const filter: ActiveContractsFilter = {
      filtersByParty: {
        [party]: {
          cumulative: [
            {
              identifierFilter: templateId
                ? { TemplateFilter: { value: { templateId, includeCreatedEventBlob: false } } }
                : {
                    InterfaceFilter: {
                      value: { interfaceId: id, includeInterfaceView: true, includeCreatedEventBlob: false },
                    },
                  },
            },
          ],
        },
      },
    };
    try {
      const { events, complete } = await queryActiveContractsBounded(
        (await ledgerFor(party)).client,
        filter
      );
      return reply.send({
        party,
        complete,
        contracts: events.map((e) => ({
          contractId: e.contractId,
          templateId: e.templateId,
          signatories: e.signatories,
          createArgument: e.createArgument,
          ...(e.interfaceViews ? { interfaceViews: e.interfaceViews } : {}),
        })),
      });
    } catch (err) {
      return relayError(reply, "contracts", err, party);
    }
  });

  /** Each party's settlements tied to its fills, over its whole history. */
  const fillIndexes = new TcFillIndexes();
  /** How far each participant pruned its history, learned from its refusal of an earlier read.
   *  Reads start after it: the participant keeps nothing at or below it. Only moves up. */
  const prunedTo = new Map<string, number>();
  type UpdatesRead = (args: {
    filter: ReturnType<typeof tradecraftUpdatesFilter>;
    beginExclusive: number;
    endInclusive: number;
    limit: number;
  }) => Promise<{ transactions: LedgerTransaction[]; rows: number; lastOffset?: number | undefined }>;
  /** One page of (beginExclusive, endInclusive], from where the participant still has records.
   *  `from` is where the read began. A participant that pruned further than known says how far in
   *  its refusal, and the read starts again from there, once. */
  const readKept = async (
    participant: string,
    read: UpdatesRead,
    args: Parameters<UpdatesRead>[0],
    log: (prunedUpTo: number) => void
  ): Promise<Awaited<ReturnType<UpdatesRead>> & { from: number }> => {
    let from = Math.max(args.beginExclusive, prunedTo.get(participant) ?? 0);
    for (let attempt = 0; ; attempt++) {
      if (from >= args.endInclusive) return { transactions: [], rows: 0, from };
      try {
        return { ...(await read({ ...args, beginExclusive: from })), from };
      } catch (err) {
        const pruned = prunedOffsetOf(err);
        if (attempt > 0 || pruned === undefined || pruned <= from) throw err;
        prunedTo.set(participant, Math.max(prunedTo.get(participant) ?? 0, pruned));
        log(pruned);
        from = pruned;
      }
    }
  };

  // ── A party's Tradecraft queued-mode history ──
  //    Fills, cancellations and settlements, so a trader can tell a filled
  //    order that waits for its settlement from a cancelled one (the order
  //    leaves the ACS either way). Only the party's own orders, withdrawal
  //    requests and Tradecraft allocations are returned: a settlement batch is
  //    witnessed by every trader in it (see tradecraft-updates.ts). On only
  //    when the operator lists the swap-order template and the allocation
  //    interface in CANTON_X402_WALLET_READ_IDS, like /contracts. A fill
  //    carries its output from the venue's batch helper of the same package,
  //    which the read adds on its own. With `orderCids=true` a settlement leg
  //    also carries the order it settles when the amounts leave one choice,
  //    weighed against every fill of the party's since the ledger's start
  //    (see tradecraft-fill-index.ts). `orderCidsComplete: false` says the
  //    page was not weighed. Mostly for now: the relay is still reading the
  //    party's history (after a restart) or a read failed; read the page
  //    again later. It stays false for a page older than the ties the relay
  //    keeps, and for every page once the party's history holds a record the
  //    relay cannot read or starts after its first Tradecraft allocation (a
  //    party added by an ACS import).
  //
  //    Only for a party this facilitator hosts. With read rights for any
  //    party, the participant would answer for a stranger too, from what it
  //    witnessed: naming the venue's vault would list other traders' legs.
  app.get<{
    Params: { party: string };
    Querystring: { after?: string; limit?: string; orderCids?: string };
  }>("/v1/wallet/:party/tradecraft-updates", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!readAllowed(req, reply, "tradecraft-updates")) return;
    if (!(await readProven(req, reply))) return;
    const ids = tradecraftReadIds(svc.walletReadIds ?? []);
    if (!ids.swapOrder || !ids.allocation) return reply.code(404).send({ error: "not found" });
    const q = parseTradecraftUpdatesQuery(req.query);
    if (!q.ok) return reply.code(400).send({ error: q.error });
    const party = req.params.party;
    try {
      const hosted = await isHostedHere(party);
      if (hosted === false) {
        return reply.code(404).send({
          error: "party not readable by this facilitator",
          detail: "This facilitator's participant does not host that party. Use a party hosted here.",
        });
      }
      if (hosted === undefined) {
        return reply.code(503).header("Retry-After", "5").send({ error: "could not confirm that this facilitator hosts the party" });
      }
      const routed = svc.router ? await svc.router.forParty(party) : undefined;
      const client = routed ? routed.client : svc.client;
      if (!client.getUpdatesPage) {
        return reply.code(501).send({ error: "this relay cannot read ledger updates" });
      }
      const readUpdates = client.getUpdatesPage.bind(client);
      // Offsets belong to one participant. The tag changes when the party is
      // served from another one, and a cursor kept across that means nothing.
      const participant = createHash("sha256").update(routed?.id ?? "primary").digest("hex").slice(0, 16);
      const withdrawalsRead = ids.withdrawalRequest !== undefined;
      const end = (await client.getLedgerEnd()).offset;
      // A cursor past the end was not issued by this participant (another
      // participant's offset, or garbage). Answering "nothing new" would keep
      // its holder waiting forever.
      if (q.after > end) {
        return reply.code(400).send({ error: `after (${q.after}) is past this ledger's end (${end}); read again from 0`, ledgerEnd: end, participant });
      }
      if (q.after === end) {
        return reply.send({
          party,
          participant,
          withdrawalsRead,
          after: q.after,
          next: end,
          ledgerEnd: end,
          complete: true,
          ...(q.orderCids ? { orderCidsComplete: true } : {}),
          updates: [],
        });
      }
      const filter = tradecraftUpdatesFilter(party, ids);
      const prunedLog = (prunedUpTo: number) =>
        req.log.info({ participant, prunedUpTo }, "wallet relay tradecraft-updates: the participant pruned its history; reads start after it");
      const page = await readKept(participant, readUpdates, { filter, beginExclusive: q.after, endInclusive: end, limit: q.limit }, prunedLog);
      const complete = page.rows < q.limit;
      // Resume from here. A full page may stop mid-range; an exhausted range
      // resumes at the ledger end it was read against.
      const next = complete ? end : (page.lastOffset ?? page.from);
      const updates = await summarizeTradecraftPage(party, page.transactions);
      // On request, tie settlements to the fills they settle. That needs the
      // party's records before the page too. Its fill index holds them once it
      // has reached the page, so a reader that follows the ledger pays no more
      // reads; an index behind the page reads the rest, each read charged to
      // the caller's read budget. When it cannot finish, the page still goes
      // out, only without order ids.
      let orderCidsComplete: boolean | undefined;
      if (q.orderCids) {
        try {
          orderCidsComplete = await tagFromFillIndex(fillIndexes, { participant, party }, { after: page.from, next, end, updates }, {
            read: (beginExclusive, endInclusive, limit) =>
              readKept(participant, readUpdates, { filter, beginExclusive, endInclusive, limit }, prunedLog),
            // What the party held where the participant's history now starts: its Tradecraft
            // allocations and open orders (one ACS read, only when the index starts there).
            ...(client.queryActiveContractsSlice
              ? {
                  heldAt: async (offset: number) => {
                    const slice = await client.queryActiveContractsSlice!(filter, TC_UPDATES_MAX_LIMIT, offset);
                    if (!slice.complete) return undefined;
                    const held = { updateId: `held@${offset}`, offset, events: slice.events.map((ev) => ({ CreatedEvent: ev })) };
                    return summarizeTradecraftPage(party, [held]);
                  },
                }
              : {}),
            ledgerEnd: async () => (await client.getLedgerEnd()).offset,
            allowRead: () => readBudget(req),
            warn: (detail, message) => req.log.warn({ party, ...detail }, `wallet relay tradecraft-updates: ${message}`),
          });
        } catch (err) {
          orderCidsComplete = false;
          req.log.warn({ party, err: err instanceof Error ? err.message : String(err) }, "wallet relay tradecraft-updates: could not tie settlements to fills");
        }
        if (!orderCidsComplete) for (const u of updates) for (const c of u.allocations) for (const l of c.legs) delete l.orderCid;
      }
      const unread = updates.flatMap((u) => (u.anomalies ?? []).map((a) => `${u.offset}: ${a.detail}`));
      const unknownChoices = updates.flatMap((u) => u.orders.filter((o) => o.kind === "archived").map((o) => `${u.offset}: ${o.choice}`));
      if (unread.length > 0 || unknownChoices.length > 0) {
        req.log.warn(
          { party, unread: unread.slice(0, 5), unknownChoices: unknownChoices.slice(0, 5) },
          "wallet relay tradecraft-updates: records it could not read, or orders closed by a choice it does not know"
        );
      }
      return reply.send({
        party,
        participant,
        withdrawalsRead,
        after: q.after,
        next,
        ledgerEnd: end,
        complete,
        // The participant keeps nothing at or below this offset: the page starts after it.
        ...(page.from > q.after ? { prunedUpTo: page.from } : {}),
        ...(orderCidsComplete !== undefined ? { orderCidsComplete } : {}),
        updates,
      });
    } catch (err) {
      return relayError(reply, "tradecraft-updates", err, party);
    }
  });

  // ── Read the Amulet OUTPUT cids a transfer transaction created for `party` ──
  //    (whale-merge OUTPUT DISCOVERY). After a `merge` batch self-transfer the
  //    resulting change/output amulets are NOT in the (lagging, daily) Scan
  //    snapshot and — for a whale wallet whose output count still exceeds the
  //    participant's element cap — cannot be read via /balance either. So the
  //    merge client CHAINS: after every successful batch it asks the relay for
  //    that batch's own output cids by updateId and feeds them into the next
  //    round: read the tx by updateId, walk its
  //    CreatedEvents, keep the Amulet contracts OWNED BY `party`. The agent is
  //    relay-only (no Scan/ledger access), so the relay does the bounded per-tx
  //    read (getTransactionById is O(one tx), immune to the ACS element cap).
  app.get<{ Params: { party: string }; Querystring: { updateId?: string } }>(
    "/v1/wallet/:party/tx-amulets",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!readAllowed(req, reply, "tx-amulets")) return;
      if (!(await readProven(req, reply))) return;
      const party = req.params.party;
      const updateId = req.query?.updateId;
      if (!updateId) return reply.code(400).send({ error: "updateId required" });
      try {
        const tx = await (await ledgerFor(party)).client.getTransactionById({
          updateId,
          requestingParties: [party],
        });
        const amulets: Array<{ cid: string; amount: string }> = [];
        for (const e of tx.events) {
          const created = e.CreatedEvent;
          if (!created) continue;
          // Keep only Amulet contracts OWNED BY this party — the tx also creates
          // amulets for other parties (fees/receiver) and non-Amulet contracts.
          if (!AMULET_RE.test(created.templateId ?? "")) continue;
          const arg = created.createArgument as {
            owner?: unknown;
            amount?: { initialAmount?: unknown };
          };
          if (arg?.owner !== party) continue;
          const amt = arg?.amount?.initialAmount;
          if (created.contractId && typeof amt === "string") {
            amulets.push({ cid: created.contractId, amount: amt });
          }
        }
        return reply.send({ party, updateId, amulets });
      } catch (err) {
        return relayError(reply, "tx-amulets", err, req.params.party);
      }
    }
  );

  // ── Resolve a pending TransferInstruction's choice-context ──
  // `accept` for the receiver (claim), `withdraw` for the sender taking back
  // an offer the receiver never took (reclaim). Both come from the registry
  // that issued the instruction, routed the same way.
  const resolveInstructionChoice =
    (choice: "accept" | "withdraw") =>
    async (
      req: FastifyRequest<{ Body: { instructionCid: string; instrumentAdmin?: string } }>,
      reply: FastifyReply
    ) => {
      const where = `resolve/${choice}`;
      if (!authed(req, reply)) return;
      if (!readAllowed(req, reply, where, "scan")) return;
      const cid = req.body?.instructionCid;
      if (!cid) return reply.code(400).send({ error: "instructionCid required" });
      // INBOUND MUST ROUTE LIKE OUTBOUND DOES.
      //
      // The choice-context for accepting a transfer instruction comes from the
      // registry that issued it. For Amulet that is the SV Scan, which is what
      // scanFetchRetry talks to; for a CIP-56 token it is that token's registry
      // utility, under the per-registrar path. Sending a USDCx instruction's
      // cid to the SV Scan asks the wrong registry and cannot succeed.
      //
      // The outbound half of this — resolve/transfer-factory — already routes by
      // `instrumentAdmin`; this side did not, so a wallet could SEND a registry
      // token and not ACCEPT one. `instrumentAdmin` is optional in the body:
      // omitted (or not a configured registry) keeps the SV Scan path exactly
      // as it was, so no existing caller changes behaviour.
      const acceptAdmin = req.body?.instrumentAdmin;
      // Route by registrar ONLY when the admin names a configured registry. The
      // DSO (Amulet) and any admin this facilitator does not know fall through
      // to the SV Scan — the path every pre-registry client took — so a row
      // that carries an instrumentId (every TransferInstructionV1 view does,
      // Amulet included) never turns a Canton Coin claim into a 400.
      const acceptRegistryBase = acceptAdmin
        ? svc.tokenRegistries?.[acceptAdmin]
        : undefined;
      if (acceptRegistryBase) {
        const url =
          `${acceptRegistryBase}/api/token-standard/v0/registrars/` +
          `${encodeURIComponent(acceptAdmin!)}/registry/transfer-instruction/v1/` +
          `${encodeURIComponent(cid)}/choice-contexts/${choice}`;
        try {
          const rr = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ meta: {} }),
          });
          if (!rr.ok) throw new Error(`registry choice-contexts/${choice} HTTP ${rr.status}`);
          const j = (await rr.json()) as {
            choiceContextData: unknown;
            disclosedContracts: unknown[];
          };
          return reply.send({
            choiceContextData: j.choiceContextData,
            disclosedContracts: j.disclosedContracts,
          });
        } catch (err) {
          return relayError(reply, where, err);
        }
      }
      try {
        const r = await scanFetchRetry(
          `/registry/transfer-instruction/v1/${encodeURIComponent(cid)}/choice-contexts/${choice}`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ meta: {} }) },
          isTrusted(req)
        );
        if (!r.ok) throw new Error(`choice-contexts/${choice} HTTP ${r.status}`);
        const j = (await r.json()) as { choiceContextData: unknown; disclosedContracts: unknown[] };
        return reply.send({ choiceContextData: j.choiceContextData, disclosedContracts: j.disclosedContracts });
      } catch (err) {
        return relayError(reply, where, err);
      }
    };
  app.post<{ Body: { instructionCid: string; instrumentAdmin?: string } }>(
    "/v1/wallet/resolve/accept",
    resolveInstructionChoice("accept")
  );
  app.post<{ Body: { instructionCid: string; instrumentAdmin?: string } }>(
    "/v1/wallet/resolve/withdraw",
    resolveInstructionChoice("withdraw")
  );

  // The party's TransferInstructions, both directions, with their interface
  // views. Scoped to the TransferInstructionV1 INTERFACE, not a WildcardFilter:
  // a party with a large ACS (many amulets/coupons) blows past Canton's
  // /v2/state/active-contracts element cap (JSON_API_MAXIMUM_LIST_ELEMENTS_
  // NUMBER_REACHED -> 502) when we pull ALL its contracts just to keep the
  // TransferInstructions. The interface filter returns O(open payments), not
  // O(total contracts). Mirrors findCip56TransferInstruction in
  // @ftptech/x402-canton-ledger.
  const instructionEvents = async (party: string) =>
    (await ledgerFor(party)).client.queryActiveContracts({
      filtersByParty: {
        [party]: {
          cumulative: [
            {
              identifierFilter: {
                InterfaceFilter: {
                  value: {
                    interfaceId:
                      "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction",
                    includeInterfaceView: true,
                    includeCreatedEventBlob: false,
                  },
                },
              },
            },
          ],
        },
      },
    });

  // ── Pending incoming transfers the agent can claim (accept) ──
  app.get<{ Params: { party: string }; Querystring: { registry?: string } }>("/v1/wallet/:party/pending", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!readAllowed(req, reply, "pending")) return;
    if (!(await readProven(req, reply))) return;
    const party = req.params.party;
    // Registry-token rows are OPT-IN (`?registry=1`): a client that does not ask
    // for them is a pre-registry agent-wallet whose claim loop aborts on the
    // first accept it cannot route, so for it the answer stays what it was —
    // Canton Coin instructions only.
    const wantRegistry = req.query?.registry === "1" || req.query?.registry === "true";
    try {
      const events = await instructionEvents(party);
      // READ THE INTERFACE VIEW, NOT THE TEMPLATE NAME.
      //
      // The interface filter above already proves every row IS a
      // TransferInstruction — that is what an interface filter means. The old
      // code then re-checked by regex on the TEMPLATE name and read the
      // receiver out of createArgument. Both assume the Amulet implementation:
      // a DA Registry Utility names its template
      // `Utility.Registry.App.V0.Model.Transfer:TransferOffer`, which the regex
      // rejects, so an inbound USDCx offer was returned by the participant and
      // then dropped on this line. Measured: the participant returned 2, the
      // route answered []. The view is the one shape the standard guarantees;
      // createArgument is whatever the issuer chose.
      const pending: Array<{
        cid: string;
        amount: string | undefined;
        sender: string | undefined;
        instrumentId?: { admin: string; id: string };
        /** ISO instant after which the ledger refuses the accept. */
        executeBefore?: string;
      }> = [];
      for (const e of events) {
        const view = e.interfaceViews?.find((v) =>
          v.interfaceId.endsWith(":Splice.Api.Token.TransferInstructionV1:TransferInstruction")
        )?.viewValue as
          | {
              transfer?: {
                amount?: string;
                sender?: string;
                receiver?: string;
                executeBefore?: string;
                instrumentId?: { admin?: string; id?: string };
              };
              status?: { tag?: string };
            }
          | undefined;
        // Fall back to createArgument ONLY for a row with no view — an older
        // Amulet template that predates views. Never for a registry row.
        const t =
          view?.transfer ??
          (e.createArgument as { transfer?: { amount?: string; sender?: string; receiver?: string } } | undefined)
            ?.transfer;
        if (t?.receiver !== party) continue;
        const admin = view?.transfer?.instrumentId?.admin;
        const id = view?.transfer?.instrumentId?.id;
        const executeBefore = view?.transfer?.executeBefore;
        // Canton Coin = the Amulet instruction TEMPLATE (the same name test the
        // pre-registry route used, so a client that never asks for registry
        // rows sees exactly the class it always saw) carrying the Amulet id or
        // no view at all. The instrument id is written by the row itself, so
        // it alone cannot promote a row into the Canton Coin class: a registrar
        // naming a token "Amulet" stays a registry row.
        const amuletTemplate = /TransferInstruction/.test(e.templateId ?? "");
        const isAmulet = amuletTemplate && (id === undefined || id === "Amulet");
        // A registry row is listed only when asked for AND when this
        // facilitator can actually route its accept (a configured registry);
        // a row for a registrar we do not know would only send the client to
        // a dead end (the SV Scan has no context for it).
        if (!isAmulet && (!wantRegistry || !(admin && svc.tokenRegistries?.[admin]))) continue;
        pending.push({
          cid: e.contractId,
          amount: t.amount,
          sender: t.sender,
          ...(admin && id ? { instrumentId: { admin, id } } : {}),
          ...(executeBefore ? { executeBefore } : {}),
        });
      }
      return reply.send({ party, pending });
    } catch (err) {
      return relayError(reply, "pending", err, req.params.party);
    }
  });

  // ── The agent's own pending outgoing offers (reclaim) ──
  // An offer the receiver never accepts keeps the sender's input locked until
  // the sender withdraws it (seen on MainNet: a swap venue that left a token
  // sell untaken). Lists what this party SENT, with the status and deadline the
  // wallet needs to decide. Registry rows only, and only for a registrar this
  // facilitator can route the withdraw for (as /pending?registry=1); the
  // wallet verifies a registry withdraw before signing, not an Amulet one.
  app.get<{ Params: { party: string } }>("/v1/wallet/:party/outgoing", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (!readAllowed(req, reply, "outgoing")) return;
    if (!(await readProven(req, reply))) return;
    const party = req.params.party;
    try {
      const events = await instructionEvents(party);
      const outgoing: Array<{
        cid: string;
        amount: string | undefined;
        receiver: string | undefined;
        instrumentId: { admin: string; id: string };
        /** ISO instant after which the receiver can no longer accept. */
        executeBefore?: string;
        /** The instruction's status tag, e.g. TransferPendingReceiverAcceptance. */
        status?: string;
      }> = [];
      for (const e of events) {
        const view = e.interfaceViews?.find((v) =>
          v.interfaceId.endsWith(":Splice.Api.Token.TransferInstructionV1:TransferInstruction")
        )?.viewValue as
          | {
              transfer?: {
                amount?: string;
                sender?: string;
                receiver?: string;
                executeBefore?: string;
                instrumentId?: { admin?: string; id?: string };
              };
              status?: { tag?: string };
            }
          | undefined;
        const t = view?.transfer;
        if (t?.sender !== party) continue;
        const admin = t.instrumentId?.admin;
        const id = t.instrumentId?.id;
        if (!admin || !id || !svc.tokenRegistries?.[admin]) continue;
        outgoing.push({
          cid: e.contractId,
          amount: t.amount,
          receiver: t.receiver,
          instrumentId: { admin, id },
          ...(t.executeBefore ? { executeBefore: t.executeBefore } : {}),
          ...(view?.status?.tag ? { status: view.status.tag } : {}),
        });
      }
      return reply.send({ party, outgoing });
    } catch (err) {
      return relayError(reply, "outgoing", err, party);
    }
  });

  // ── Faucet: facilitator seeds an agent party with a tiny one-time CC grant ──
  // Out-of-box e2e: gives away REAL CC, so every guardrail below is load-bearing.
  // Same TransferFactory_Transfer the funder uses (e2e/fund.mjs), submitted as
  // the facilitator's OWN party; lands as a pending TransferInstruction the agent
  // then accepts via claimAll. See canton/faucet.ts + db/faucet-store.ts.
  const faucetCfg = svc.faucet;
  const faucetSvc =
    faucetCfg && svc.facilitatorParty
      ? new FaucetService({
          client: svc.client,
          submit: faucetCfg.submit,
          facilitatorParty: svc.facilitatorParty,
          userId: svc.userId,
          synchronizerId: svc.synchronizerId,
          amountCc: faucetCfg.amountCc,
          getDso,
          resolveTransferFactory: async ({ transfer, dso }) => {
            // SAME scanFetchRetry path as resolve/transfer-factory + e2e/fund.mjs,
            // but with the facilitator's own inputHoldingCids in `transfer`.
            const r = await scanFetchRetry(
              `/registry/transfer-instruction/v1/transfer-factory`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  choiceArguments: {
                    expectedAdmin: dso,
                    transfer,
                    extraArgs: {
                      context: { values: {} },
                      meta: { values: {} },
                    },
                  },
                  excludeDebugFields: true,
                }),
              }
            );
            if (!r.ok) throw new Error(`transfer-factory HTTP ${r.status}`);
            const j = (await r.json()) as {
              factoryId: string;
              choiceContext: {
                choiceContextData: unknown;
                disclosedContracts: unknown[];
              };
            };
            return {
              factoryId: j.factoryId,
              transferFactoryTemplateId:
                "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory",
              choiceContextData: j.choiceContext.choiceContextData,
              disclosedContracts: j.choiceContext
                .disclosedContracts as DisclosedContract[],
            };
          },
        })
      : undefined;
  // Per-IP cap only (no per-payer / global): the per-party-once store is the hard
  // single-use guard; this throttles one host minting fresh party ids. windowMs
  // spans the IP cap AND the budget sum.
  const faucetLimiter = createSlidingWindowLimiter({
    maxPerPayer: 0,
    maxGlobal: 0,
    windowMs: faucetCfg?.windowMs ?? 86_400_000,
  });
  // SEPARATE short-window limiter for the GLOBAL burst cap: the daily budget
  // bounds the 24h total but not a fast flood, so this throttles claims/minute
  // across ALL non-exempt callers (one shared bucket → IP-independent, so it
  // holds even when abusers rotate IPs or legit callers share one).
  const faucetBurstLimiter = createSlidingWindowLimiter({
    maxPerPayer: 0,
    maxGlobal: 0,
    windowMs: faucetCfg?.burstWindowMs ?? 60_000,
  });

  /** Only a peek: chargeStarterGrant charges the caps once a grant is actually
   *  reserved, so a refused reservation does not use up the caller's share. */
  const starterGrantCapped = (req: FastifyRequest): "burst" | "per_ip" | undefined => {
    const cfg = faucetCfg!;
    const ip = req.ip;
    if (cfg.ipExempt?.includes(ip)) return undefined;
    const now = Date.now();
    if (!faucetBurstLimiter.peek("faucet:global", now, cfg.maxGlobalPerMin ?? 0)) return "burst";
    if (isTrusted(req)) return undefined;
    if (
      !faucetLimiter.peek(`faucet:ip:${ip}`, now, cfg.maxPerIp) ||
      !faucetLimiter.peek(`faucet:onboard-ip:${ip}`, now, cfg.onboardMaxPerIp ?? 3)
    ) {
      return "per_ip";
    }
    return undefined;
  };
  /** Charge the slots starterGrantCapped checked, for a reserved grant. */
  const chargeStarterGrant = (req: FastifyRequest): void => {
    const cfg = faucetCfg!;
    const ip = req.ip;
    if (cfg.ipExempt?.includes(ip)) return;
    const now = Date.now();
    faucetBurstLimiter.allowKeys([{ key: "faucet:global", max: cfg.maxGlobalPerMin ?? 0 }], now);
    if (isTrusted(req)) return;
    faucetLimiter.allowKeys(
      [
        { key: `faucet:ip:${ip}`, max: cfg.maxPerIp },
        { key: `faucet:onboard-ip:${ip}`, max: cfg.onboardMaxPerIp ?? 3 },
      ],
      now
    );
  };

  type FaucetPayOutcome =
    | { kind: "paid"; updateId: string; amount: string }
    | { kind: "failed"; err: unknown };

  /**
   * Reserve one faucet grant for `party`: the atomic single-use reservation
   * (party-once + rolling daily budget + lifetime cap) in one statement, before
   * any transfer. Shared by the faucet route and the starter grant a wallet
   * gets at onboarding, so both obey one set of guards. A store error throws:
   * the caller fails closed.
   */
  const reserveFaucetGrant = (party: string, ip: string) =>
    faucetCfg!.store.tryClaim({
      party,
      ip,
      amountCc: faucetCfg!.amountCc,
      nowMs: Date.now(),
      windowMs: faucetCfg!.windowMs,
      dailyBudgetCc: faucetCfg!.dailyBudgetCc,
      lifetimeCapCc: faucetCfg!.lifetimeCapCc,
    });

  /**
   * Pay a grant already reserved for `party`. Never throws.
   *
   * RELEASE ONLY WHEN THE FAILURE PROVES NOTHING MOVED. The reservation is the
   * only thing stopping a second real payout to the same party, so a transfer
   * that may have committed (a timeout, a 5xx) keeps it; a clean refusal (a
   * participant 4xx, or FaucetPreSubmitError — Scan / ACS / registry work that
   * failed before anything was sent) releases it so the party can try again.
   *
   * `retryUntilKnown`: a party allocated seconds ago may not be known to the
   * synchronizer yet, and the transfer to it is refused with UNKNOWN_INFORMEES.
   * Refused means nothing committed, so trying again under the same
   * reservation is safe; this many extra attempts, 2.5 s apart. Out of
   * attempts, the reservation is released like any other clean refusal.
   */
  const payReservedFaucetGrant = async (
    party: string,
    ip: string,
    log: FastifyBaseLogger,
    retryUntilKnown = 0
  ): Promise<FaucetPayOutcome> => {
    const cfg = faucetCfg!;
    let result: { updateId: string; amount: string; recipient: string };
    for (let attempt = 0; ; attempt++) {
      try {
        result = await faucetSvc!.claim({ recipient: party });
        break;
      } catch (err) {
        if (attempt < retryUntilKnown && isUnknownInformees(err)) {
          await new Promise((r) =>
            setTimeout(r, cfg.propagationRetryMs ?? STARTER_GRANT_PROPAGATION_RETRY_MS)
          );
          continue;
        }
        if (
          err instanceof FaucetPreSubmitError ||
          provesNothingCommitted(err) ||
          isUnknownInformees(err)
        ) {
          await cfg.store
            .release(party)
            .catch((e: unknown) =>
              log.error(
                { err: e, party },
                "faucet release failed: nothing was paid, but the party stays reserved"
              )
            );
        } else {
          log.error(
            { err, party },
            "faucet claim failed AMBIGUOUSLY (may have committed) — keeping the " +
              "per-party reservation so it cannot pay out twice; release it by " +
              "hand only after checking the ledger"
          );
        }
        return { kind: "failed", err };
      }
    }
    await cfg.store
      .markPaid({ party, updateId: result.updateId })
      .catch((e: unknown) =>
        log.warn(
          { err: e instanceof Error ? e.message : String(e), party },
          "faucet markPaid failed (non-fatal; reservation holds)"
        )
      );
    log.info(
      {
        party,
        ip,
        amount: cfg.amountCc,
        updateId: result.updateId,
        sender: cfg.submit ? "rust" : "ts",
      },
      "faucet payout"
    );
    return { kind: "paid", updateId: result.updateId, amount: cfg.amountCc };
  };

  app.post<{ Body: { party?: string } }>(
    "/v1/wallet/faucet/claim",
    async (req, reply) => {
      if (!authed(req, reply)) return;
      if (!faucetCfg || !faucetSvc) {
        return reply.code(503).send({ error: "faucet disabled" });
      }
      // Internal-caller lock: when an internalSecret is configured the raw faucet
      // is NOT public — the caller must present the matching X-Faucet-Secret. This
      // makes the quest flow (pay-proxy, which sets the header) the ONLY way to
      // trigger a grant; a direct public curl is 403. Constant-time compare so a
      // wrong secret leaks no timing signal. Unset → no gate (dev/back-compat).
      if (faucetCfg.internalSecret) {
        const presented = req.headers["x-faucet-secret"];
        if (
          typeof presented !== "string" ||
          !timingSafeEqualStr(presented, faucetCfg.internalSecret)
        ) {
          return reply.code(403).send({ error: "faucet is internal-only" });
        }
      }
      const party = req.body?.party?.trim();
      if (!party) return reply.code(400).send({ error: "party is required" });
      // Validate the recipient party SHAPE before any store/ledger work — a
      // malformed id must never reach the ledger submit (garbage in -> a doomed
      // round-trip that still burns the GS traffic fee).
      if (!FAUCET_PARTY_RE.test(party)) {
        return reply.code(400).send({ error: "party is malformed" });
      }
      const now = Date.now();
      try {
        // 1. Already claimed? (durable + fail-closed). Friendly 429 first — the
        //    atomic tryClaim below is still the real single-use authority (this
        //    only avoids a needless per-IP-cap consume on an obvious repeat).
        if (await faucetCfg.store.hasClaimed(party)) {
          return reply
            .code(429)
            .send({ error: "faucet already claimed for this party" });
        }
        // Trusted internal callers (the pay-proxy, which self-limits: the quest
        // funds only in STEP 2 after a real payment and is bounded by its own
        // budget) are EXEMPT from the per-IP + global-burst caps. per-party-once +
        // the daily budget still apply to them.
        const exempt = faucetCfg.ipExempt?.includes(req.ip) ?? false;
        // 2a. GLOBAL burst cap (IP-independent) — throttles a fast flood so nobody
        //     can hammer the public faucet, even by rotating IPs. Low-rate legit
        //     callers (a dev running auto_fund once) never hit it.
        if (
          !exempt &&
          faucetCfg.maxGlobalPerMin !== undefined &&
          faucetCfg.maxGlobalPerMin > 0 &&
          !faucetBurstLimiter.allowKeys(
            [{ key: "faucet:global", max: faucetCfg.maxGlobalPerMin }],
            now
          )
        ) {
          return reply
            .code(429)
            .send({ error: "faucet rate limit (global burst)" });
        }
        // 2b. Per-IP cap (in-process). `<=0` disables it.
        if (
          !exempt &&
          faucetCfg.maxPerIp > 0 &&
          !faucetLimiter.allowKeys(
            [{ key: `faucet:ip:${req.ip}`, max: faucetCfg.maxPerIp }],
            now
          )
        ) {
          return reply.code(429).send({ error: "faucet rate limit (per IP)" });
        }
        // 3. Reserve (party-once + daily budget + lifetime cap, atomic) — the
        //    same guard a new wallet's starter grant goes through.
        const reason = await reserveFaucetGrant(party, req.ip);
        if (reason === "already_claimed") {
          return reply
            .code(429)
            .send({ error: "faucet already claimed for this party" });
        }
        if (reason !== "ok") {
          return reply.code(503).send({
            error:
              reason === "daily_budget"
                ? "faucet daily budget exhausted"
                : "faucet lifetime cap reached",
          });
        }
        // 4. Pay.
        const out = await payReservedFaucetGrant(party, req.ip, req.log);
        if (out.kind === "failed") {
          // Unwrap for the WIRE: the caller should see the upstream status
          // (a Scan 503 stays a 503), not our internal marker class.
          return relayError(
            reply,
            "faucet/claim",
            out.err instanceof FaucetPreSubmitError ? out.err.cause : out.err
          );
        }
        return reply.send({ updateId: out.updateId, amount: out.amount, party });
      } catch (err) {
        // A store error in steps 1/3 (fail-closed) → deny rather than risk a
        // double payout. The transfer path has its own catch above.
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "faucet store error (fail-closed 503)"
        );
        return reply
          .code(503)
          .send({ error: "faucet temporarily unavailable" });
      }
    }
  );

  // ── transfer-factory ("V3") pay: relay-build + prepare (inline carriage) ──
  //   The relay builds the token-standard transfer ITSELF (faucet-pattern
  //   build, but sender = the agent party and prepare is an interactive
  //   submission the agent will sign). It returns the prepared bytes + hash;
  //   the agent verifies them (assertPreparedTransferMatches), signs, and
  //   carries the signed transaction INLINE in its payment payload. The relay
  //   stores nothing — any facilitator can later relay the inline payload.
  const tfPay = svc.tfPay;
  /** Positive Daml Decimal (≤10 frac digits) — the ledger amount grammar. */
  const TF_AMOUNT_RE = /^\d{1,15}(\.\d{1,10})?$/;

  /**
   * WASTED-PREPARE BUDGET, per payer.
   *
   * A prepare that fails writes nothing and so costs nothing to repeat — and a
   * failed prepare is pure loss (a successful one is paid for by the payment it
   * produces). Pure loss is exactly what an unfunded client in a retry loop
   * generates. Measured on production: three payers with a balance of exactly
   * 0 CC, ~15 prepares a minute each, for three weeks — every one of them a DSO
   * lookup plus a full ACS query against the participant.
   *
   * So the budget is spent on the OUTCOME, not on arrival: a prepare that
   * succeeds costs nothing here and an honest busy client never sees this at
   * all. Only a refusal caused by the payer's OWN STATE is charged. Our own
   * failures — the participant erroring, Scan down — are NOT charged: the
   * client did nothing wrong and throttling them for our outage is the same
   * mistake as refusing a commit because our topology reader is unreachable.
   */
  /**
   * SUBMIT BUDGET. `/v1/wallet/submit/execute` hands bytes straight to
   * `interactiveSubmissionExecute` — a real ledger submission that spends our
   * Global Synchronizer traffic — behind nothing but a presence check and
   * `authed()`, which is a no-op unless the relay key is set (it is not on
   * this deployment). The choice allowlist guards submit/PREPARE, the cheap
   * step; the expensive one was open.
   *
   * Keyed on the pair (claimed party, caller IP) for the same reason the
   * wasted-prepare budget is: the party in the body is caller-asserted, so
   * keying on it alone would let a stranger spend a victim's budget. The cap
   * is deliberately generous — this bounds abuse, it is not a throttle on
   * honest use, and an agent doing more than this in a minute is not a shape
   * we have ever seen.
   */
  const submitLimiter = createSlidingWindowLimiter({
    maxPerPayer: svc.submitRateMaxPerKey ?? 60,
    // A GLOBAL arm, charged at spend (submitSpend below), never at admission.
    //
    // The per-key and per-IP caps above are admission control, and admission
    // control cannot bound a resource everyone shares: every accepted execute
    // spends OUR Global Synchronizer traffic. By the code's own numbers, four
    // funded wallets on one IP reach the 240/min IP cap — twice the whole
    // facilitator's /settle ceiling — and each further IP adds as much again,
    // while /settle sat behind its own 120/min global and breaker. The relay
    // had neither, so a few funded wallets moving CC in circles could drain
    // the traffic /settle needs. Same reason as onboardLimiter's global arm.
    maxGlobal: svc.submitRateMaxGlobal ?? 0,
    windowMs: 60_000,
  });
  /** What callers without a trusted key may take of the global arm. Three
   *  quarters, so anonymous callers holding the whole share still leave the
   *  hosted MCP a quarter of the minute (the onboarding split, same reason).
   *  An explicit share (submitRateMaxAnonymous) instead lets the global grow for
   *  a partner's key without growing what anyone without a key may spend. */
  const submitAnonShare = (() => {
    const g = svc.submitRateMaxGlobal ?? 0;
    if (g <= 0) return 0;
    const explicit = svc.submitRateMaxAnonymous;
    return explicit !== undefined && explicit >= 1 ? Math.min(g, explicit) : Math.max(1, Math.floor(g * 0.75));
  })();
  /** One trusted key's minute inside the global; 0 = only the global bounds it. */
  const submitTrustedKeyShare = Math.max(0, svc.submitRateMaxPerTrustedKey ?? 0);
  /** What one network (an IPv4 address, an IPv6 /64) without a trusted key may
   *  take of that share: a third. Below it on purpose: the per-key (60) and
   *  per-IP (240) caps are both above the share, so one caller with one party
   *  could otherwise hold the whole anonymous minute for everyone. Its refusal
   *  is NOT a strike, as refuseDaily's is not: honest agents behind one NAT or
   *  one /64 reach this share together (four at 16 a minute did), and a strike
   *  there banned the whole address for an hour, its pay/prepare included. */
  const submitNetShare = submitAnonShare > 0 ? Math.max(1, Math.floor(submitAnonShare / 3)) : 0;
  /**
   * The traffic breaker on the same two routes: /settle's pattern, its own
   * instance.
   *
   * Own instance, not /settle's: a trip here then never closes /settle, and
   * whatever trips /settle (its known false positives included) never spreads
   * to the relay.
   *
   * Fed ONLY by a failure whose text the caller cannot shape. /settle feeds
   * its breaker with isTrafficError over the whole error, but there the bytes
   * were validated first; here the caller chooses the transaction, the parties
   * (a party hint can say "traffic") and the submissionId, which the
   * participant echoes back as correlationId. Counted: a 5xx answer from the
   * participant naming traffic, with those caller strings removed. Not
   * counted: a 4xx (the participant judging the request) and a rejected
   * completion (its message is the transaction's own failure). Otherwise three
   * crafted failures a minute would hold every relay submission shut.
   *
   * WHAT IS PROVEN, AND WHAT IS NOT. The bound on our traffic is the global
   * arm above: it holds whatever the participant answers. This breaker's
   * trigger is NOT proven. No exhaustion of our traffic has been recorded on
   * /v2/interactive-submission/execute, so how it arrives is not known. The
   * one ABORTED this repo has on record came as HTTP 409 (the JSON API maps
   * gRPC ABORTED and ALREADY_EXISTS to 409, see cantonErrorId in the ledger
   * package), and its only "not enough traffic" body is a hand-written 503
   * fixture. If exhaustion comes as a 409, the breaker never opens and the
   * slot is handed back as a definite refusal. That is right for the quota
   * (nothing was sequenced, so nothing was spent), but the relay keeps asking.
   * Counting 4xx text instead would let any caller shut the breaker. Revisit
   * once a real exhaustion response is on record.
   */
  const submitBreaker = createCircuitBreaker(svc.submitBreaker);
  const submitBreakerRetryAfter = String(Math.ceil((svc.submitBreaker?.cooldownMs ?? 60_000) / 1000));
  /** `callerStrings` are THIS request's own (its submissionId and parties), so
   *  a caller can only ever hide its own failure, never count someone else's. */
  const isOurTrafficVerdict = (err: unknown, callerStrings: readonly string[]): boolean => {
    const e = err as { code?: unknown; status?: unknown; responseBody?: unknown; message?: unknown } | null;
    if (e?.code !== "HTTP_ERROR" || typeof e.status !== "number" || e.status < 500) return false;
    let text = typeof e.responseBody === "string" ? e.responseBody : typeof e.message === "string" ? e.message : "";
    for (const s of callerStrings) if (s) text = text.split(s).join("");
    text = text.replace(/"correlationId"\s*:\s*"[^"]*"/g, "");
    return /traffic|OUT_OF_QUOTA/i.test(text);
  };
  /** The parties a caller-supplied partySignatures names. Read defensively:
   *  the body is unvalidated, and a non-array here must reach the participant
   *  (which refuses it with a 4xx) rather than throw on our side. */
  const signingParties = (partySignatures: unknown): string[] => {
    const sigs = (partySignatures as { signatures?: unknown } | null | undefined)?.signatures;
    if (!Array.isArray(sigs)) return [];
    return sigs.map((s) => {
      const p = (s as { party?: unknown } | null)?.party;
      return typeof p === "string" ? p : "";
    });
  };
  /**
   * THE LINE PAST WHICH A RELAY SUBMISSION SPENDS: breaker, then the global
   * arm. Call immediately before the participant is asked to execute. Returns
   * a give-back for a submission the participant then refused outright (a
   * definite 4xx, nothing sequenced): junk the participant rejects on sight
   * must not hold the minute shared with everyone who does pay.
   * `giveBack("shared")` is for bytes the relay refused itself: the caller keeps paying its own share.
   *
   * Both refusals answer 429, never 5xx. The wallet reads a 5xx on a
   * submitting route as "this may have committed, check the balance before
   * retrying"; nothing was submitted here, and 429 says exactly that.
   */
  const submitSpend = (
    req: FastifyRequest,
    reply: FastifyReply,
    where: string
  ): false | ((only?: "shared") => void) => {
    const now = Date.now();
    if (submitBreaker.isOpen(now)) {
      // Error, not warn, as on /settle: our traffic is probably gone.
      req.log.error({ where }, "wallet relay: traffic breaker OPEN — submission refused, nothing submitted");
      svc.metrics?.recordRateLimited("relay_submit");
      reply
        .code(429)
        .header("Retry-After", submitBreakerRetryAfter)
        .send({
          error: "facilitator_traffic_unavailable",
          detail: "the relay is pausing submissions while its ledger traffic recovers; nothing was submitted",
        });
      return false;
    }
    const netKey = `submit-global:net:${ipBucket(clientIp(req))}`;
    const trustedIdx = trustedKeyIndex(req, svc.trustedKeys);
    // Bucket by position: the key itself never becomes a map key or a log field.
    const trustedKey = `submit-global:trusted:${trustedIdx}`;
    const keys =
      trustedIdx !== -1
        ? [{ key: trustedKey, max: submitTrustedKeyShare }]
        : [
            { key: "submit-global:anonymous", max: submitAnonShare },
            { key: netKey, max: submitNetShare },
          ];
    if (!submitLimiter.allowKeys(keys, now)) {
      if (trustedIdx !== -1 && !submitLimiter.peek(trustedKey, now, submitTrustedKeyShare)) {
        // This key's own share: a partner's burst, not an attack. No strike.
        req.log.warn(
          { where, trustedKey: trustedIdx, share: submitTrustedKeyShare },
          "wallet relay: this key's share of the submission minute is used up — nothing submitted"
        );
        svc.metrics?.recordRateLimited("relay_submit");
        reply
          .code(429)
          .header("Retry-After", "60")
          .send({ error: "too many submissions for this key; nothing was submitted" });
        return false;
      }
      if (trustedIdx === -1 && !submitLimiter.peek(netKey, now, submitNetShare)) {
        // This network's share. No strike (see submitNetShare): refused, not
        // punished, like the daily onboarding shares.
        req.log.warn(
          { where, network: ipBucket(clientIp(req)), share: submitNetShare },
          "wallet relay: this network's share of the submission minute is used up — nothing submitted"
        );
        svc.metrics?.recordRateLimited("relay_submit");
        reply
          .code(429)
          .header("Retry-After", "60")
          .send({ error: "too many submissions from this network; nothing was submitted" });
        return false;
      }
      // Error, not warn: each network's share refuses one abuser long before
      // this, so reaching it is a distributed attempt or a real surge.
      req.log.error(
        { where, cap: svc.submitRateMaxGlobal, trusted: isTrusted(req) },
        "wallet relay: GLOBAL submission budget exhausted — nothing submitted"
      );
      svc.metrics?.recordRateLimited("relay_submit");
      reply
        .code(429)
        .header("Retry-After", "60")
        .send({ error: "relay submissions are rate-limited facilitator-wide; nothing was submitted" });
      return false;
    }
    let given = false;
    return (only) => {
      if (given) return;
      given = true;
      submitLimiter.release(only === "shared" ? keys.filter((k) => k.key === "submit-global:anonymous") : keys, now);
    };
  };
  /** After the participant answered a relay submission: feed the breaker, and
   *  give the global slot back when nothing can have been sequenced. */
  const noteSubmitFailure = (err: unknown, giveBack: () => void, callerStrings: readonly string[]): void => {
    if (isOurTrafficVerdict(err, callerStrings)) submitBreaker.recordTrafficFailure(Date.now());
    if (provesNothingCommitted(err)) giveBack();
  };

  /**
   * Per-IP bound for the routes that had none: onboard/prepare,
   * onboard/finalize, submit/prepare, and the two self-preapproval prepares
   * (each route its own key). They are anonymous in production
   * (authed() is inert without CANTON_X402_AGENT_WALLET_KEY, which an
   * out-of-box agent could not present anyway), and onboard/finalize writes
   * permanent topology under our participant on our traffic. Keyed on the
   * caller, not on a body field: every body field here is caller-asserted, so
   * a per-party key would be a budget a stranger could spend — the same
   * lesson the pay/prepare cap already learned.
   */
  const onboardLimiter = createSlidingWindowLimiter({
    maxPerPayer: svc.submitRateMaxPerKey ?? 60,
    // A GLOBAL arm, unlike the per-payer budgets elsewhere in this file.
    //
    // I added the per-IP cap above and stopped there, which bounds nothing
    // that matters: `onboard/finalize` allocates a PERMANENT party, writes
    // topology to the Global Synchronizer on our traffic, and takes a
    // user-rights slot — all shared, none of it per-caller. Per-IP admission
    // control over a shared resource costs an attacker one extra IP per
    // bucket and costs us one permanent allocation every time. The route is
    // anonymous in production, so that is the whole price.
    //
    // The per-payer limiters here genuinely must NOT have a global arm (one
    // payer looping would deny prepares to everyone). That reasoning does not
    // transfer: there is no payer here, and the resource is not divisible.
    // /settle already carries a global arm for exactly this reason.
    maxGlobal: svc.onboardRateMaxGlobal ?? 60,
    windowMs: 60_000,
  });
  /**
   * ABSOLUTE daily ceiling on allocations, across everyone. The per-minute
   * global above bounds the burst; this bounds the TOTAL over 24h. Without it a
   * script pacing just under the minute cap has no daily limit and, over ~12h,
   * can exhaust the participant's user-rights slots (Canton default 1000) and
   * lock onboarding for every user. Its global arm is the ceiling, its keys
   * are the shares below; charged at spend, for the same reasons as
   * onboardLimiter. `<= 0` disables the ceiling, and with it the shares that
   * are not set explicitly.
   */
  const onboardDailyLimiter = createSlidingWindowLimiter({
    maxPerPayer: 0,
    maxGlobal: svc.onboardDailyMax ?? 0,
    windowMs: 86_400_000,
  });
  /**
   * The ceiling's keys split the day. Callers without a trusted key get a
   * share of it and a cap per network inside the share; trusted callers (the
   * hosted MCP, pay-proxy) get a share of their own. Without them one IP at
   * its 10 a minute used up the whole day in 20 minutes, and every new wallet
   * was refused until the next day. Keys of the ceiling's own limiter, so a
   * refusal by the ceiling or by any share spends none of them.
   */
  const dailyShare = (explicit: number | undefined): number =>
    explicit ?? Math.floor((svc.onboardDailyMax ?? 0) * 0.75);
  const onboardDailyPerIp = svc.onboardDailyMaxPerIp ?? 20;
  const onboardDailyKeys = (req: FastifyRequest): { key: string; max: number }[] =>
    isTrusted(req)
      ? [{ key: "onboard-day:trusted", max: dailyShare(svc.onboardDailyMaxTrusted) }]
      : [
          { key: "onboard-day:anonymous", max: dailyShare(svc.onboardDailyMaxAnonymous) },
          { key: `onboard-day:net:${ipBucket(clientIp(req))}`, max: onboardDailyPerIp },
        ];
  /**
   * What may come back per 24h: the ceiling across everyone, each channel's
   * share, and the network cap per network for callers without a trusted key.
   * Past it a failure counts as spent, so neither junk nor timeouts that did
   * allocate can multiply the day.
   */
  const onboardRefundLimiter = createSlidingWindowLimiter({
    maxPerPayer: 0,
    maxGlobal: svc.onboardDailyMax ?? 0,
    windowMs: 86_400_000,
  });
  const refuseDaily = (req: FastifyRequest, reply: FastifyReply, now: number): false => {
    if (!onboardDailyLimiter.wouldAllow([], now)) {
      req.log.error(
        { dailyCap: svc.onboardDailyMax },
        "wallet relay: DAILY party-allocation limit reached — no party allocated"
      );
    } else {
      req.log.warn(
        { trusted: isTrusted(req), network: ipBucket(clientIp(req)), perNetwork: onboardDailyPerIp },
        "wallet relay: daily party-allocation share used up — no party allocated"
      );
    }
    reply
      .code(429)
      .header("Retry-After", "3600")
      .send({ error: "onboarding daily limit reached" });
    return false;
  };
  /**
   * Charge the global allocation budget — called ONLY immediately before the
   * allocation itself, never at admission.
   *
   * That split is this file's existing rule, and it is load-bearing: charging
   * the scarce budget on arrival lets a stream of well-formed nonsense, which
   * costs us only a decode, exhaust the budget for the requests that actually
   * spend. Admission is the per-IP cap above; this is the spend.
   */
  const onboardSpendAllowed = (
    req: FastifyRequest,
    reply: FastifyReply
  ): false | ((opts: { minute: boolean }) => void) => {
    const now = Date.now();
    const daily = onboardDailyKeys(req);
    // The day is checked before the minute is charged, and charged after it,
    // with no await in between. A request the day refuses spends no minute
    // slot (the minute is shared with the trusted callers), and a request the
    // minute refuses spends no day-long one.
    if (!onboardDailyLimiter.wouldAllow(daily, now)) return refuseDaily(req, reply, now);
    if (!onboardLimiter.allowKeys([], now)) {
      // Error, not warn: the per-IP caps refuse abusers long before this trips,
      // so reaching it means either a distributed attempt or a real surge — both
      // are things an operator wants to be told about, not a normal refusal.
      req.log.error(
        { cap: svc.onboardRateMaxGlobal },
        "wallet relay: GLOBAL party-allocation budget exhausted — no party allocated"
      );
      reply
        .code(429)
        .header("Retry-After", "60")
        .send({ error: "party allocation is rate-limited facilitator-wide" });
      return false;
    }
    // The ceiling and the caller's shares, in one atomic charge. Passed the
    // check above in this same tick, so it cannot refuse here.
    if (!onboardDailyLimiter.allowKeys(daily, now)) return refuseDaily(req, reply, now);
    // Gives the charge back, once, when the allocation failed before anything
    // was written: the day within the refund budget, the minute when asked.
    // Per channel too, as the day is split: junk without a key cannot use up
    // the refunds a hosted MCP outage needs.
    const refundKeys = isTrusted(req)
      ? [{ key: "onboard-refund:trusted", max: dailyShare(svc.onboardDailyMaxTrusted) }]
      : [
          { key: "onboard-refund:anonymous", max: dailyShare(svc.onboardDailyMaxAnonymous) },
          { key: `onboard-refund:net:${ipBucket(clientIp(req))}`, max: onboardDailyPerIp },
        ];
    let refunded = false;
    return ({ minute }) => {
      if (refunded) return;
      refunded = true;
      if (!onboardRefundLimiter.allowKeys(refundKeys, Date.now())) return;
      onboardDailyLimiter.release(daily, now);
      if (minute) onboardLimiter.release([], now);
    };
  };
  /** Per-IP cap for the two onboarding doors. Below the global minute cap on
   *  purpose: equal to it, one caller could take the whole facilitator-wide
   *  minute budget without a single per-IP refusal, so without a strike. A
   *  trusted request has none (0); the global caps at spend still hold it. */
  const onboardIpCap = (req: FastifyRequest): number =>
    ipCap(req, svc.onboardRateMaxPerIp ?? svc.submitRateMaxPerKey ?? 60);
  const onboardAllowed = (
    req: FastifyRequest,
    reply: FastifyReply,
    where: string,
    cap: number
  ): boolean => {
    // An IP already in the abuse cooldown is refused up front, before any work.
    if (penaltyBlocked(req, reply, where)) return false;
    if (cap <= 0) return true;
    if (
      onboardLimiter.allowKeys(
        [{ key: `${where}|${clientIp(req)}`, max: cap }],
        Date.now(),
        false
      )
    ) {
      return true;
    }
    // Repeated per-IP refusals here are what escalate into a temporary ban.
    strikeAbuse(req);
    req.log.warn({ where, cap }, "wallet relay: onboarding rate-limited");
    reply
      .code(429)
      .header("Retry-After", "60")
      .send({ error: "too many onboarding requests" });
    return false;
  };

  const prepareWasteLimiter = createSlidingWindowLimiter({
    maxPerPayer: tfPay?.wasteMax ?? 0,
    // No global arm: this budget is per payer by construction. One payer
    // looping must not be able to refuse prepares for everyone else — that
    // would hand any client a denial of service against the whole relay.
    maxGlobal: 0,
    windowMs: tfPay?.wasteWindowMs ?? 300_000,
  });
  /** pay/prepare admissions per minute (see the route). Every key carries its
   *  own cap; no global arm, for the reason prepareWasteLimiter has none. */
  const payPrepareLimiter = createSlidingWindowLimiter({ maxPerPayer: 0, maxGlobal: 0, windowMs: 60_000 });

  /**
   * THE CANTON COIN FACTORY RESOLVE, CACHED PER RECEIVER FOR A FEW SECONDS.
   *
   * What the SV Scan answers depends on the receiver and on DSO-wide state, not
   * on who pays or how much. Read off three MainNet TransferFactory_Transfer
   * transactions in agent-wallet's fixtures (direct delivery, a distinct
   * provider, a self-provider): the context they carry is the factory
   * (ExternalPartyAmuletRules), the receiver's TransferPreapproval, its
   * provider's FeaturedAppRight and the ExternalPartyConfigState, nothing of
   * the sender's. The payer's own holdings travel in the transfer argument,
   * not in the context, and the SV Scan ignores them (tx.ts). So payers of one
   * merchant can share one answer.
   *
   * Only briefly, because those contracts do change: a renewed preapproval or a
   * new config state makes a cached answer stale, and a transaction built on it
   * fails at execution with inactive contracts. Nothing moves then, and the
   * payer prepares again; the uncached path already lives with the same window
   * between prepare and execute (up to executeBefore), so 5 s adds little. Not
   * for a registry token: a DA Registry Utility reads the inputs.
   */
  type AmuletFactoryAnswer = {
    factoryId: string;
    choiceContext: { choiceContextData: unknown; disclosedContracts: DisclosedContract[] };
  };
  const AMULET_FACTORY_TTL_MS = 5_000;
  const AMULET_FACTORY_CACHE_MAX = 1_024;
  const amuletFactoryCache = new Map<string, { at: number; f: AmuletFactoryAnswer }>();
  const amuletFactoryFor = (receiver: string, now: number): AmuletFactoryAnswer | undefined => {
    const hit = amuletFactoryCache.get(receiver);
    if (!hit) return undefined;
    if (now - hit.at < AMULET_FACTORY_TTL_MS) return hit.f;
    amuletFactoryCache.delete(receiver);
    return undefined;
  };
  const rememberAmuletFactory = (receiver: string, f: AmuletFactoryAnswer, now: number): void => {
    amuletFactoryCache.delete(receiver);
    amuletFactoryCache.set(receiver, { at: now, f });
    while (amuletFactoryCache.size > AMULET_FACTORY_CACHE_MAX) {
      const oldest = amuletFactoryCache.keys().next().value;
      if (oldest === undefined) break;
      amuletFactoryCache.delete(oldest);
    }
  };

  /**
   * EVERY CIP-56 TOKEN'S HOLDINGS, READ THE ONE WAY THE STANDARD GUARANTEES.
   *
   * A registry token's concrete Holding template is the issuer's own, so it
   * cannot be pinned by name; what the token standard DOES guarantee is the
   * `Splice.Api.Token.HoldingV1:Holding` interface with its view. Query by the
   * interface, keep the view, and a single read serves any instrument.
   *
   * Shared on purpose. This is the read `pay` already makes inside
   * selectPartyInputs; `balance`, `withdraw` and `merge` used to get their
   * inputs from /balance instead, which enumerates `Splice.Amulet:Amulet` by
   * TEMPLATE — so an agent holding USDCx could pay with it and could not see
   * it. Four commands with one root cause, fixed in one place rather than four.
   *
   * `instrument` undefined returns every instrument's holdings (for a balance
   * listing), or with `registryOnly` every one but Canton Coin; set, only that
   * instrument's — owned by the party, locked ones flagged.
   */
  type HoldingRow = { cid: string; amount: string; admin: string; id: string; locked: boolean };
  type AcsEvent = Awaited<ReturnType<WalletRelayServices["client"]["queryActiveContracts"]>>[number];
  /** A HoldingV1 row with the event it came from (its template decides the
   *  holding's class; the view's own labels never do). */
  type ViewedRow = HoldingRow & { event: AcsEvent };
  type Instrument = { admin: string; id: string };
  type LedgerClient = WalletRelayServices["client"];
  const holdingV1Filter = (party: string): ActiveContractsFilter => ({
    filtersByParty: {
      [party]: {
        cumulative: [
          {
            identifierFilter: {
              InterfaceFilter: {
                value: {
                  interfaceId: HOLDING_V1_INTERFACE,
                  includeInterfaceView: true,
                  includeCreatedEventBlob: false,
                },
              },
            },
          },
        ],
      },
    },
  });
  /** Canton Coin is a holding of the Amulet templates. Decided by TEMPLATE, so
   *  a registry token that calls itself "Amulet" is still a registry token. */
  const isCantonCoinEvent = (e: AcsEvent): boolean =>
    AMULET_RE.test(e.templateId ?? "") || LOCKED_AMULET_RE.test(e.templateId ?? "");
  const strip = ({ cid, amount, admin, id, locked }: ViewedRow): HoldingRow => ({
    cid,
    amount,
    admin,
    id,
    locked,
  });
  /** Which rows of a read answer the question: one instrument, the registry
   *  tokens (everything but Canton Coin), or everything. */
  const wantedRow =
    (instrument: Instrument | undefined, registryOnly: boolean) =>
    (r: ViewedRow): boolean =>
      instrument
        ? r.admin === instrument.admin && r.id === instrument.id
        : !registryOnly || !isCantonCoinEvent(r.event);
  const readHoldingsV1 = async (
    party: string,
    instrument?: Instrument,
    registryOnly = false
  ): Promise<HoldingRow[]> =>
    viewedRowsOf(
      await (await ledgerFor(party)).client.queryActiveContracts(holdingV1Filter(party)),
      party
    )
      .filter(wantedRow(instrument, registryOnly))
      .map(strip);
  /** Canton Coin (`Amulet` of the DSO), not Canton Coin, or cannot tell (the
   *  DSO lookup failed): a read of the last kind is not narrowed. */
  const cantonCoinClass = async (instrument: Instrument): Promise<"yes" | "no" | "unknown"> => {
    if (instrument.id !== "Amulet") return "no";
    try {
      return instrument.admin === (await getDso()) ? "yes" : "no";
    } catch {
      return "unknown";
    }
  };
  /**
   * The BOUNDED read behind `/holdings?slice=1` and payment input selection,
   * NARROWED to the class of holdings asked for, so that `complete` says
   * whether THAT class is listed in full — not whether the whole wallet fits in
   * one participant read. A wallet with thousands of Canton Coin dust holdings
   * and three USDCx reads USDCx complete.
   *
   * How far the narrowing goes is set by what the participant's ACS filter can
   * express: per party, a UNION of template and interface filters. It can name
   * templates; it cannot exclude one. Hence:
   *
   *  - Canton Coin is its two templates, Amulet and LockedAmulet, read by
   *    template (createArgument). Exact: other tokens never count against it.
   *  - A registry token is read through the HoldingV1 interface, the one way to
   *    get its view. When that read comes back full — and it also returns every
   *    Amulet, so Canton Coin dust fills it — the read is narrowed to the
   *    token's holding TEMPLATE: learned from the token's own holdings in view,
   *    or, for a configured registrar (all of which run the DA Registry
   *    Utility), the Utility's holding template. A template read returns no
   *    interface view, so the holdings it finds beyond the interface slice get
   *    their views by contract id, at most MAX_HOLDING_VIEW_LOOKUPS of them.
   *    `complete` then means the narrowed read was not full and every holding
   *    it found has a HoldingV1 view (a lookup that comes back without one is
   *    not found). The two ACS reads are taken one after the other, so the
   *    later template read decides which holdings of its templates are live: a
   *    holding the interface slice showed but the template read no longer
   *    lists was spent in between and is left out, never counted next to its
   *    change.
   *
   * What remains incomplete, and is reported as incomplete (never as a short
   * balance): tokens of one registry share its holding template, so a full
   * slice of one DA-registry token (CBTC dust, say) still leaves another
   * (USDCx) incomplete; a token of an unconfigured registrar none of whose
   * holdings are in view has no template to narrow to; and a participant
   * without the Utility's package refuses the template read. With
   * `registryOnly` the class is every non-Canton-Coin holding, narrowed over
   * the registry templates in view plus, when any registrar is configured,
   * the Utility's — a registrar whose template is neither, with every holding
   * beyond the interface slice, is the one thing such a read cannot see.
   *
   * A timeout, transport failure or 5xx in any of these reads is thrown (the
   * route answers 502), never folded into `complete:false`: a caller must be
   * able to tell "cannot list it all" from "ask again".
   *
   * A client without the bounded read keeps the plain one (complete, or 413).
   */
  const readHoldingsSlice = async (
    party: string,
    instrument?: Instrument,
    registryOnly = false
  ): Promise<{ rows: HoldingRow[]; complete: boolean }> => {
    const { client } = await ledgerFor(party);
    if (!client.queryActiveContractsSlice) {
      return { rows: await readHoldingsV1(party, instrument, registryOnly), complete: true };
    }
    const cc = instrument ? await cantonCoinClass(instrument) : "no";
    if (instrument && cc === "yes") {
      const s = await queryActiveContractsBounded(
        client,
        templatesFilter(party, [AMULET_TEMPLATE, LOCKED_AMULET_TEMPLATE])
      );
      return { rows: amuletRowsOf(s.events, party, instrument.admin), complete: s.complete };
    }
    const wanted = wantedRow(instrument, registryOnly);
    const view = await queryActiveContractsBounded(client, holdingV1Filter(party));
    const inView = viewedRowsOf(view.events, party);
    // Complete already, or a question about every instrument (nothing to
    // narrow to), or "Amulet" with the DSO unknown: the interface read is the
    // answer.
    if (view.complete || (!instrument && !registryOnly) || cc === "unknown") {
      return { rows: inView.filter(wanted).map(strip), complete: view.complete };
    }
    const narrowed = await registryHoldingsBeyond(client, party, view.events, inView, instrument);
    if (!narrowed) return { rows: inView.filter(wanted).map(strip), complete: false };
    return { rows: narrowed.rows.filter(wanted).map(strip), complete: narrowed.complete };
  };
  /**
   * The registry holdings a full HoldingV1 slice could not reach: a template
   * read of the asked registry class, then a HoldingV1 view by contract id for
   * each holding it lists that the slice did not. `rows` is the slice's rows
   * still live by that (later) template read plus the ones looked up.
   * Undefined when the class has no template to narrow to, the participant
   * refuses the template read, or the client cannot narrow (see
   * readHoldingsSlice).
   */
  const registryHoldingsBeyond = async (
    client: LedgerClient,
    party: string,
    viewEvents: readonly AcsEvent[],
    inView: readonly ViewedRow[],
    instrument: Instrument | undefined
  ): Promise<{ rows: ViewedRow[]; complete: boolean } | undefined> => {
    if (!client.getEventsByContractId) return undefined;
    const registryInView = inView.filter((r) => !isCantonCoinEvent(r.event));
    const refsOf = (rows: readonly ViewedRow[]): Set<string> =>
      new Set(rows.map((r) => templateRefOf(r.event)).filter((t): t is string => t !== undefined));
    // The Utility's holding template, by the package name the participant
    // itself reports when one of its holdings is in view.
    const utilityTemplate =
      [...refsOf(registryInView)].find((t) => REGISTRY_UTILITY_HOLDING_RE.test(t)) ??
      REGISTRY_UTILITY_HOLDING_TEMPLATE;
    const configured = (admin: string): boolean => Boolean(svc.tokenRegistries?.[admin]);
    let templates: Set<string>;
    if (instrument) {
      templates = refsOf(
        registryInView.filter((r) => r.admin === instrument.admin && r.id === instrument.id)
      );
      if (templates.size === 0 && configured(instrument.admin)) templates.add(utilityTemplate);
    } else {
      // Every registry template in view, AND the Utility's whenever a registrar
      // is configured: a non-Utility token in view must not hide the
      // configured tokens (USDCx, CBTC) that lie wholly beyond the slice.
      templates = refsOf(registryInView);
      if (Object.keys(svc.tokenRegistries ?? {}).length > 0) templates.add(utilityTemplate);
    }
    if (templates.size === 0) return undefined;
    let narrowed: { events: AcsEvent[]; complete: boolean };
    try {
      narrowed = await queryActiveContractsBounded(client, templatesFilter(party, [...templates]));
    } catch (err) {
      // A refusal (e.g. a participant that does not have the Utility's
      // package): the interface slice stays the answer, incomplete. Anything
      // else — a timeout, a 5xx — is not an answer at all: thrown, so the
      // caller gets a retryable 502 instead of a lower bound.
      if (!isParticipantRefusal(err)) throw err;
      app.log.warn(
        { party, templates: [...templates], err: err instanceof Error ? err.message : String(err) },
        "holdings: narrowed registry read refused; answering the HoldingV1 slice as incomplete"
      );
      return undefined;
    }
    // The template read came AFTER the interface read: a holding of these
    // templates the slice showed but the template read no longer lists was
    // spent in between. Leave it out — counted, it would sit next to its own
    // change output. (Dropping can only lower an answer; an incomplete one
    // stays a lower bound.)
    const live = new Set(narrowed.events.map((e) => e.contractId));
    const inViewLive = inView.filter((r) => {
      const t = templateRefOf(r.event);
      return t === undefined || !templates.has(t) || live.has(r.cid);
    });
    const seen = new Set(viewEvents.map((e) => e.contractId));
    const missing = narrowed.events
      .map((e) => e.contractId)
      .filter((cid) => Boolean(cid) && !seen.has(cid));
    const toLook = missing.slice(0, MAX_HOLDING_VIEW_LOOKUPS);
    const found = await holdingViewsByCid(client, party, toLook);
    return {
      rows: [...inViewLive, ...viewedRowsOf(found, party)],
      complete: narrowed.complete && found.length === missing.length,
    };
  };
  /** A created event that carries a HoldingV1 view — what a by-id lookup must
   *  return to count as found. */
  const hasHoldingView = (e: AcsEvent): boolean =>
    e.interfaceViews?.some(
      (v) => v.interfaceId.endsWith(HOLDING_V1_VIEW_SUFFIX) && v.viewValue != null
    ) ?? false;
  /**
   * Views fetched by contract id, kept across reads: party + cid -> the
   * created event, trimmed to what viewedRowsOf reads. A contract's view never
   * changes, and whether it is still LIVE is never taken from here — only a
   * cid the template read lists right now is looked up at all — so a swap
   * polling, or a caller looping on /holdings, costs the participant two
   * ACS reads instead of one lookup per holding each time. Oldest out first.
   */
  const holdingViewCache = new Map<string, AcsEvent>();
  /** HoldingV1 views of these contracts, one by-id lookup each (a few at a
   *  time, cached), in the order asked. A contract the participant reports
   *  not found (a 4xx), archived, or without a HoldingV1 view is left out —
   *  the caller counts it as not seen. Any other failure (timeout, transport,
   *  5xx) is thrown: it says nothing about the holding. */
  const holdingViewsByCid = async (
    client: LedgerClient,
    party: string,
    cids: readonly string[]
  ): Promise<AcsEvent[]> => {
    const lookup = client.getEventsByContractId!.bind(client);
    const out: Array<AcsEvent | undefined> = new Array(cids.length);
    let next = 0;
    let failed: { err: unknown } | undefined;
    let viewless = 0;
    const worker = async (): Promise<void> => {
      while (next < cids.length && !failed) {
        const i = next++;
        const key = `${party}\n${cids[i]!}`;
        const cached = holdingViewCache.get(key);
        if (cached) {
          out[i] = cached;
          continue;
        }
        try {
          const r = await lookup({
            contractId: cids[i]!,
            requestingParties: [party],
            interfaceViews: [HOLDING_V1_INTERFACE],
          });
          if (!r.created || r.archived) continue;
          if (!hasHoldingView(r.created)) {
            viewless++;
            continue;
          }
          const e: AcsEvent = {
            ...r.created,
            createArgument: {},
            interfaceViews: r.created.interfaceViews!.filter((v) =>
              v.interfaceId.endsWith(HOLDING_V1_VIEW_SUFFIX)
            ),
          };
          out[i] = e;
          holdingViewCache.set(key, e);
          if (holdingViewCache.size > HOLDING_VIEW_CACHE_MAX) {
            holdingViewCache.delete(holdingViewCache.keys().next().value!);
          }
        } catch (err) {
          if (!isParticipantRefusal(err)) failed ??= { err };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(HOLDING_VIEW_LOOKUP_CONCURRENCY, cids.length) }, worker)
    );
    if (failed) throw failed.err;
    if (viewless > 0) {
      app.log.warn(
        { party, viewless, looked: cids.length },
        "holdings: by-id lookups returned holdings without a HoldingV1 view; counted as not seen (answer incomplete)"
      );
    }
    return out.filter((e): e is AcsEvent => e !== undefined);
  };
  /** Canton Coin rows from an Amulet / LockedAmulet TEMPLATE read: the same
   *  numbers the HoldingV1 view carries (its amount is the initial amount),
   *  owned by the party and issued by this DSO. */
  function amuletRowsOf(events: readonly AcsEvent[], party: string, dso: string): HoldingRow[] {
    const rows: HoldingRow[] = [];
    for (const e of events) {
      const locked = LOCKED_AMULET_RE.test(e.templateId ?? "");
      if (!locked && !AMULET_RE.test(e.templateId ?? "")) continue;
      const arg = e.createArgument as { amulet?: unknown } | undefined;
      const amulet = (locked ? arg?.amulet : arg) as
        | { dso?: unknown; owner?: unknown; amount?: { initialAmount?: unknown } }
        | undefined;
      const amount =
        typeof amulet?.amount?.initialAmount === "string" ? amulet.amount.initialAmount : "0";
      if (!e.contractId || amulet?.owner !== party || amulet?.dso !== dso) continue;
      if (!positiveDecimal(amount)) continue;
      rows.push({ cid: e.contractId, amount, admin: dso, id: "Amulet", locked });
    }
    return rows;
  }
  function viewedRowsOf(events: readonly AcsEvent[], party: string): ViewedRow[] {
    const rows: ViewedRow[] = [];
    for (const e of events) {
      const view = e.interfaceViews?.find((v) =>
        v.interfaceId.endsWith(":Splice.Api.Token.HoldingV1:Holding")
      )?.viewValue as
        | {
            owner?: string;
            instrumentId?: { admin?: string; id?: string };
            amount?: string;
            lock?: unknown;
          }
        | undefined;
      // Ledger Decimal kept as the STRING the view carries — a Number round
      // trip can read one atomic more than exists.
      const amount = typeof view?.amount === "string" ? view.amount : "0";
      const admin = view?.instrumentId?.admin ?? "";
      if (!e.contractId || view?.owner !== party || admin.length === 0) continue;
      if (!positiveDecimal(amount)) continue;
      rows.push({
        cid: e.contractId,
        amount,
        admin,
        id: view.instrumentId?.id ?? "",
        locked: view.lock !== null && view.lock !== undefined,
        event: e,
      });
    }
    return rows;
  }

  /**
   * Input holdings already handed to a prepare whose transfer can still
   * execute: cid -> the moment its executeBefore passes.
   *
   * Selection reads the ACS and remembered nothing, so two prepares for one
   * party that overlap in time picked the SAME holdings. Both callers got a
   * valid signed transfer over one Amulet; the ledger settles one and refuses
   * the other, and that refusal used to reach the client as the ambiguous
   * `invalid_exact_canton_execute_failed` — the code it stops dead on. A
   * collision the relay handed out itself became a payment that needed a human
   * to reconcile. (settle.ts now names the refusal for what it is, which makes
   * the loser retryable; this stops manufacturing the collision in the first
   * place.)
   *
   * The relay is the only place this is done: the wallet sends no inputs of its
   * own for a payment, it signs what pay/prepare selected. The property that
   * matters most: when nothing free covers the amount, selection FALLS BACK to
   * the full set rather than refusing. A payer with one Amulet behaves exactly
   * as before — no prepare that succeeds today starts failing, and an abandoned
   * prepare never locks a funded wallet out of its own money. The gain is the
   * multi-holding case, where two concurrent payments now get disjoint inputs
   * and both settle.
   *
   * TTL = the prepare's own executeBefore horizon (≤ maxExecuteBeforeSeconds);
   * past it the transfer cannot settle. A settled transfer needs no release —
   * its input is archived and never comes back from an ACS read.
   */
  const reservedInputs = new Map<string, number>();

  /** Largest-first input selection for the AGENT party, with the same fee
   *  headroom the faucet uses. Returns everything selected plus the party's
   *  scanned total so the route can report an honest insufficient error.
   *
   *  ONE bounded read, whatever the party holds: never the plain read first
   *  and the bounded one after its 413, which for a party known to exceed the
   *  cap failed on every prepare before doing the read that works. Canton
   *  Coin reads the Amulet template; a registry token reads readHoldingsSlice,
   *  narrowed to that token. When the read comes back incomplete (only part of
   *  that class is listed), selection works from what it lists and spends at
   *  most MAX_TRANSFER_INPUTS_* holdings (the 256-node transaction cap).
   *  `mergeRequired` says the amount could not be covered for one of those two
   *  reasons — the funds may well be there, but not reachable in one transfer
   *  until the payer merges — so the route must not answer "insufficient
   *  holdings". */
  const selectPartyInputs = async (
    party: string,
    wantCc: number,
    reserveForMs: number,
    /** Non-Amulet CIP-56 instrument to spend. When set, holdings are read via
     *  the HoldingV1 interface view and filtered to this {admin,id}; otherwise
     *  the Amulet template path (unchanged) is used. */
    instrument?: Instrument
  ): Promise<{ cids: string[]; totalCc: number; mergeRequired: boolean }> => {
    let holdings: Array<{ cid: string; amount: number }>;
    let complete: boolean;
    if (instrument) {
      // One read for every registry token — see readHoldingsSlice. Unlocked
      // only: a locked holding cannot be an input.
      const read = await readHoldingsSlice(party, instrument);
      complete = read.complete;
      holdings = read.rows
        .filter((h) => !h.locked)
        // Number only for ORDERING and the insufficient-funds message; the
        // exact amounts never leave this selection.
        .map((h) => ({ cid: h.cid, amount: Number(h.amount) }))
        .sort((a, b) => b.amount - a.amount);
    } else {
      const { client } = await ledgerFor(party);
      const read = await queryActiveContractsBounded(
        client,
        templatesFilter(party, [AMULET_TEMPLATE])
      );
      complete = read.complete;
      holdings = read.events
        .map((e) => ({
          cid: e.contractId,
          amount: Number(
            (e.createArgument as { amount?: { initialAmount?: string } } | undefined)
              ?.amount?.initialAmount ?? 0
          ),
        }))
        .filter((h) => Boolean(h.cid) && h.amount > 0)
        .sort((a, b) => b.amount - a.amount);
    }
    // The input cap applies to an INCOMPLETE read only. A complete read keeps
    // the old behaviour (every holding it needs); an incomplete one must
    // choose, and a choice has to stay under the 256-node transaction cap.
    const maxInputs = complete
      ? Number.POSITIVE_INFINITY
      : instrument
        ? MAX_TRANSFER_INPUTS_REGISTRY
        : MAX_TRANSFER_INPUTS_AMULET;
    // Amulet carries a per-transfer fee, so the selection needs a little
    // headroom over the exact amount; a generic CIP-56 token has no such fee in
    // the standard, so pick to the exact amount.
    const headroom = instrument ? 0 : 0.01;
    // FROM HERE TO THE RETURN THERE IS NO `await`, AND THAT IS THE POINT.
    //
    // Reading the reservations and writing them back has to be one indivisible
    // step. Both concurrent requests already share this ACS snapshot; if the
    // second could suspend between "these look free" and "they are mine now",
    // it would re-derive the first one's answer and we would be back to two
    // transfers over one Amulet. Node runs a synchronous block to completion,
    // so keeping the read-modify-write synchronous makes it atomic — no lock,
    // no ordering assumption.
    const now = Date.now();
    for (const [cid, until] of reservedInputs) {
      if (until <= now) reservedInputs.delete(cid);
    }
    const total = holdings.reduce((sum, h) => sum + h.amount, 0);
    // `covered` is what decides whether the reservation-aware answer is usable;
    // the cid list itself keeps the pre-existing shape (accumulate largest-first
    // until the amount plus fee headroom is met, or until the holdings run out —
    // the short case is rejected by the caller's insufficient-holdings check).
    const pick = (
      from: typeof holdings
    ): { cids: string[]; covered: boolean } => {
      const cids: string[] = [];
      let selected = 0;
      for (const h of from) {
        if (selected >= wantCc + headroom || cids.length >= maxInputs) break;
        cids.push(h.cid as string);
        selected += h.amount;
      }
      return { cids, covered: selected >= wantCc + headroom };
    };
    // Prefer holdings no sibling prepare is already spending; fall back to the
    // full set when those cannot cover the amount, which is exactly the
    // pre-existing behaviour.
    const free = pick(holdings.filter((h) => !reservedInputs.has(h.cid as string)));
    if (free.covered) {
      const until = now + reserveForMs;
      for (const cid of free.cids) reservedInputs.set(cid, until);
      return { cids: free.cids, totalCc: total, mergeRequired: false };
    }
    const all = pick(holdings);
    // Not coverable in one transfer, yet not provably short: either the funds
    // are spread over more holdings than one transfer may spend, or part of
    // the wallet lies beyond the slice we could read.
    const mergeRequired = !all.covered && (total >= wantCc + headroom || !complete);
    return { cids: all.cids, totalCc: total, mergeRequired };
  };

  app.post<{
    Body: {
      party?: string;
      receiver?: string;
      amount?: string;
      executeBeforeSeconds?: number;
      memo?: unknown;
      /** Payer-supplied venue-attribution meta (keys ending in `/venue`). Bounded
       *  + validated below; merged into the prepared transfer meta so an issuer's
       *  incentive program can attribute the payment. Cannot clobber x402.memo. */
      venueMeta?: unknown;
      /** Non-Amulet CIP-56 instrument to pay in. Omit for Canton Coin — the
       *  relay then uses admin=DSO, id="Amulet". Its admin must be present in
       *  CANTON_X402_TOKEN_REGISTRIES or the request is rejected. */
      instrumentId?: { admin: string; id: string };
    };
  }>("/v1/wallet/pay/prepare", async (req, reply) => {
    if (!authed(req, reply)) return;
    if (penaltyBlocked(req, reply, "pay/prepare")) return;
    // A named instrument with no configured registry is a hard error, not a
    // silent Amulet payment for the wrong asset (mirrors resolve/transfer-factory).
    const reqInstrument = req.body?.instrumentId;
    if (reqInstrument?.admin && !svc.tokenRegistries?.[reqInstrument.admin]) {
      return reply.code(400).send({
        error: "no registry configured for this instrument admin",
        admin: reqInstrument.admin,
      });
    }
    if (!tfPay) {
      return reply.code(503).send({ error: "transfer-factory pay disabled" });
    }
    // NAME THE REJECT IN THE LOG, not only in the response body.
    //
    // These branches were silent, and silence made a live signal
    // undiagnosable: on production this route answers 400 several times more
    // often than 200 — a handful of clients looping on input we refuse — and
    // the only way to learn WHICH branch was to redeploy for the answer. The
    // body already tells the client; the operator deserves the same sentence.
    // Info, not warn: a rejected input is normal traffic, and the reason to
    // log it is that the SHAPE of the rejections over time is the diagnosis.
    const badInput = (reason: string) => {
      req.log.info(
        {
          reason,
          party: party?.slice(0, MAX_PARTY_CHARS) ?? null,
          receiver: receiver?.slice(0, MAX_PARTY_CHARS) ?? null,
        },
        "pay/prepare rejected: bad input"
      );
      return reply.code(400).send({ error: reason });
    };
    const party = req.body?.party?.trim();
    const receiver = req.body?.receiver?.trim();
    const amount = req.body?.amount?.trim();
    if (!party || !receiver || !amount) {
      return badInput("party, receiver, amount required");
    }
    if (
      party.length > MAX_PARTY_CHARS ||
      receiver.length > MAX_PARTY_CHARS ||
      !FAUCET_PARTY_RE.test(party) ||
      !FAUCET_PARTY_RE.test(receiver)
    ) {
      return badInput("party or receiver is malformed");
    }
    if (party === receiver) {
      return badInput("receiver must differ from party (self-payment)");
    }
    if (!TF_AMOUNT_RE.test(amount) || Number(amount) <= 0) {
      return badInput("amount must be a positive Daml Decimal string");
    }
    // Optional merchant memo (PaymentRequirements.extra.memo): when present it
    // MUST be a non-empty string of at most 512 chars. It is stamped into the
    // transfer's `x402.memo` meta, which the payer signs, so the inline verify
    // can enforce it against the merchant's requirement.
    const rawMemo = req.body?.memo;
    let memo: string | undefined;
    if (rawMemo !== undefined) {
      if (typeof rawMemo !== "string") {
        return badInput("memo must be a string");
      }
      const trimmed = rawMemo.trim();
      if (trimmed.length === 0 || trimmed.length > 512) {
        return badInput("memo must be a non-empty string of at most 512 chars");
      }
      memo = trimmed;
    }
    // Optional venue-attribution meta: the PAYER's self-attested `/venue` tag(s),
    // merged into the prepared transfer meta below so a token issuer's incentive
    // program can attribute this payment. BOUNDED on this shared service so
    // pay/prepare can never become an arbitrary-meta injection vector: a small map
    // whose keys MUST end in `/venue` (which also structurally excludes x402.memo,
    // and the merge below puts the merchant memo last so it always wins).
    const rawVenue = req.body?.venueMeta;
    let venueMeta: Record<string, string> | undefined;
    if (rawVenue !== undefined) {
      if (typeof rawVenue !== "object" || rawVenue === null || Array.isArray(rawVenue)) {
        return badInput("venueMeta must be an object of string values");
      }
      const entries = Object.entries(rawVenue as Record<string, unknown>);
      if (entries.length > 4) return badInput("venueMeta may carry at most 4 keys");
      const out: Record<string, string> = {};
      for (const [k, v] of entries) {
        if (k.length === 0 || k.length > 64 || !k.endsWith("/venue")) {
          return badInput("each venueMeta key must be a string ending in '/venue' (<=64 chars)");
        }
        if (typeof v !== "string" || v.trim().length === 0 || v.length > 128) {
          return badInput("each venueMeta value must be a non-empty string (<=128 chars)");
        }
        out[k] = v;
      }
      if (Object.keys(out).length > 0) venueMeta = out;
    }
    const requested = Number(req.body?.executeBeforeSeconds);
    // FLOOR AT ONE SECOND. `Math.trunc(0.5)` is 0, which would produce a transfer
    // whose executeBefore is already in the past at the instant it is prepared —
    // dead on arrival. A fractional horizon is worth a floor rather than a
    // rounding so the prepared transfer is always settleable for at least a
    // second.
    const ebSeconds =
      Number.isFinite(requested) && requested > 0
        ? Math.min(
            Math.max(1, Math.trunc(requested)),
            tfPay.maxExecuteBeforeSeconds
          )
        : tfPay.defaultExecuteBeforeSeconds;
    // Budget check BEFORE the expensive part — that is the whole point. A
    // payer who has already burned its waste budget is refused without a DSO
    // lookup or an ACS query, so the loop stops costing participant work.
    // Retry-After names the window so a client that reads it can back off
    // instead of guessing.
    const wasteMax = tfPay.wasteMax ?? 0;
    const wasteWindowMs = tfPay.wasteWindowMs ?? 300_000;
    // KEY ON THE PAIR (party, caller IP) — never on the party alone.
    //
    // `party` is req.body.party: unauthenticated (authed() is a no-op unless
    // CANTON_X402_AGENT_WALLET_KEY is set, and it is not set on this
    // deployment) and validated for SHAPE only. Party ids are public — they
    // are the sender on every on-ledger payment. And TF_AMOUNT_RE accepts
    // fifteen integer digits, so `amount: "999999999999999"` reaches the
    // insufficient-holdings branch for ANY party, funded or not.
    //
    // Keyed on the party alone, that let a stranger spend a victim's budget
    // and lock the victim's own funded agent out of pay/prepare — which is the
    // only way the V3 path obtains a prepared transaction, so out of the money
    // path entirely, for ~nothing. I introduced that today; this removes it.
    //
    // Two SEPARATE buckets (party OR ip) would not fix it: the attacker fills
    // the party bucket and the victim is refused on that arm regardless of
    // their own IP. Only the composite lands the abuse in a bucket the victim
    // never touches, while a genuinely stuck client — one party looping from
    // one host, which is the case actually observed in production — still
    // fills its own.
    const wasteKey = `prepare-waste:${party}|${ipOrTrusted(req)}`;
    if (!prepareWasteLimiter.peek(wasteKey, Date.now(), wasteMax)) {
      req.log.warn(
        { party, receiver, wasteMax, wasteWindowMs },
        "pay/prepare refused: payer exhausted its wasted-prepare budget"
      );
      return reply
        .code(429)
        .header("Retry-After", String(Math.ceil(wasteWindowMs / 1000)))
        .send({
          error:
            "too many failed pay/prepare attempts for this party — fund the wallet, then retry",
        });
    }
    // ADMISSION, before the participant read and the Scan resolve. The waste
    // budget above only counts prepares that FAIL; a prepare that succeeds was
    // unlimited, and each one was a participant ACS read plus a priority Scan
    // read that the shared budget never refuses. Measured on this branch: 500
    // from one IP in a minute, all served, and the Scan window full for every
    // best-effort read. That read is now priority only for a payment-path
    // receiver (see the factory resolve below). The party is caller-asserted (any funded party works),
    // so the pair key holds one agent and the IP key holds the network.
    //
    // The network is an IPv4 address or an IPv6 /64 (ipBucket), as for the
    // submission shares: one host usually holds a whole /64, and keyed by
    // address it could take a fresh cap with every request.
    //
    // No strike, as for any share a NAT of honest agents can reach together.
    // A trusted key (the hosted MCP, the pay-proxy) is exempt, as everywhere.
    if (!isTrusted(req)) {
      const net = ipBucket(clientIp(req));
      const admitted = payPrepareLimiter.allowKeys(
        [
          { key: `pay-prepare:${party}|${net}`, max: svc.payPrepareRateMaxPerKey ?? 0 },
          { key: `pay-prepare-ip:${net}`, max: svc.payPrepareRateMaxPerIp ?? 0 },
        ],
        Date.now(),
        false
      );
      if (!admitted) {
        req.log.warn(
          { party: party.slice(0, MAX_PARTY_CHARS), network: net },
          "pay/prepare refused: caller over its per-minute admission"
        );
        return reply
          .code(429)
          .header("Retry-After", "60")
          .send({ error: "too many pay/prepare requests from this caller; retry in a minute" });
      }
    }
    try {
      // Amulet (default): admin=DSO, id="Amulet", resolved on the SV Scan.
      // Non-Amulet CIP-56 token: caller-supplied {admin,id}, resolved on its DA
      // Registry Utility (per-registrar path), inputs read via the HoldingV1
      // interface. The 400 guard above already rejected an admin with no registry.
      const registryBaseUrl = reqInstrument?.admin
        ? svc.tokenRegistries?.[reqInstrument.admin]
        : undefined;
      const admin = registryBaseUrl ? reqInstrument!.admin : await getDso();
      const id = registryBaseUrl ? reqInstrument!.id : "Amulet";
      const { cids, totalCc, mergeRequired } = await selectPartyInputs(
        party,
        Number(amount),
        ebSeconds * 1000,
        ...(registryBaseUrl ? ([{ admin, id }] as const) : ([] as const))
      );
      if (mergeRequired) {
        // The payer's own state, like the insufficient case below, and charged
        // the same way. Not "insufficient": the funds may be there, spread over
        // more holdings than one transfer can spend.
        prepareWasteLimiter.allowKeys(
          [{ key: wasteKey, max: wasteMax }],
          Date.now(),
          false
        );
        req.log.info(
          { party, receiver, instrument: `${admin}|${id}` },
          "pay/prepare rejected: payer must merge holdings first"
        );
        return reply.code(413).send({
          error: "pay/prepare: this wallet's holdings must be merged before it can pay this amount",
          code: "holdings_merge_required",
          party,
          detail:
            "the amount is spread over more holdings than one transfer can spend, or over more " +
            "than the participant lists in one read. Consolidate first: " +
            (registryBaseUrl
              ? `canton-agent-wallet merge --admin ${admin} --id ${id} (or --all-tokens; ` +
                `run plain \`canton-agent-wallet merge\` first if Canton Coin dust fills the wallet)`
              : "canton-agent-wallet merge"),
        });
      }
      if (totalCc < Number(amount)) {
        // LOG IT. This is the single most common answer this route gives on
        // production — measured: 1241 of 1259 prepares in one eight-minute
        // window — and it was invisible, so the traffic read as "clients
        // sending us garbage" when the truth is agents retrying a payment
        // their wallet cannot fund.
        //
        // It is also the expensive refusal. Unlike the input checks above it
        // costs a DSO lookup and a full ACS query against the payer party
        // before it can be reached (~60ms of participant work per attempt), and
        // a client looping on an unfunded wallet would drive unlimited
        // participant queries. Making it visible is the first half; the
        // wasted-prepare budget charged just below is the bound.
        // CHARGE. This refusal is the payer's own state, and reaching it cost
        // real participant work — exactly the waste the budget exists to bound.
        prepareWasteLimiter.allowKeys(
          [{ key: wasteKey, max: wasteMax }],
          Date.now(),
          false
        );
        req.log.info(
          { party, receiver, balanceCc: totalCc.toFixed(10), amountCc: amount },
          "pay/prepare rejected: insufficient holdings"
        );
        return reply.code(400).send({ error: "insufficient holdings", code: "insufficient_holdings" });
      }
      const now = Date.now();
      const executeBefore = new Date(now + ebSeconds * 1000).toISOString();
      const transfer = {
        sender: party,
        receiver,
        amount,
        instrumentId: { admin, id },
        requestedAt: new Date(now - 1000).toISOString(),
        executeBefore,
        inputHoldingCids: cids,
        meta: {
          values: {
            // Venue tag(s) FIRST, merchant memo LAST: x402.memo can never be
            // clobbered by a payer-supplied venue key (they are also disjoint by
            // the `/venue` suffix rule, so this is belt-and-suspenders).
            ...(venueMeta ?? {}),
            ...(memo !== undefined ? { "x402.memo": memo } : {}),
          } as Record<string, string>,
        },
      };
      // Registry resolve with the REAL transfer (inputs included). Amulet → SV
      // Scan; a non-Amulet token → its DA Registry Utility per-registrar path
      // (bounded transient-retry, mirroring resolve/transfer-factory).
      const resolveBody = JSON.stringify({
        choiceArguments: {
          expectedAdmin: admin,
          transfer,
          extraArgs: { context: { values: {} }, meta: { values: {} } },
        },
        excludeDebugFields: true,
      });
      let f: AmuletFactoryAnswer;
      if (registryBaseUrl) {
        const url = `${registryBaseUrl}/api/token-standard/v0/registrars/${encodeURIComponent(
          admin
        )}/registry/transfer-instruction/v1/transfer-factory`;
        let res: Response | undefined;
        let lastErr: unknown;
        for (let attempt = 0; attempt < 4; attempt++) {
          res = undefined;
          try {
            res = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: resolveBody,
            });
          } catch (err) {
            lastErr = err;
          }
          if (res?.ok) break;
          const transient = !res || res.status === 429 || res.status >= 500;
          if (transient && attempt < 3) {
            await new Promise((rr) =>
              setTimeout(rr, 400 * 2 ** attempt + Math.floor(Math.random() * 150))
            );
            continue;
          }
          break;
        }
        if (!res) throw lastErr ?? new Error("registry fetch failed");
        if (!res.ok) throw new Error(`transfer-factory HTTP ${res.status}`);
        f = (await res.json()) as AmuletFactoryAnswer;
      } else {
        const cached = amuletFactoryFor(receiver, Date.now());
        if (cached) {
          f = cached;
        } else {
          // The class in the shared Scan budget. Priority for a trusted caller
          // and for a receiver on the payment path: the payments the budget
          // keeps room for. Best-effort for any other receiver an anonymous
          // caller names: a fresh receiver per call misses the cache above
          // every time, and on the priority class three IPv4 callers filled
          // the Scan window that way. A shed read answers 503 scan_busy
          // (relayError) and charges no waste. Not wired: priority, as before.
          const priority =
            isTrusted(req) || (svc.isPaymentPathMerchant?.(receiver, Date.now()) ?? true);
          const read = (): Promise<Response> =>
            scanFetchRetry(
              `/registry/transfer-instruction/v1/transfer-factory`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: resolveBody,
              },
              priority
            );
          let r: Response;
          try {
            r = await read();
          } catch (err) {
            // Held back only by a Scan host's cooldown, which any 429 on that
            // host starts: wait it out once, at most 2 s, as Rule 7 does, so a
            // first payment to a merchant we do not serve yet is not failed by
            // someone else's 429. A full budget line is the answer as it is.
            if (
              !priority &&
              err instanceof ScanBudgetRefusedError &&
              err.reason === "cooldown" &&
              err.retryAfterMs <= PAY_PREPARE_COOLDOWN_WAIT_MS
            ) {
              await new Promise((done) => setTimeout(done, err.retryAfterMs + COOLDOWN_WAIT_SLACK_MS));
              r = await read();
            } else {
              throw err;
            }
          }
          if (!r.ok) throw new Error(`transfer-factory HTTP ${r.status}`);
          f = (await r.json()) as AmuletFactoryAnswer;
          rememberAmuletFactory(receiver, f, Date.now());
        }
      }
      const ledger = await ledgerFor(party);
      const prepared = await ledger.client.interactiveSubmissionPrepare({
        userId: ledger.userId,
        commandId: `tfpay-${randomUUID()}`,
        actAs: [party],
        synchronizerId: svc.synchronizerId,
        disclosedContracts: f.choiceContext.disclosedContracts,
        commands: [
          {
            ExerciseCommand: {
              templateId:
                "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory",
              contractId: f.factoryId,
              choice: "TransferFactory_Transfer",
              choiceArgument: {
                expectedAdmin: admin,
                transfer,
                extraArgs: {
                  context: f.choiceContext.choiceContextData,
                  meta: { values: {} },
                },
              },
            },
          },
        ],
      });
      // The relay stores nothing: the agent carries the signed transaction
      // INLINE in its payment payload, so everything it needs is right here —
      // the prepared transaction and its hash for verify-before-sign.
      return reply.send({
        preparedTransaction: prepared.preparedTransaction,
        txHash: prepared.preparedTransactionHash,
        executeBefore,
        sender: party,
        receiver,
        amount,
        instrumentId: { admin, id },
      });
    } catch (err) {
      return relayError(reply, "pay/prepare", err, party, { receiver });
    }
  });

}