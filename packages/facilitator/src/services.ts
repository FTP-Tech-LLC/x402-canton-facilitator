/**
 * Service composition root. Builds the canton/* services from a
 * FacilitatorConfig so that the Fastify route handlers can be tested
 * against mocks of this same Services shape.
 *
 * Constructing here (not inside server.ts) keeps server.ts a thin
 * orchestrator and gives route tests a precise dependency surface.
 */

import type { CantonNetwork } from "@ftptech/x402-canton-core";
import type { FacilitatorConfig } from "./config.js";
import {
  CantonClient,
  type TokenProvider,
  ScanClient,
} from "@ftptech/x402-canton-ledger";
import { MerchantContractService } from "./canton/merchant-contract.js";
import { mintUnsafeHmacJwt, createOidcTokenProvider } from "./auth/token.js";
import { CovalidatorClient } from "./canton/covalidator-client.js";
import { covalidationCapability } from "./covalidation-pinned.js";
import { createConsumedStore, type ConsumedPaymentStore } from "./db/consumed-store.js";
import {
  createInlineSettleStore,
  type InlineSettleStore,
} from "./db/inline-settle-store.js";
import { createFaucetStore, type FaucetClaimStore } from "./db/faucet-store.js";
import type { FaucetSubmit } from "./canton/faucet.js";
import { createRustSubmit } from "./canton/rust-submit.js";
import { TransferFactoryService } from "./canton/transfer-factory.js";
import { PreapprovalService } from "./canton/preapproval.js";
import {
  createPaymentPathMerchants,
  createScanBudget,
  scanBudgetFetch,
  ScanBudgetRefusedError,
  COOLDOWN_WAIT_SLACK_MS,
  type ScanBudget,
} from "./scan-budget.js";
import type { SlidingWindowConfig, CircuitBreakerConfig } from "./rate-limit.js";
import {
  createAttributionStore,
  type AttributionStore,
} from "./db/attribution-store.js";
import {
  createMarkerStore,
  type MarkerStore,
} from "./db/marker-store.js";
import {
  createFacilitatorPool,
  poolExecutor,
  type PgExecutor,
} from "./db/pool.js";
import { createMetrics, type FacilitatorMetrics } from "./metrics.js";
import {
  createReadinessProbe,
  type ReadinessProbe,
  type ReadinessCheckResult,
} from "./readiness.js";
import { createPayerProofVerifier, recomputeFailureKind } from "./canton/payer-proof.js";
import { createReadProofGuard, type ReadProofGuard } from "./routes/read-proof.js";
import { createTopologyReaderLookup } from "./canton/topology-reader-client.js";
import { checkTopologyReader } from "./canton/reader-readiness.js";
import { createLastKnownKeys } from "./canton/last-known-keys.js";
import { createParticipantRouter, participantId, type ParticipantRouter } from "./participant-router.js";

export interface Services {
  client: CantonClient;
  scan: ScanClient;
  merchantContract: MerchantContractService;
  facilitatorParty: string;
  synchronizerId: string;
  scanUrl: string;
  /** Alternate SV Scan bases for the relay's raw-fetch resolves to fail over to
   *  (mirrors ScanClient.fallbackUrls; see FacilitatorConfig.scanFallbackUrls). */
  scanFallbackUrls: string[];
  /** Non-Amulet CIP-56 instrument registries: admin party → DA Registry Utility
   *  base URL (see FacilitatorConfig.tokenRegistries). */
  tokenRegistries: Record<string, string>;
  /** CAIP-2-style network id echoed back in /supported and SettleResponse. */
  network: CantonNetwork;
  /** Ledger user id the facilitator submits commands as. */
  userId: string;
  /** Operator bearer token gating registry mutations (audit H3); unset → 503. */
  operatorToken: string | undefined;
  /** Single-use payment store (replay protection, audit M2). */
  consumed: ConsumedPaymentStore;
  /** Inline-carriage settle idempotency. Always constructed; degrades to an
   *  in-memory map when no database is configured. */
  inlineSettles: InlineSettleStore;
  /** A party's published signing keys (DER SPKI), the payer proof's lookup:
   *  the relay binds a transfer's signature to the hash it computed. */
  signerKeys?: ((party: string) => Promise<Buffer[]>) | undefined;
  rememberSignerKeys?: ((party: string, keys: Buffer[]) => void) | undefined;
  /** Facilitator-as-provider preapproval (instant CC settle, Phase 2). */
  preapproval: PreapprovalService;
  /** Same PreapprovalService instance-shape, consumed by registerWalletRoutes
   *  for the SELF-PROVIDER preapproval path (merchant provisions its own). */
  selfPreapproval: PreapprovalService;
  /** Gate for the preapproval-provider route; OFF by default (money-path,
   *  needs DevNet validation). */
  enablePreapprovalProvider: boolean;
  enableAgentWallet: boolean;
  agentWalletApiKey: string | undefined;
  /** DAML choices the wallet relay's submit/prepare will build. */
  walletSubmitChoices: readonly string[];
  walletSubmitCreateTemplates: readonly string[];
  walletReadIds: readonly string[];
  /** Signed-read check for the relay's per-party GETs (config.walletReadProofMode). */
  readProofGuard: ReadProofGuard;
  submitRateMaxPerKey: number;
  /** Facilitator-wide ceiling on external-party allocations per minute. */
  onboardRateMaxGlobal: number;
  /** Facilitator-wide ABSOLUTE ceiling on external-party allocations per 24h. */
  onboardDailyMax: number;
  /** Part of onboardDailyMax for callers without a trusted key (config.walletOnboardDailyMaxAnonymous). */
  onboardDailyMaxAnonymous: number;
  /** Allocations per 24h per network without a trusted key (config.walletOnboardDailyMaxPerIp). */
  onboardDailyMaxPerIp: number;
  /** Refuse anonymous onboarding from GitHub Actions runners (config.walletOnboardBlockGithubActions). */
  onboardBlockGithubActions: boolean;
  /** onboard/finalize refuses new wallets inside this window (config.walletOnboardPause). */
  onboardPause?: { fromMs: number; untilMs: number } | undefined;
  /** Part of onboardDailyMax for callers with a trusted key (config.walletOnboardDailyMaxTrusted). */
  onboardDailyMaxTrusted: number;
  /** Per-caller ceiling on onboard/prepare and onboard/finalize per minute. */
  onboardRateMaxPerIp: number;
  /** X-Agent-Key values that skip the relay's per-IP caps, strikes and bans (config.walletTrustedKeys). */
  trustedKeys: readonly string[];
  /** Relay read caps per IP per minute (config.walletReadRateMaxPerIp, walletScanReadRateMaxPerIp). */
  readRateMaxPerIp: number;
  scanReadRateMaxPerIp: number;
  /** Escalating-cooldown (penalty box) config for repeat abusers on agent-side
   *  money routes. `abuseStrikesToBan <= 0` disables it. */
  abuseStrikesToBan: number;
  abuseStrikeWindowMs: number;
  abuseBaseBanMs: number;
  abuseBanMultiplier: number;
  abuseMaxBanMs: number;
  abuseStrikeSpacingMs: number;
  submitRateMaxPerIp: number;
  /** Facilitator-wide relay submissions per minute (config.walletSubmitRateMaxGlobal). */
  submitRateMaxGlobal: number;
  /** Callers without a trusted key, together (config.walletSubmitRateMaxAnonymous). */
  submitRateMaxAnonymous: number | undefined;
  /** One trusted key (config.walletSubmitRateMaxPerTrustedKey). */
  submitRateMaxPerTrustedKey: number | undefined;
  /** pay/prepare admissions per minute without a trusted key
   *  (config.walletPayPrepareRateMaxPerKey/PerIp). */
  payPrepareRateMaxPerKey: number;
  payPrepareRateMaxPerIp: number;
  /** pay/prepare's Scan class: priority only for a receiver on the payment
   *  path (paymentPathMerchants), for callers without a trusted key. */
  isPaymentPathMerchant: (party: string, now: number) => boolean;
  /** Traffic breaker for the relay submission routes: the /settle breaker's
   *  settings, its own instance (built in registerWalletRoutes). */
  submitBreaker: CircuitBreakerConfig;
  /** Agent CC faucet config + store. undefined when CANTON_X402_FAUCET_ENABLED
   *  is off → the faucet route 503s. Consumed by registerWalletRoutes. */
  faucet:
    | {
        store: FaucetClaimStore;
        amountCc: string;
        maxPerIp: number;
        dailyBudgetCc: string;
        lifetimeCapCc: string;
        windowMs: number;
        internalSecret?: string | undefined;
        maxGlobalPerMin?: number | undefined;
        burstWindowMs?: number | undefined;
        ipExempt?: readonly string[] | undefined;
        /** Pay each newly onboarded party one grant right after allocation. */
        onOnboard?: boolean | undefined;
        /** Max starter grants per client IP within `windowMs`. */
        onboardMaxPerIp?: number | undefined;
        /** The Rust sender (canton/rust-submit.ts). Unset: the ledger client. */
        submit?: FaucetSubmit | undefined;
      }
    | undefined;
  /** transfer-factory ("V3") master switch (config.tfEnabled). Threaded to the
   *  body validator + the /verify + /settle tf branches (fail-closed when off). */
  tfEnabled: boolean;
  /** transfer-factory relay-pay surface (inline-prepare knobs). undefined when
   *  tfEnabled is off → the pay/prepare route 503s. Consumed by
   *  registerWalletRoutes. */
  tfPay:
    | {
        /** Wasted-prepare budget per payer (config.walletPrepareWaste*). */
        wasteMax: number;
        wasteWindowMs: number;
        defaultExecuteBeforeSeconds: number;
        maxExecuteBeforeSeconds: number;
      }
    | undefined;
  /** Inline-carriage payer proof (scheme Rule 3). Always present; it answers
   *  false until a participant topology read supplies the payer's signing key,
   *  so an inline payload is rejected by a real check rather than by a missing
   *  one. */
  inline: {
    /** Ceiling (seconds) on the transfer's executeBefore — the relay path's
     *  clamp, handed to the carriage that skips prepare. */
    maxExecuteBeforeSeconds?: number;
    verifySignature: ReturnType<typeof createPayerProofVerifier>;
    fetchPreapproval: (party: string) => Promise<{
      receiver: string;
      dso: string;
      expiresAt: string;
      provider?: string;
      validFrom?: string;
    } | null>;
    merchantPolicy?:
      | "open"
      | "provider"
      | "allowlist"
      | "provider-or-allowlist";
    merchantAllowlist?: readonly string[];
    /** Previous facilitator party still accepted as feePayer (config.acceptedFeePayers). */
    acceptedFeePayers?: readonly string[];
    fetchOwnedHoldingAmounts?: (
      party: string
    ) => Promise<Map<string, string> | undefined>;
    /** Non-Amulet CIP-56 registries (admin → utility base URL); routes inline
     *  Rule 7 to a utility for a listed instrument admin. */
    tokenRegistries?: Record<string, string>;
    /** OUT-OF-BAND-trusted registry infra parties (admin → party[]) admitted by
     *  the inline foreign-party backstop for registry tokens. */
    registryTrustedParties?: Record<string, string[]>;
  };
  /** transfer-factory settle primitive (preapproval resolve + ExecuteSubmission
   *  + funds-moved confirm). undefined when tfEnabled off. */
  transferFactory: TransferFactoryService | undefined;
  /** Rollout stage for the /settle unknown-outcome guard (config). */
  settleDispatchMark: "off" | "observe" | "enforce";
  /** How /settle answers repeats and unknown outcomes (config.settleAnswers). */
  settleAnswers?: "spec" | "legacy";
  /** /settle operational guards (sliding-window rate limit + traffic breaker). */
  settleRateLimit?: SlidingWindowConfig;
  settleBreaker?: CircuitBreakerConfig;
  /** Registry token ids, the instrument label of the settle metrics
   *  (config.tokenInstruments). */
  tokenInstruments?: Record<string, { id: string; symbol?: string }>;
  /** Budget for one /settle (config.settleDeadlineMs). */
  settleDeadlineMs?: number;
  /** /verify rate limit (separate limiter instance, keyed by client IP): the
   *  cap on VALID outcomes per caller and the window of every /verify budget. */
  verifyRateLimit?: SlidingWindowConfig;
  /** /verify budgets for INVALID outcomes (config.verifyWasteMaxPerIp/PerPayer). */
  verifyWaste: { maxPerIp: number; maxPerPayer: number };
  /** /verify budgets for VALID outcomes besides the per-caller cap
   *  (config.verifyRateMaxPerPayer/PerPayment). */
  verifyValid: { maxPerPayer: number; maxPerPayment: number };
  /** Attribution store. undefined when DATABASE_URL or CANTON_ATTRIBUTION_SCAN_URLS is absent. */
  attribution: AttributionStore | undefined;
  attributionScanClients: ScanClient[];
  attributionRequired: boolean;
  /** Retry-worker tick interval (ms); see FacilitatorConfig.attributionRetryIntervalMs. */
  attributionRetryIntervalMs: number;
  excludedParticipants: string[];
  excludedParties: string[];
  /** Paid marker worker store. undefined when marker worker is disabled. */
  markerStore: MarkerStore | undefined;
  markerFtpParty: string | undefined;
  markerUserId: string | undefined;
  /** Per-round marker weight multiplier; see FacilitatorConfig.markerWeightMultiplier. */
  markerWeightMultiplier: number;
  /** Prometheus metrics surface (settle outcomes, breaker trips, rate-limit
   *  rejections, settle latency). Threaded into /verify, /settle, and the GET
   *  /metrics route. */
  metrics: FacilitatorMetrics;
  /** Readiness probe backing GET /ready (token mint + participant + Scan
   *  reachability, short-TTL cached). */
  readiness: ReadinessProbe;
  /** The process-wide outbound Scan budget (scan-budget.ts): `scan` spends it
   *  as priority; relay reads without a trusted key and Rule 7 lookups for an
   *  unserved merchant are its best-effort class. */
  scanBudget: ScanBudget;
  /** The same Scan as `scan`, on the best-effort class of that budget: for
   *  anonymous reads routes make outside the payment path (the merchant
   *  preapproval-status check). */
  bestEffortScan: ScanClient;
  /** A payment to this merchant settled: its Rule 7 lookups are now the
   *  payment path (priority). Called from /settle. */
  noteServedMerchant: (party: string) => void;
  /** Mark the merchants of recently settled payments as served (startup).
   *  `store` defaults to the attribution store; returns how many. */
  seedServedMerchants: (store?: Pick<AttributionStore, "recentMerchants">) => Promise<number>;
  /** Participant MEMBER id for the GS traffic-budget monitor; undefined → the
   *  monitor stays inert (logs once, skips). */
  facilitatorMemberId: string | undefined;
  /** Which of our participants hosts a party (one participant unless
   *  CANTON_SECONDARY_PARTICIPANT_URL is set); relay calls for a party go
   *  through it. `client`/`userId` above are its primary. */
  router: ParticipantRouter;
  /** See config.onboardTopologyProtocolVersion. */
  onboardTopologyProtocolVersion: number | undefined;
  /** Co-host for new wallets (see config.onboardCoHostParticipantUid). */
  onboardCoHost:
    | { participantUid: string; client: CantonClient; userId: string; grantPartyRights: boolean }
    | undefined;
  /** Co-validated onboarding (see config.covalidation). */
  covalidation:
    | {
        hosts: Array<{ uid: string; idp: string; client: Pick<CovalidatorClient, "allocateExternalParty"> }>;
        threshold: number;
        activationTimeoutMs: number;
        /** What a wallet must send in `capabilities` for this host set. */
        capability: string;
      }
    | undefined;
  /** Grant our user CanActAs on each onboarded wallet on the primary. */
  grantPartyRights: boolean;
}

/** Longest a Rule 7 read waits out a Scan cooldown, once (see fetchPreapproval). */
const RULE7_COOLDOWN_WAIT_MS = 2_000;
/** Startup seed of served merchants: the last week's settled payments, at most
 *  the served set's size. */
const SERVED_SEED_WINDOW_MS = 7 * 86_400_000;
const SERVED_SEED_MAX = 256;

export function buildServices(config: FacilitatorConfig): Services {
  const userId = process.env.CANTON_USER_ID ?? "ledger-api-user";

  // One hardened Postgres pool shared by BOTH the consumed-payments store and
  // the attribution store (audit HIGH): bounded `max`, statement/query
  // timeouts, and a connection-acquire timeout so a slow/hung DB surfaces as a
  // catchable error instead of pinning connections and wedging /settle. Built
  // once here and threaded into both store factories; undefined when no
  // DATABASE_URL (in-memory consumed store, attribution disabled).
  const dbExecutor: PgExecutor | undefined = config.dbUrl
    ? poolExecutor(createFacilitatorPool(config.dbUrl))
    : undefined;

  // Token source:
  //   - unsafe-hmac → mint a static HS256 JWT (cn-quickstart accepts
  //     it; `max-token-lifetime=Inf` means no expiry).
  //   - oidc → fetch + cache an Auth0/Keycloak access_token via
  //     client_credentials, refresh ~60s before expiry. Each ledger
  //     call awaits the provider, which returns the cached token in
  //     the steady state and triggers a single in-flight refresh
  //     across concurrent callers.
  //
  // The provider/string split is type-checked by CantonClient's
  // `token: string | TokenProvider`.
  let token: string | TokenProvider;
  if (config.jwtIssuer === "unsafe-hmac") {
    token = mintUnsafeHmacJwt({
      secret: config.jwtSecret ?? "unsafe",
      sub: userId,
    });
  } else {
    // config.ts validated these are non-empty for jwtIssuer=oidc.
    // Conditional spread keeps `scope` out of the args object when
    // undefined — required under tsconfig `exactOptionalPropertyTypes`.
    token = createOidcTokenProvider({
      tokenEndpoint: config.oidcTokenEndpoint!,
      clientId: config.oidcClientId!,
      clientSecret: config.oidcClientSecret!,
      audience: config.ledgerApiAudience!,
      ...(config.oidcScope ? { scope: config.oidcScope } : {}),
    });
  }

  const client = new CantonClient({
    participantUrl: config.participantUrl,
    token,
    packageName: "canton-x402",
    // submit-and-wait-for-transaction can take 30s+ on mainnet under load.
    // 10s (default) is too tight; 45s gives headroom without making the
    // client-side x402 flow feel broken (the caller already has a
    // maxTimeoutSeconds budget from the PaymentRequirements).
    timeoutMs: 45_000,
    completionWaitMs: config.completionWaitMs,
  });

  // A second participant during party replication: same client shape, its own
  // ledger user and credentials. Unset → one participant, the router always
  // answers the primary.
  const sp = config.secondaryParticipant;
  const secondaryToken: string | TokenProvider | undefined = !sp
    ? undefined
    : config.jwtIssuer === "unsafe-hmac"
      ? mintUnsafeHmacJwt({ secret: config.jwtSecret ?? "unsafe", sub: sp.userId })
      : createOidcTokenProvider({
          // config.ts validated these for JWT_ISSUER=oidc.
          tokenEndpoint: sp.oidcTokenEndpoint!,
          clientId: sp.oidcClientId!,
          clientSecret: sp.oidcClientSecret!,
          audience: sp.ledgerApiAudience!,
          ...(sp.oidcScope ? { scope: sp.oidcScope } : {}),
        });
  const secondaryClient =
    sp && secondaryToken !== undefined
      ? new CantonClient({
          participantUrl: sp.url,
          token: secondaryToken,
          packageName: "canton-x402",
          timeoutMs: 45_000,
          completionWaitMs: config.completionWaitMs,
        })
      : undefined;
  // Co-validating hosts: their proxies take only POST /v2/parties/external/allocate.
  // They get the co-validation OIDC client only: our own participant's token is
  // a ParticipantAdmin user's and never leaves for another operator.
  const covalidation: Services["covalidation"] = config.covalidation
    ? (() => {
        const cvToken = createOidcTokenProvider({ ...config.covalidation.oidc });
        const uids = [config.covalidation.ownUid, ...config.covalidation.hosts.map((h) => h.uid)];
        const out: NonNullable<Services["covalidation"]> = {
          threshold: config.covalidation.threshold,
          activationTimeoutMs: config.covalidation.activationTimeoutMs,
          capability: covalidationCapability(uids, config.covalidation.threshold),
          hosts: config.covalidation.hosts.map((h) => ({
            uid: h.uid,
            idp: h.idp,
            client: new CovalidatorClient({ baseUrl: h.url, token: cvToken }),
          })),
        };
        // One line at start: what co-validation will offer. No secrets. (stderr:
        // the lint allows only warn/error; the line says level "info".)
        console.warn(
          JSON.stringify({
            level: "info",
            msg: "co-validated onboarding enabled",
            ownUid: config.covalidation.ownUid,
            coHosts: out.hosts.map((h) => h.uid),
            threshold: out.threshold,
            capability: out.capability,
            activationTimeoutMs: out.activationTimeoutMs,
          })
        );
        return out;
      })()
    : undefined;
  const router = createParticipantRouter({
    primary: { name: "primary", id: participantId(config.participantUrl), client, userId },
    secondary:
      secondaryClient && sp
        ? { name: "secondary", id: participantId(sp.url), client: secondaryClient, userId: sp.userId }
        : undefined,
  });

  // Scan API authentication:
  //   - flavor="sv"        → public SV Scan, no token (DevNet default)
  //   - flavor="validator" → validator-local scan-proxy, needs same
  //                          token as the participant (LocalNet default)
  // The token used here MUST match the audience the scan endpoint
  // validates. For the validator-local proxy that's the same as the
  // ledger API; for the public SV it's no token at all.
  // Conditional spread keeps `token` out of the options object when
  // we want the public-SV (no-auth) path, under exactOptionalPropertyTypes.
  //
  // ONE outbound Scan budget for the process (scan-budget.ts). `scan` is the
  // priority client — settle, readiness and the background workers: counted,
  // never refused, retried as before. `rule7Scan` is the same, kept for Rule 7
  // lookups of merchants we serve and nothing else (see paymentPathMerchants).
  // `bestEffortScan` is the same Scan for the reads a stranger can multiply:
  // Rule 7 for a merchant no settled payment has made one we serve, and the
  // anonymous preapproval-status check.
  const metrics = createMetrics();
  const scanBudget = createScanBudget({
    maxPerWindow: config.scanBudgetPerMin,
    cooldownMs: config.scanCooldownMs,
    onCooldown: (host) => metrics.recordScanCooldown(host),
    // The SV Scans we read: the main one, its fallbacks, the attribution ones.
    // A registry utility that ScanClient also reaches is not among them.
    scanHosts: [config.scanUrl, ...(config.scanFallbackUrls ?? []), ...(config.attributionScanUrls ?? [])],
  });
  const scanOptions = {
    scanUrl: config.scanUrl,
    fallbackUrls: config.scanFallbackUrls,
    flavor: config.scanFlavor,
    // Pass the OIDC token to the Scan when it is RBAC-gated (mainnet sv) or for
    // the validator scan-proxy; testnet public sv scans take no token.
    ...(config.scanAuth || config.scanFlavor !== "sv" ? { token } : {}),
  };
  const scan = new ScanClient({ ...scanOptions, fetch: scanBudgetFetch(scanBudget, true) });
  const rule7Scan = new ScanClient({ ...scanOptions, fetch: scanBudgetFetch(scanBudget, true) });
  const bestEffortScan = new ScanClient({ ...scanOptions, fetch: scanBudgetFetch(scanBudget, false) });
  // Whose Rule 7 lookups are the payment path: merchants a SETTLED payment
  // paid (/settle), plus the ones the operator lists (the Bazaar, the inline
  // allowlist), so the merchants we serve are priority from boot.
  //
  // At most 256, and on a client of their own, because a ScanClient keeps 512
  // preapproval records and drops ALL of them once 512 live keys are reached
  // (ledger KeyedTtlSingleFlightCache). Shared with the trusted status check,
  // which reads any party, that overflow would throw out the cached records of
  // the merchants actually being paid. Alone and under 512, it cannot.
  const paymentPathMerchants = createPaymentPathMerchants({
    max: 256,
    seed: [
      ...(config.discoveryResources ?? []).flatMap((r) =>
        (r.accepts ?? []).flatMap((a) => {
          const payTo = (a as { payTo?: unknown } | null)?.payTo;
          return typeof payTo === "string" ? [payTo] : [];
        })
      ),
      ...(config.inlineMerchantAllowlist ?? []),
    ],
  });

  const recomputeErrorsLogged = new Set<string>();

  // One signing-key lookup (the topology reader client), used by the payer
  // proof and by signed relay reads. Each keeps its own limits: the read guard
  // has its own cache, budget and breaker and never calls through the payer
  // proof, so reads cannot spend the payer proof's lookups.
  const topologyKeyLookup =
    config.topologyReaderUrl && config.topologyReaderToken
      ? createTopologyReaderLookup({
          baseUrl: config.topologyReaderUrl,
          token: config.topologyReaderToken,
        })
      : undefined;
  // The payer proof alone may fall back to the keys a payer's last verified
  // payment used when no reader gives a usable answer (canton/last-known-keys.ts).
  // Signed relay reads keep the plain lookup: they have their own cache and
  // breaker.
  const lastKnownKeys =
    topologyKeyLookup && config.topologyReaderStaleMaxMs > 0
      ? createLastKnownKeys({
          maxStaleMs: config.topologyReaderStaleMaxMs,
          onServedStale: () => metrics.recordInlineKeyLookup("stale"),
        })
      : undefined;
  const payerKeyLookup =
    topologyKeyLookup && lastKnownKeys ? lastKnownKeys.wrap(topologyKeyLookup) : topologyKeyLookup;
  // ONE payer-proof verifier, shared by both carriages. The inline arm and the
  // legacy pay/commit must judge a signature by exactly the same rule; two
  // instances built from the same arguments would be the same today and drift
  // the first time one is changed.
  const payerProof = createPayerProofVerifier({
        // Rule 3's second half. The key comes from the TOPOLOGY READER, a
        // node-local service that holds the participant's admin access so this
        // process does not have to.
        //
        // It is NOT the JSON Ledger API's /v2/jose/jwks route: that route does
        // not exist in what Splice ships (measured against the 0.6.13 and
        // 0.6.14 participant images and their bundled Canton jars), so wiring
        // it here only ever produced a 404 and a refusal.
        //
        // Unconfigured → no lookup → the verifier refuses every inline payment.
        // Fail-closed, and the state a deploy is in until the reader is up.
        ...(payerKeyLookup ? { fetchPayerSigningKey: payerKeyLookup } : {}),
        onLookupOk: () => metrics.recordInlineKeyLookup("ok"),
        ...(lastKnownKeys
          ? { onVerified: (party: string, keys: Buffer[]) => lastKnownKeys.remember(party, keys) }
          : {}),
        // A reader outage refuses every inline payment as
        // `signature_invalid`, which on the wire is indistinguishable from
        // someone forging signatures at us. Counted, not logged: during an
        // outage this fires once per payment, and a per-request log line would
        // bury the incident in its own noise. `unavailable` is our reader
        // failing; `no_key` is topology answering that the payer publishes
        // none — same refusal to the client, opposite thing to go fix.
        // Read the reason the error carries. This used to be a regex over the
        // message — a second copy of a rule that lives in
        // topology-reader-client.ts, which would have gone silently wrong the
        // first time anyone reworded a sentence.
        onLookupError: (_party, err) =>
          metrics.recordInlineKeyLookup(
            (err as { reason?: unknown } | null)?.reason === "no_key"
              ? "no_key"
              : "unavailable"
          ),
        // A refused graph is someone's bad bytes: counted only. Over the
        // hashing budget is forged bytes or a real payment the budget is too
        // tight for, so it is also logged. Any other recompute error is our
        // hasher failing on input, for example a participant ahead of the
        // pinned library, and then every inline payment fails the same way.
        // One line per distinct message says why.
        onRecomputeError: (err, payer) => {
          const kind = recomputeFailureKind(err);
          metrics.recordInlineHashRecomputeFailed(kind);
          if (kind === "graph") return;
          const text = (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 200);
          if (recomputeErrorsLogged.size < 20 && !recomputeErrorsLogged.has(text)) {
            recomputeErrorsLogged.add(text);
            // The payer is whatever the unverified bytes name: quoted and cut,
            // so it cannot forge a log line.
            console.warn(
              `[facilitator] payer-proof hash recompute failed (payer ${JSON.stringify(String(payer).slice(0, 120))}): ${text}`
            );
          }
        },
      });

  // Readiness probe (GET /ready): can this facilitator settle right now? The
  // three checks mirror the settle prerequisites — a mintable ledger token, a
  // reachable participant, and reachable Scan DSO-state. Each is wrapped so a
  // failure surfaces as { ok:false, detail } rather than throwing (the route
  // logs `detail` server-side and only exposes a generic status on the wire);
  // the probe itself caches results for a short TTL so a HEALTHCHECK/scrape
  // storm cannot turn /ready into a load source on these deps. The scan check
  // uses getAmuletRulesFresh() (cache-bypass): a true readiness probe must hit
  // Scan LIVE, otherwise a long-dead Scan would still read "ready" off the
  // ScanClient TTL cache. The probe's own TTL (not the ScanClient cache) is what
  // bounds how often this live read fires.
  const readiness = createReadinessProbe({
    token: async (): Promise<ReadinessCheckResult> => {
      // A string token (unsafe-hmac/LocalNet) is statically valid — nothing to
      // mint or refresh. For the OIDC provider, calling it forces a mint/refresh
      // and throws if the IdP/client_credentials grant is broken.
      if (typeof token === "string") return { ok: true };
      await token();
      return { ok: true };
    },
    participant: async (): Promise<ReadinessCheckResult> => {
      await client.getLedgerEnd();
      return { ok: true };
    },
    // Only with a second participant: the parties not moved yet live there, so
    // it being unreachable is a real outage for them. (/health, which the
    // container healthcheck uses, does not depend on it.)
    ...(secondaryClient
      ? {
          secondary_participant: async (): Promise<ReadinessCheckResult> => {
            await secondaryClient.getLedgerEnd();
            return { ok: true };
          },
        }
      : {}),
    scan: async (): Promise<ReadinessCheckResult> => {
      // Cache-bypass: a readiness probe must hit Scan live, not read a stale
      // "ok" off the ScanClient AmuletRules TTL cache.
      await scan.getAmuletRulesFresh();
      return { ok: true };
    },
    // Every inline payment needs the payer's key from a topology reader, and a
    // reader outage used to show only as a run of `signature_invalid`.
    ...(topologyKeyLookup
      ? {
          topology_reader: () =>
            checkTopologyReader(topologyKeyLookup, config.facilitatorParty, lastKnownKeys),
        }
      : {}),
    // Settle records consumed payments and attribution there; it keeps going
    // when the database fails, so the failure has to show here.
    ...(dbExecutor
      ? {
          db: async (): Promise<ReadinessCheckResult> => {
            await dbExecutor.query("select 1");
            return { ok: true };
          },
        }
      : {}),
  });

  // Hoisted so the inline Rule 7 (registry-utility arm) can reuse the SAME
  // registry-aware preapproval probe as the settle gate, with no second copy of
  // the routing logic to drift.
  const transferFactory = config.tfEnabled
    ? new TransferFactoryService({
        client,
        scan,
        facilitatorParty: config.facilitatorParty,
        userId,
        // Execute, completion and confirm on the participant hosting the payer.
        router,
        tokenRegistries: config.tokenRegistries,
      })
    : undefined;

  const attributionServices = buildAttributionServices(config, dbExecutor, scanBudget);

  return {
    metrics,
    readiness,
    scanBudget,
    bestEffortScan,
    noteServedMerchant: (party: string) => paymentPathMerchants.markServed(party),
    seedServedMerchants: async (store) => {
      // The merchants of the last week's settled payments, so a restart does
      // not drop every merchant we serve back to best-effort until its next
      // settle. Read from the attribution store when there is one. Never
      // fails the caller: an unreadable store seeds nothing.
      const source = store ?? attributionServices.attribution;
      if (!source?.recentMerchants) return 0;
      let parties: string[];
      try {
        parties = await source.recentMerchants({ withinMs: SERVED_SEED_WINDOW_MS, limit: SERVED_SEED_MAX });
      } catch {
        return 0;
      }
      // Oldest first, so the most recent end up the most recently used.
      for (const p of [...parties].reverse()) paymentPathMerchants.markServed(p);
      return parties.length;
    },
    facilitatorMemberId: config.facilitatorMemberId,
    router,
    onboardTopologyProtocolVersion: config.onboardTopologyProtocolVersion,
    // New wallets also on the secondary participant (config.onboardCoHostParticipantUid).
    onboardCoHost:
      config.onboardCoHostParticipantUid && router.secondary
        ? {
            participantUid: config.onboardCoHostParticipantUid,
            client: router.secondary.client,
            userId: router.secondary.userId,
            grantPartyRights: config.secondaryParticipant?.grantPartyRights ?? true,
          }
        : undefined,
    covalidation,
    grantPartyRights: config.grantPartyRights,
    client,
    scan,
    merchantContract: new MerchantContractService(client, config.facilitatorParty),
    facilitatorParty: config.facilitatorParty,
    synchronizerId: config.synchronizerId,
    network: config.network,
    userId,
    operatorToken: config.operatorToken,
    consumed: createConsumedStore({ dbUrl: config.dbUrl, executor: dbExecutor }),
    inlineSettles: createInlineSettleStore({
      ...(config.dbUrl !== undefined ? { dbUrl: config.dbUrl } : {}),
      ...(dbExecutor ? { executor: dbExecutor } : {}),
    }),
    ...(payerKeyLookup ? { signerKeys: payerKeyLookup } : {}),
    ...(lastKnownKeys ? { rememberSignerKeys: (party: string, keys: Buffer[]) => lastKnownKeys.remember(party, keys) } : {}),
    preapproval: new PreapprovalService({
      client,
      scan,
      facilitatorParty: config.facilitatorParty,
      userId,
    }),
    // Same PreapprovalService capability, consumed by registerWalletRoutes as
    // the SELF-PROVIDER preapproval service (merchant provisions its own,
    // single-controller — no facilitator CanActAs). Stateless, so a second
    // instance is fine. Its reads, prepare and execute go to the participant
    // hosting the merchant.
    selfPreapproval: new PreapprovalService({
      client,
      scan,
      facilitatorParty: config.facilitatorParty,
      userId,
      router,
    }),
    enablePreapprovalProvider: config.enablePreapprovalProvider,
    scanUrl: config.scanUrl,
    scanFallbackUrls: config.scanFallbackUrls,
    tokenRegistries: config.tokenRegistries,
    enableAgentWallet: config.enableAgentWallet,
    walletSubmitChoices: config.walletSubmitChoiceAllowlist,
    walletSubmitCreateTemplates: config.walletSubmitCreateTemplates,
    walletReadIds: config.walletReadIds,
    readProofGuard: createReadProofGuard({
      mode: config.walletReadProofMode,
      lookupBudgetPerMinute: config.walletReadProofLookupsPerMin,
      lookupBudgetPerSourcePerMinute: config.walletReadProofLookupsPerSourcePerMin,
      breakerMs: config.walletReadProofBreakerMs,
      breakerDistinctParties: config.walletReadProofBreakerParties,
      lookup: topologyKeyLookup,
      record: (r, why) => metrics.recordWalletReadProof(r, why),
    }),
    submitRateMaxPerKey: config.walletSubmitRateMaxPerKey,
    onboardRateMaxGlobal: config.walletOnboardRateMaxGlobal,
    onboardDailyMax: config.walletOnboardDailyMax,
    onboardDailyMaxAnonymous: config.walletOnboardDailyMaxAnonymous,
    onboardDailyMaxPerIp: config.walletOnboardDailyMaxPerIp,
    onboardBlockGithubActions: config.walletOnboardBlockGithubActions,
    onboardPause: config.walletOnboardPause,
    onboardDailyMaxTrusted: config.walletOnboardDailyMaxTrusted,
    onboardRateMaxPerIp: config.walletOnboardRateMaxPerIp,
    trustedKeys: config.walletTrustedKeys,
    readRateMaxPerIp: config.walletReadRateMaxPerIp,
    scanReadRateMaxPerIp: config.walletScanReadRateMaxPerIp,
    abuseStrikesToBan: config.abuseStrikesToBan,
    abuseStrikeWindowMs: config.abuseStrikeWindowMs,
    abuseBaseBanMs: config.abuseBaseBanMs,
    abuseBanMultiplier: config.abuseBanMultiplier,
    abuseMaxBanMs: config.abuseMaxBanMs,
    abuseStrikeSpacingMs: config.abuseStrikeSpacingMs,
    submitRateMaxPerIp: config.walletSubmitRateMaxPerIp,
    submitRateMaxGlobal: config.walletSubmitRateMaxGlobal,
    submitRateMaxAnonymous: config.walletSubmitRateMaxAnonymous,
    submitRateMaxPerTrustedKey: config.walletSubmitRateMaxPerTrustedKey,
    payPrepareRateMaxPerKey: config.walletPayPrepareRateMaxPerKey,
    payPrepareRateMaxPerIp: config.walletPayPrepareRateMaxPerIp,
    isPaymentPathMerchant: (party: string, now: number) => paymentPathMerchants.isPriority(party, now),
    submitBreaker: {
      threshold: config.settleBreakerThreshold,
      cooldownMs: config.settleBreakerCooldownMs,
      windowMs: config.settleBreakerWindowMs,
      failureRate: config.settleBreakerFailureRate,
      minSamples: config.settleBreakerMinSamples,
    },
    agentWalletApiKey: config.agentWalletApiKey,
    faucet: config.faucetEnabled
      ? {
          store: createFaucetStore({
            dbUrl: config.dbUrl,
            ...(dbExecutor ? { executor: dbExecutor } : {}),
          }),
          amountCc: config.faucetAmountCc,
          maxPerIp: config.faucetMaxPerIp,
          dailyBudgetCc: config.faucetDailyBudgetCc,
          lifetimeCapCc: config.faucetLifetimeCapCc,
          windowMs: config.faucetWindowMs,
          ...(config.faucetInternalSecret !== undefined
            ? { internalSecret: config.faucetInternalSecret }
            : {}),
          maxGlobalPerMin: config.faucetMaxGlobalPerMin,
          burstWindowMs: config.faucetBurstWindowMs,
          ipExempt: config.faucetIpExempt,
          onOnboard: config.faucetOnOnboard,
          onboardMaxPerIp: config.faucetOnboardMaxPerIp,
          submit: config.faucetRustSender
            ? createRustSubmit({ participantUrl: config.participantUrl, token })
            : undefined,
        }
      : undefined,
    tfEnabled: config.tfEnabled,
    // Inline-prepare knobs for the pay/prepare relay route. undefined when the
    // TF path is disabled (default) → pay/prepare 503s.
    tfPay: config.tfEnabled
      ? {
          wasteMax: config.walletPrepareWasteMax,
          wasteWindowMs: config.walletPrepareWasteWindowMs,
          defaultExecuteBeforeSeconds: config.tfDefaultExecuteBeforeSeconds,
          maxExecuteBeforeSeconds: config.tfMaxExecuteBeforeSeconds,
        }
      : undefined,
    // Inline carriage, scheme Rule 3. The verifier is ALWAYS wired, so the
    // rejection an inline payload gets today comes from the real proof check
    // (hash binding passes, the signature half has no key source) rather than
    // from an absent dependency. Completing Rule 3 is one argument here —
    // `fetchPayerSigningKey` — once a participant topology read exists.
    inline: {
      // The relay path has always clamped this at prepare time; the inline
      // carriage bypasses prepare by construction, so it needs the same
      // ceiling handed to it explicitly or the payer sets its own.
      maxExecuteBeforeSeconds: config.tfMaxExecuteBeforeSeconds,
      verifySignature: payerProof,
      // Rule 7 reads the merchant's live TransferPreapproval from Scan. That
      // read is TTL-cached per merchant and single-flighted, so a burst of
      // payments to one merchant collapses to a single lookup — and an expired
      // record is never served from the cache, since this is the field the
      // /settle gate refuses payments on.
      // The WHOLE record — the arm binds receiver and issuer, not just expiry.
      //
      // WHICH SCAN CLASS. Rule 7 runs before the signature check, so an
      // unsigned payload naming a fresh payTo costs one Scan read per /verify,
      // and those reads spend the same address budget every CC payment needs.
      // A merchant a settled payment paid (or the operator lists) is the
      // payment path: the priority client, never refused. Any other payTo is a
      // best-effort read: refused past the shared line or in a cooldown, a 429
      // not retried. Its refusal is not a verdict about the merchant, so the
      // arm lets it through and the route answers 503, not preapproval_missing.
      fetchPreapproval: async (party: string) => {
        const priority = paymentPathMerchants.isPriority(party, Date.now());
        const read = () => (priority ? rule7Scan : bestEffortScan).getTransferPreapprovalByParty(party);
        let r: Awaited<ReturnType<ScanClient["getTransferPreapprovalByParty"]>>;
        try {
          try {
            r = await read();
          } catch (err) {
            // The first payment of a merchant we do not serve yet (a new one,
            // or any after a restart that the seed below did not know), held
            // back only because a 429 put the Scan host in its cooldown: wait
            // the cooldown out once, at most 2 s, and ask. Without this that
            // payment was answered 503: express and next turn it into a 502,
            // and the shipped client re-sends the same payment (3 s, then 6 s
            // later) before it reports PAYMENT_UNCONFIRMED. Waiting here saves
            // the payer that round. Not for a refusal by the budget line (the
            // window, not the host, is full), and only once: a second refusal
            // is the answer.
            if (
              err instanceof ScanBudgetRefusedError &&
              err.reason === "cooldown" &&
              err.retryAfterMs <= RULE7_COOLDOWN_WAIT_MS
            ) {
              await new Promise((done) => setTimeout(done, err.retryAfterMs + COOLDOWN_WAIT_SLACK_MS));
              r = await read();
            } else {
              throw err;
            }
          }
        } catch (err) {
          // Scan's definite "no preapproval for this party". Like an expired
          // one it is never cached, so a merchant that has lost its
          // preapproval must leave the priority class, or every junk lookup
          // quoting it is a never-refused Scan read.
          if ((err as { status?: unknown } | null)?.status === 404) {
            paymentPathMerchants.noteRecord(party, undefined);
          }
          throw err;
        }
        paymentPathMerchants.noteRecord(party, r ? Date.parse(r.expiresAt) : undefined);
        return r
          ? {
              receiver: r.receiver,
              dso: r.dso,
              expiresAt: r.expiresAt,
              // LOAD-BEARING for the served-merchant policy: drop this and any
              // non-open policy sees an undefined provider and refuses every
              // merchant, taking the inline money path down.
              provider: r.provider,
              ...(r.validFrom !== undefined ? { validFrom: r.validFrom } : {}),
            }
          : null;
      },
      merchantPolicy: config.inlineMerchantPolicy,
      merchantAllowlist: config.inlineMerchantAllowlist,
      acceptedFeePayers: config.acceptedFeePayers,
      // Registry-utility (non-Amulet) Rule 7 on the inline arm: reuse the settle
      // gate's registry-aware probe so a USDCx/cBTC merchant's preapproval is
      // detected the same way on /verify and /settle.
      tokenRegistries: config.tokenRegistries,
      // OUT-OF-BAND-trusted registry infra parties per admin, so the foreign-party
      // backstop admits the operator/bridge a real registry transfer names. Empty
      // {} → Amulet-identical.
      registryTrustedParties: config.registryTrustedParties,
      // Rule 13's sum, answered from the PARTICIPANT'S LIVE ACS — the same
      // query pay/prepare uses to SELECT the inputs, so the two see one truth.
      //
      // It is deliberately NOT Scan's public snapshot, which this repo's own
      // comment (routes/wallet.ts) describes as lagging by hours. Checking live
      // contract ids against a stale view refuses any payer spending change
      // from its previous payment or a fresh faucet claim: the common case, not
      // an edge one, and an over-strict money path is an outage.
      //
      // WHO THIS CAN ANSWER FOR: only parties this participant hosts, because
      // reading a party's active contracts requires rights on that party. For
      // everyone else the query fails and we return undefined, which the arm
      // treats as "no authoritative view" and SKIPS the sum — exactly what the
      // scheme makes conditional on hosting the payer. So the sum becomes real
      // for our own agent wallets and stays honestly unanswered for the rest,
      // rather than being answered wrongly for everyone.
      fetchOwnedHoldingAmounts: async (party: string) => {
        // Asked of the participant hosting the payer; with one participant,
        // that is `client`.
        const events = await (await router.forParty(party)).client.queryActiveContracts({
          filtersByParty: {
            [party]: {
              cumulative: [
                {
                  identifierFilter: {
                    // Template-scoped, NOT a wildcard. A party with a large ACS
                    // trips Canton's element cap on a wildcard query and the
                    // read 502s; scoping keeps the result O(amulets).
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
        const owned = new Map<string, string>();
        for (const e of events) {
          const amt = (
            e.createArgument as { amount?: { initialAmount?: string } }
          )?.amount?.initialAmount;
          if (typeof amt === "string" && amt.length > 0) {
            owned.set(e.contractId, amt);
          }
        }
        return owned;
      },
    },
    transferFactory,
    settleDispatchMark: config.settleDispatchMarkMode,
    settleAnswers: config.settleAnswers,
    settleRateLimit: {
      maxPerPayer: config.settleRateMaxPerPayer,
      maxPerIp: config.settleRateMaxPerIp,
      maxGlobal: config.settleRateMaxGlobal,
      windowMs: config.settleRateWindowMs,
    },
    settleBreaker: {
      threshold: config.settleBreakerThreshold,
      cooldownMs: config.settleBreakerCooldownMs,
      windowMs: config.settleBreakerWindowMs,
      failureRate: config.settleBreakerFailureRate,
      minSamples: config.settleBreakerMinSamples,
    },
    tokenInstruments: config.tokenInstruments,
    settleDeadlineMs: config.settleDeadlineMs,
    verifyRateLimit: {
      // Per-IP cap only; maxGlobal 0 so one IP can never deny /verify to all.
      maxPerPayer: config.verifyRateMaxPerIp,
      maxGlobal: 0,
      windowMs: config.verifyRateWindowMs,
    },
    verifyWaste: {
      maxPerIp: config.verifyWasteMaxPerIp,
      maxPerPayer: config.verifyWasteMaxPerPayer,
    },
    verifyValid: {
      maxPerPayer: config.verifyRateMaxPerPayer,
      maxPerPayment: config.verifyRateMaxPerPayment,
    },
    ...attributionServices,
    ...buildMarkerServices(config, dbExecutor),
  };
}

function buildMarkerServices(
  config: FacilitatorConfig,
  dbExecutor: PgExecutor | undefined
): Pick<Services, "markerStore" | "markerFtpParty" | "markerUserId" | "markerWeightMultiplier"> {
  const enabled =
    config.markerEnabled &&
    !!config.dbUrl &&
    !!config.markerFtpParty &&
    !!config.markerUserId;

  if (config.markerEnabled && !enabled) {
    console.warn(
      "[marker-worker] CANTON_X402_MARKER_ENABLED=true but DATABASE_URL," +
        " CANTON_X402_MARKER_FTP_PARTY, or CANTON_X402_MARKER_USER_ID is missing" +
        " — worker disabled"
    );
  }

  return {
    markerStore: enabled
      ? createMarkerStore(config.dbUrl!, ...(dbExecutor ? [{ executor: dbExecutor }] : []))
      : undefined,
    markerFtpParty: enabled ? config.markerFtpParty : undefined,
    markerUserId: enabled ? config.markerUserId : undefined,
    markerWeightMultiplier: config.markerWeightMultiplier,
  };
}

function buildAttributionServices(
  config: FacilitatorConfig,
  dbExecutor: PgExecutor | undefined,
  scanBudget?: ScanBudget
): Pick<
  Services,
  | "attribution"
  | "attributionScanClients"
  | "attributionRequired"
  | "attributionRetryIntervalMs"
  | "excludedParticipants"
  | "excludedParties"
> {
  const scanUrls = config.attributionScanUrls ?? [];
  const enabled = !!config.dbUrl && scanUrls.length > 0;

  if (!enabled) {
    if (config.attributionRequired) {
      throw new Error(
        "CANTON_ATTRIBUTION_REQUIRED=true requires both DATABASE_URL and" +
          " CANTON_ATTRIBUTION_SCAN_URLS"
      );
    }
    if (config.dbUrl && scanUrls.length === 0) {
      console.warn(
        "[attribution] DATABASE_URL is set but CANTON_ATTRIBUTION_SCAN_URLS" +
          " is empty — attribution disabled"
      );
    }
  }

  // Attribution Scans are SV Scans run by other operators. The only token here
  // is the participant's ledger credential, so it is never sent to them.
  if (config.attributionScanAuth) {
    console.warn(
      "[attribution] CANTON_ATTRIBUTION_SCAN_AUTH=true is ignored: the ledger" +
        " token is never sent to an SV Scan. Set it to false."
    );
  }

  return {
    attribution: enabled
      ? createAttributionStore(config.dbUrl!, { executor: dbExecutor })
      : undefined,
    attributionScanClients: enabled
      ? scanUrls.map(
          // Priority in the shared Scan budget: counted, never refused, and a
          // 429 they meet cools that host for the best-effort reads.
          (url) =>
            new ScanClient({
              scanUrl: url,
              flavor: "sv",
              ...(scanBudget ? { fetch: scanBudgetFetch(scanBudget, true) } : {}),
            })
        )
      : [],
    attributionRequired: config.attributionRequired ?? false,
    attributionRetryIntervalMs: config.attributionRetryIntervalMs,
    excludedParticipants: config.excludedParticipants ?? [],
    excludedParties: config.excludedParties ?? [],
  };
}
