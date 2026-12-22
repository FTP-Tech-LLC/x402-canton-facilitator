/**
 * Facilitator configuration. All env-driven so the same binary runs
 * for DevNet, TestNet, and MainNet by changing CANTON_NETWORK +
 * CANTON_PARTICIPANT_URL.
 */
import { parseReadProofMode, type ReadProofMode } from "./routes/read-proof.js";
import { participantId } from "./participant-router.js";
import { COVALIDATED_HOSTING_UIDS } from "./covalidation-pinned.js";

/** One co-validating participant. It exposes only POST /v2/parties/external/allocate. */
export interface CovalidatorHost {
  /** Participant uid `<name>::1220<64 hex>`, no PAR:: prefix. */
  uid: string;
  /** Base URL of its co-hosting proxy (https). */
  url: string;
  /** Identity provider the allocation names on that participant. */
  idp: string;
}

export interface CovalidationConfig {
  hosts: CovalidatorHost[];
  /** Always 2 (the one form agent wallets accept). */
  threshold: number;
  /** How long finalize waits for our own participant to see the party active.
   *  At most COVALIDATION_MAX_ACTIVATION_TIMEOUT_MS: the whole finalize must
   *  end inside the wallet's 120 s client timeout. */
  activationTimeoutMs: number;
  /** Our own participant's uid (CANTON_FACILITATOR_MEMBER_ID without PAR::):
   *  the third host. */
  ownUid: string;
  /** The co-hosts' own OIDC client. Required: our node-2 token (a
   *  ParticipantAdmin user's) is never sent to other operators. */
  oidc: { tokenEndpoint: string; clientId: string; clientSecret: string; audience: string };
}

export interface FacilitatorConfig {
  port: number;
  /**
   * Fastify `trustProxy` value controlling how `req.ip` is derived from the
   * X-Forwarded-For chain. This is SECURITY-sensitive: `req.ip` is the
   * rate-limit key for the public /verify endpoint and the second key for the
   * /settle per-payer cap, so a forgeable `req.ip` defeats both limiters.
   *
   * With `trustProxy: true` Fastify trusts the WHOLE forwarded chain and
   * `req.ip` becomes the LEFTMOST (client-supplied, forgeable) XFF entry. We
   * therefore default to trusting only the loopback proxy: a fronting
   * Caddy/Nginx on 127.0.0.1 appends the real client to the right of XFF, and
   * trusting just loopback makes `req.ip` resolve to that real rightmost entry
   * while any client-forged left-hand entries are truncated away. A direct
   * (un-proxied) attacker's forged XFF is ignored entirely — `req.ip` is its
   * real socket peer.
   *
   * Derived from `CANTON_X402_TRUST_PROXY`:
   *   - unset            → `"loopback"` (127.0.0.1/8 + ::1/128) — safe default.
   *   - `"false"`        → no proxy trusted (`req.ip` = socket peer).
   *   - `"true"`         → trust the whole chain (UNSAFE; logs a startup warn).
   *   - an integer `"N"` → refused at startup: Fastify 5.12 reads a hop count
   *                        as trust-nobody, which would silently turn `req.ip`
   *                        into the proxy's address.
   *   - anything else    → comma-separated IP/CIDR/keyword list of trusted
   *                        proxies (e.g. `"10.0.0.0/8"` or `"loopback,10.1.2.3"`).
   */
  trustProxy: boolean | string | string[];
  network: "canton:devnet" | "canton:testnet" | "canton:mainnet";
  participantUrl: string;            // JSON Ledger API v2 base URL
  facilitatorParty: string;          // our facilitator party id
  /** Participant MEMBER id (e.g. `PAR::ftp-validator-1::1220abc`) whose
   *  traffic the marker worker prices and the GS traffic-budget monitor
   *  watches. REQUIRED when the marker worker is enabled: it used to be guessed
   *  as `PAR::<facilitatorParty>`, which is only right when the facilitator
   *  party is the participant's own operator party — for any other FA party the
   *  guess names no member and every round is skipped without a word. Without
   *  markers it stays optional; the traffic monitor then logs once and is
   *  inert. Set via CANTON_FACILITATOR_MEMBER_ID. */
  facilitatorMemberId: string | undefined;
  /** CANTON_X402_TRAFFIC_WARN_REMAINING_MB (default 0.5) in bytes, 1 MB = 1e6: the traffic monitor warns below it. */
  trafficWarnRemainingBytes: number;
  synchronizerId: string;            // Global Synchronizer id we settle on
  scanUrl: string;                   // SV Scan or validator-local Scan proxy
  /** Alternate SV Scan base URLs (comma-separated `CANTON_SCAN_FALLBACK_URLS`),
   *  tried in order when the primary keeps returning a transient 5xx/429 after
   *  its bounded retry. Use a DIFFERENT-operator SV (real independent failure
   *  domain). Empty by default; verify the alternate is reachable +
   *  unauthenticated from the deploy host before setting it. */
  scanFallbackUrls: string[];
  /** Non-Amulet CIP-56 instrument registries: instrument admin party →
   *  DA Registry Utility base URL. JSON object in
   *  `CANTON_X402_TOKEN_REGISTRIES`, e.g.
   *  `{"decentralized-usdc-interchain-rep::1220...":"https://registry.example"}`.
   *  An instrument whose `admin` is listed here has its preapproval resolved on
   *  that utility (per-registrar path) instead of the SV Scan; Amulet is never
   *  listed and stays on the SV Scan. Empty {} by default. */
  tokenRegistries: Record<string, string>;
  /** Instrument identity per registry admin, advertised in `/supported` so a
   *  merchant can read the full `instrumentId` ({admin,id}) plus a display symbol
   *  rather than hardcoding it. JSON object in `CANTON_X402_TOKEN_INSTRUMENTS`,
   *  e.g. `{"decentralized-usdc-interchain-rep::1220...":{"id":"USDCx","symbol":"USDCx"}}`.
   *  Independent of `tokenRegistries` (which stays {admin:url}); an admin absent
   *  here is still advertised by admin alone. Empty {} by default. */
  tokenInstruments: Record<string, { id: string; symbol?: string }>;
  /** OUT-OF-BAND-trusted registry infrastructure parties per instrument admin, for
   *  non-Amulet CIP-56 tokens. JSON object in `CANTON_X402_REGISTRY_TRUSTED_PARTIES`,
   *  e.g. `{"decentralized-usdc-interchain-rep::1220...":["<operator>","<bridge>"]}`.
   *  A real registry `TransferFactory_Transfer` names the registry operator (and,
   *  for a bridged token, the bridge operator) as signatories/observers, so the
   *  facilitator's inline foreign-party backstop must admit them for that admin.
   *  Sourced out-of-band (operator config / registry `/operator` endpoint), never
   *  from the payload. Empty {} by default → Amulet-identical. */
  registryTrustedParties: Record<string, string[]>;
  /** `sv` (public SV Scan, no auth) or `validator` (validator-local
   *  scan-proxy, needs same auth as the participant). DevNet defaults
   *  to `sv` since the SV Scan is unauthenticated and removes one
   *  audience-juggling step. LocalNet/cn-quickstart uses `validator`. */
  scanFlavor: "validator" | "sv";
  /** Send the OIDC token to the SV Scan. Mainnet SV scans are RBAC-gated and
   *  require an authenticated read; testnet/devnet public scans do not. */
  scanAuth: boolean;
  /** transfer-factory ("V3", 1-tx meta-transaction) settle-path master switch.
   *  DEFAULT false on every network: a deploy with TF off never prepares,
   *  verifies, or settles a transfer-factory payment (routes 503 /
   *  fail-closed with invalid_exact_canton_transfer_factory_disabled). Set via
   *  CANTON_X402_TF_ENABLED=true. Mirrors the DIRECT gate pattern. */
  tfEnabled: boolean;
  /** Advertise `transfer-factory` in /supported transferMethods alongside the
   *  primary. Requires `tfEnabled` (advertised ⟹ enabled — /supported can
   *  never advertise an inert path). Set via CANTON_X402_ADVERTISE_TF=true. */
  advertiseTf: boolean;
  /** executeBefore horizon (seconds) when the client does not request one. */
  tfDefaultExecuteBeforeSeconds: number;
  /** Hard ceiling on a client-requested executeBefore horizon (seconds) —
   *  also bounds how long a payer-signed submission stays settleable. At most
   *  3600, so the 24 h sweep never drops a tombstone of bytes still valid. */
  tfMaxExecuteBeforeSeconds: number;
  /** Operational guards for /settle (v1 settlement pays the GS traffic fee, so
   *  /settle is a cost + griefing surface). Per-payer + global sliding-window
   *  caps over `settleRateWindowMs`; a cap of 0 disables it. The circuit breaker
   *  trips after `settleBreakerThreshold` consecutive traffic failures and
   *  refuses settles for `settleBreakerCooldownMs`; threshold 0 disables it. */
  settleRateMaxPerPayer: number;
  /** Sliding-window (ms) over which the breaker counts BOTH failures (for its
   *  decaying count arm) and successes (for its failure-rate arm). Failures
   *  older than this age out, so a slow drip across windows never accumulates.
   *  Default 60s. `CANTON_X402_SETTLE_BREAKER_WINDOW_MS`. */
  settleBreakerWindowMs: number;
  /** RATE arm of the breaker: trip when the windowed failure FRACTION reaches
   *  this (0..1) AND `settleBreakerMinSamples` failures are in the window. The
   *  paced-attacker fix — an attacker who follows every billed-but-zero-funds
   *  burn with one cheap success keeps the decaying COUNT arm near zero, but a
   *  sustained ~50% failure fraction still trips this arm. Default 0.5; `<= 0`
   *  disables the rate arm (count arm only). `CANTON_X402_SETTLE_BREAKER_FAILURE_RATE`. */
  settleBreakerFailureRate: number;
  /** RATE arm guard: minimum windowed failures before the rate arm can trip, so
   *  one early failure at 100% fraction cannot trip it. Default 10.
   *  `CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES`. */
  settleBreakerMinSamples: number;
  /** How long a relayed submission's completion is waited for, ms. A mediator
   *  timeout is reported 30 s after sequencing and has to fit inside. Default
   *  40000, 31000-45000 or the start is refused. `CANTON_X402_COMPLETION_WAIT_MS`. */
  completionWaitMs: number;
  /** Budget for one /settle from its arrival, ms: the relay's execute and its
   *  completion wait end by then, so a merchant SDK that waits 65 s always gets
   *  an answer. Default 55000, 31000-60000 or the start is refused.
   *  `CANTON_X402_SETTLE_DEADLINE_MS`. */
  settleDeadlineMs: number;
  /**
   * Topology reader (packages/topology-reader): where the inline arm gets a
   * payer's protocol signing key so it can verify the payment's signature.
   *
   * The key is only reachable through the participant's admin gRPC API, which
   * Canton ships unauthenticated and all-or-nothing — the same port carries
   * ParticipantRepairService. This process serves an unauthenticated /settle to
   * the internet, so it must NOT hold that access; the reader does, beside the
   * participant, and answers exactly one question over HTTP.
   *
   * Absent → no key source → the verifier refuses every inline payment. That is
   * the correct fail-closed default and is what a deploy does today.
   *
   * CANTON_X402_TOPOLOGY_READER_URL may list several readers, comma-separated,
   * in order of preference. They share one token.
   */
  topologyReaderUrl: string[] | undefined;
  topologyReaderToken: string | undefined;
  /**
   * How long the last keys a reader returned for a payer may stand in when no
   * reader answers (CANTON_X402_TOPOLOGY_READER_STALE_HOURS, default 168,
   * 0 turns it off). See canton/last-known-keys.ts.
   */
  topologyReaderStaleMaxMs: number;
  /**
   * Which merchants the INLINE carriage will burn our own traffic for.
   *
   * /settle is unauthenticated. The inline carriage lets a stranger post a
   * well-formed transaction between two parties we have no relationship with
   * and make us pay to relay it; the feePayer rule only confirms we were named.
   *
   *   open                  today's behaviour exactly. THE DEFAULT.
   *   provider              the merchant's preapproval names US as its app
   *                         provider — an on-ledger fact that requires the
   *                         named provider's own authority to create.
   *   allowlist             the operator declared this merchant.
   *   provider-or-allowlist either proof; the mode to actually run.
   *
   * Do NOT run bare `provider`: a self-provisioned merchant's preapproval names
   * the MERCHANT as provider, and self-provisioning is this repo's documented
   * onboarding route, so `provider` alone would refuse most honest traffic.
   * An unrecognised value THROWS at boot. Falling back to `open` would let a
   * typo silently disable the gate while the operator reads their own .env and
   * believes it is on.
   */
  inlineMerchantPolicy: "open" | "provider" | "allowlist" | "provider-or-allowlist";
  /** Merchant parties accepted by the `allowlist` arms above. */
  inlineMerchantAllowlist: string[];
  /**
   * Extra parties accepted as the payment's `extra.feePayer`, besides
   * `facilitatorParty` (`CANTON_X402_ACCEPTED_FEE_PAYERS`, comma-separated).
   * For a change of facilitator party: merchants quote the feePayer in static
   * config, so the old party is kept accepted until their configs move, while
   * /supported advertises only the new one. Every listed party is also treated
   * as "us" by the self-payment guard, but NOT as a provider proof under the
   * `provider` merchant policy. Default empty.
   */
  acceptedFeePayers: string[];
  /** Rollout stage for the /settle unknown-outcome guard: off (default, no
   *  mark) | observe (record + metric) | enforce (503 on an unresolved mark).
   *  input_contention and insufficient_balance are answered only under
   *  enforce, which tombstones the bytes first; off and observe answer
   *  execute_failed instead. */
  settleDispatchMarkMode: "off" | "observe" | "enforce";
  /** How /settle answers a repeat of a settled payment and an unknown outcome:
   *  "spec" (default) as the scheme requires, a refusal carrying the updateId
   *  and, with the dispatch mark enforced, 503 `settlement_pending`; "legacy"
   *  the success from the record within the deadline and 503
   *  `settle_outcome_unknown`, for merchants on middleware older than express
   *  0.2.9 / next 0.2.8, whose retry of the same payment depends on them.
   *  CANTON_X402_SETTLE_ANSWERS. */
  settleAnswers: "spec" | "legacy";
  /** Max relay submit/execute calls per (party, caller IP) per minute. Each is
   *  a real ledger submission that spends Global Synchronizer traffic. */
  walletSubmitRateMaxPerKey: number;
  /** Per-CALLER ceiling on relay submissions per minute. The per-key cap above
   *  contains a caller-asserted party, so it alone bounds nothing: minting a
   *  fresh well-formed party per request mints a fresh bucket. Default 4x the
   *  per-key cap, so an honest host running several agents is unaffected. */
  walletSubmitRateMaxPerIp: number;
  /**
   * Facilitator-wide ceiling on relay SUBMISSIONS per minute (submit/execute
   * and preapproval/self/commit together), charged just before the participant
   * executes. The per-key and per-IP caps are admission control and cannot
   * bound our Global Synchronizer traffic, which every accepted submission
   * spends: four funded wallets on one IP already reach the per-IP cap of 240,
   * twice the whole /settle ceiling. Callers without a trusted key may use
   * three quarters of it, one network a third of that (refused without a
   * strike: honest agents behind one NAT share it). Default 20: production
   * makes single-digit relay submissions in ten hours, and callers without a
   * key then get 15 a minute of our traffic (one network 5), not 45. A whale
   * merge, the one honest burst, paces itself on the 429s (agent-wallet merge
   * waits out Retry-After). A submission the participant refuses outright
   * gives its slot back. `0` disables. CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL.
   * The same two routes also get a traffic breaker with the /settle breaker's
   * settings (CANTON_X402_SETTLE_BREAKER_*), as their own instance. It opens
   * only on a 5xx traffic answer, and how exhaustion really arrives is not on
   * record (routes/wallet.ts), so this quota is the bound that is proven.
   */
  walletSubmitRateMaxGlobal: number;
  /** What callers without a trusted key may take of walletSubmitRateMaxGlobal, all together;
   *  one network gets a third of it. Unset: three quarters of the global. Set it when the global
   *  is raised for a partner's key, so the anonymous minute does not grow with it.
   *  CANTON_X402_WALLET_SUBMIT_RATE_MAX_ANONYMOUS. */
  walletSubmitRateMaxAnonymous?: number | undefined;
  /** Relay submissions per minute for ONE trusted key (a partner's, the hosted MCP's), inside
   *  the global. Unset: only the global bounds a key. With it, one key's burst cannot take the
   *  minute of the others. CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY. */
  walletSubmitRateMaxPerTrustedKey?: number | undefined;
  /** pay/prepare admissions per minute for a caller without a trusted key, per
   *  (party, caller IP) and per caller IP, charged before the participant read
   *  and the Scan resolve. Without them a successful prepare was unlimited, and
   *  each was a priority Scan read the shared budget never refuses (500 from one
   *  IP filled its window); that read is now priority only for a receiver on the
   *  payment path, best-effort for any other. Defaults 60 and 120: production makes about 3 a day
   *  per IP (1148 from 398 IPs in 10 h), an agent paying once a second makes
   *  60, and an address holding two of them 120. "IP" is the network: an IPv4
   *  address or an IPv6 /64, so rotating addresses inside one /64 does not
   *  reset the caps. No abuse strike. `0` disables each.
   *  CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX(_PER_IP). */
  walletPayPrepareRateMaxPerKey: number;
  walletPayPrepareRateMaxPerIp: number;
  /**
   * Ceiling on external-party ALLOCATIONS per minute across the whole
   * facilitator, regardless of who asks. 0 disables it.
   *
   * The per-IP cap next to this one is admission control, and admission
   * control cannot bound a GLOBAL resource: `onboard/finalize` writes a
   * permanent topology transaction to the Global Synchronizer under our
   * participant, on our traffic, and consumes a user-rights slot
   * (TOO_MANY_USER_RIGHTS is a limit this participant has already met). The
   * route is anonymous in production, so "per IP" costs an attacker one more
   * IP per bucket and costs us a permanent allocation each time.
   *
   * Default 60/min — deliberately generous: measured production onboarding is
   * ~2 per HOUR with a busiest minute of 2, so this is thirty times the
   * observed peak, and it still turns "unbounded × however many IPs you have"
   * into a hard ceiling the operator can lower.
   */
  walletOnboardRateMaxGlobal: number;
  /**
   * ABSOLUTE ceiling on party allocations per 24h, across everyone. The
   * per-minute global above bounds the burst rate but not the total: a script
   * pacing just under it has no daily limit and could exhaust the participant's
   * user-rights slots (Canton default max-rights-per-user = 1000, which we have
   * hit), locking onboarding for every user. This is the hard daily stop.
   * `0` disables. Default 200/day: ~4x the observed peak (~2/hour) while
   * holding a slot-exhaustion attack to a fifth of the 1000-slot budget per
   * day. A default equal to the whole budget only stretches a 12h exhaustion
   * to 24h, which is no protection at all.
   */
  walletOnboardDailyMax: number;
  /** Part of walletOnboardDailyMax for callers without a trusted key, so the
   *  rest stays for the hosted MCP and pay-proxy users. Default: three quarters
   *  of walletOnboardDailyMax. `0` disables. */
  walletOnboardDailyMaxAnonymous: number;
  /** Allocations per 24h for one network (an IPv4 address, an IPv6 /64)
   *  without a trusted key. Default 20. `0` disables. */
  walletOnboardDailyMaxPerIp: number;
  /** Refuse anonymous wallet onboarding from GitHub Actions runner ranges
   *  (api.github.com/meta, reloaded daily). A trusted key still passes.
   *  CANTON_X402_WALLET_ONBOARD_BLOCK_GITHUB_ACTIONS=true. Default off. */
  walletOnboardBlockGithubActions: boolean;
  /** A window in which onboard/finalize refuses new wallets (503 onboarding_paused), for a network topology
   *  freeze: the day before a logical synchronizer upgrade no party can be allocated. ISO 8601 times with a
   *  zone; outside the window nothing changes, so it ends by itself. onboard/prepare stays open (`import`
   *  needs it). CANTON_X402_WALLET_ONBOARD_PAUSED_FROM and CANTON_X402_WALLET_ONBOARD_PAUSED_UNTIL. */
  walletOnboardPause?: { fromMs: number; untilMs: number } | undefined;
  /** Part of walletOnboardDailyMax for callers with a trusted key, so accounts
   *  gathered on the hosted MCP cannot take the whole day either. Default:
   *  three quarters of walletOnboardDailyMax. `0` disables. */
  walletOnboardDailyMaxTrusted: number;
  /** Per-CALLER ceiling on onboard/prepare and onboard/finalize per minute,
   *  each. Kept well below the global minute cap so one IP cannot take the
   *  whole facilitator-wide budget without ever being refused for its own
   *  share. Default 10: one wallet takes one prepare and one finalize, so an
   *  honest user has room for several retries a minute. `0` disables. */
  walletOnboardRateMaxPerIp: number;
  /** X-Agent-Key values of the services that call the relay for many users from
   *  one IP (the hosted MCP, the pay-proxy): a request with one skips the per-IP
   *  caps and abuse bans. Comma-separated. CANTON_X402_WALLET_TRUSTED_KEYS. */
  walletTrustedKeys: string[];
  /**
   * Relay READ routes (balance, holdings, pending, tx-amulets, contracts), per
   * caller IP per minute. Each costs a participant read and is anonymous in
   * production. Default 600: far above a wallet's own polling (20/min while
   * it waits for a starter grant). No facilitator-wide arm: these reads are
   * on the payment path, and a global cap would let a few IPs refuse every
   * wallet. The hosted MCP skips it with a key in `walletTrustedKeys`.
   * `0` disables.
   */
  walletReadRateMaxPerIp: number;
  /**
   * Relay reads that fetch from the SV Scan or a registry (resolve/*,
   * holdings-scan), per caller IP per minute. Stricter: they spend the Scan
   * egress settle depends on. Default 120; every resolve a wallet makes sits
   * next to a ledger submission. holdings-scan carries its own tighter caps,
   * including the only global one. `0` disables.
   */
  walletScanReadRateMaxPerIp: number;
  /**
   * The shared outbound SV Scan budget (scan-budget.ts): requests per minute,
   * every class counted, at or above which BEST-EFFORT reads are refused.
   *
   * All our Scan reads leave from one address that DA meters, and the payment
   * path (Rule 7 on /verify and /settle, the CC pay/prepare resolve) reads the
   * same Scan. Best-effort = what an anonymous caller can multiply: relay Scan
   * reads without a trusted key, and Rule 7 lookups for a merchant no payment
   * has validated for yet. Those stop at this line, are refused for
   * `scanCooldownMs` after any 429 from Scan, and never retry a 429. Payment
   * reads and our own background reads are never refused here; they count, so
   * they come first. Default 300 (5 a second): every relay resolve sits next
   * to a submission, production runs single-digit relay submissions per ten
   * hours, and the payment path's preapproval reads are cached per merchant.
   * `0` turns the budget off (every read as before). CANTON_X402_SCAN_BUDGET_PER_MIN.
   */
  scanBudgetPerMin: number;
  /** After any 429 from Scan, best-effort reads are refused for this long
   *  (ms), so priority retries land on a refilled budget alone. Default 2000:
   *  DA's refusals cleared within a 400-1600 ms backoff when measured. `0`: no
   *  cooldown. CANTON_X402_SCAN_COOLDOWN_MS. */
  scanCooldownMs: number;
  /**
   * Escalating cooldown for repeat abusers (the ToS "temporary suspension"
   * clause). A caller (by IP) that keeps getting refused on agent-side money
   * routes accrues strikes; `abuseStrikesToBan` strikes within
   * `abuseStrikeWindowMs` open a temporary ban of `abuseBaseBanMs`, doubling
   * (`abuseBanMultiplier`) on each further offense up to `abuseMaxBanMs`.
   * `abuseStrikesToBan <= 0` disables the whole mechanism. Distinct from the
   * per-request rate limits (soft, honest bursts) and the circuit breaker
   * (our failures).
   */
  abuseStrikesToBan: number;
  abuseStrikeWindowMs: number;
  abuseBaseBanMs: number;
  abuseBanMultiplier: number;
  abuseMaxBanMs: number;
  /** Minimum gap between two COUNTED strikes for one caller: refusals inside
   *  it are one episode (a retry storm against a soft 429). Default 60s, the
   *  soft limiter's own window, so a ban needs refusals in five separate
   *  minutes, not five requests in one second. */
  abuseStrikeSpacingMs: number;
  /**
   * How many pay/prepare attempts one payer may WASTE per window before the
   * route stops doing the expensive part at all, and the window length.
   *
   * Only refusals caused by the PAYER'S OWN STATE are charged — today that is
   * `insufficient holdings`, the answer that costs a DSO lookup and a full ACS
   * query to reach. A prepare that succeeds costs nothing here, so a busy
   * honest client never sees this budget at all.
   *
   * The point: a failed prepare writes nothing and costs nothing to repeat,
   * which is backwards — successful work is paid for by the resulting payment
   * while failed work is pure loss, and an unfunded client in a retry loop
   * generates only the latter. Charging the loss bounds it.
   *
   * `<= 0` on the count disables the budget entirely.
   */
  walletPrepareWasteMax: number;
  walletPrepareWasteWindowMs: number;
  /** Per-client-IP /settle cap. SEPARATE from per-payer because /settle is
   *  called by the MERCHANT, so one IP aggregates every agent paying through it
   *  — capping it at the per-payer value throttles a whole merchant to one
   *  payer's budget (the multi-agent 429→502). Default 100: well above a single
   *  payer (10) so a merchant fronting many agents is not throttled, yet below
   *  global (120) so it stays a real per-merchant backstop. Raise it for more
   *  multi-agent headroom; `<= 0` disables the IP cap. */
  settleRateMaxPerIp: number;
  settleRateMaxGlobal: number;
  settleRateWindowMs: number;
  settleBreakerThreshold: number;
  settleBreakerCooldownMs: number;
  /** Rate limit for the PUBLIC /verify endpoint. /verify is unauthenticated and
   *  drives Scan/ACS reads under the facilitator's OIDC identity, so an
   *  unthrottled /verify is a read-amplification + DoS surface (confirmed live:
   *  a 15-request burst was never limited). Sliding-window cap keyed by CLIENT
   *  IP over `verifyRateWindowMs`, counting VALID outcomes only: invalid ones
   *  have their own budgets below, so junk a stranger pushes through a merchant
   *  cannot fill the bucket its honest payers need (routes/verify.ts). A
   *  SEPARATE limiter instance from /settle so /verify throttling never consumes
   *  the settle traffic budget. Per-IP only (no global cap) — a global /verify
   *  cap would let one noisy IP deny verification to everyone.
   *
   *  `0` disables THIS cap only, and with it the cap on admissions while the
   *  caller sheds. It used to turn all /verify limiting off; the other /verify
   *  budgets now have their own switches (verifyRateMaxPerPayer,
   *  verifyRateMaxPerPayment, verifyWasteMaxPerIp, verifyWasteMaxPerPayer), so
   *  turning /verify limiting off means setting all five to 0. */
  verifyRateMaxPerIp: number;
  verifyRateWindowMs: number;
  /** INVALID /verify outcomes per caller IP per window. Past it the caller
   *  sheds: only payers that validated through it before are admitted, at most
   *  `verifyRateMaxPerIp` a window, until the window drains. Default 120, the
   *  valid cap: refusing even a first-time payer then takes as much junk as
   *  refusing everyone took before. `0` disables.
   *  CANTON_X402_VERIFY_WASTE_MAX_PER_IP. */
  verifyWasteMaxPerIp: number;
  /** INVALID /verify outcomes per (caller IP, claimed payer) per window; past
   *  it that pair is refused before the work. For a FIRST-TIME payer that
   *  means a stuck client, or junk quoting one party, refuses nobody else. It
   *  does not apply to a payer that has validated through that caller: anyone
   *  can quote its public party, so the cap would let them refuse it. A stuck
   *  RETURNING payer is therefore held only by the caller's waste share
   *  (verifyWasteMaxPerIp): past it the caller sheds, and its first-time payers
   *  wait for the window to drain while returning payers keep paying, up to
   *  the valid cap. Default 20. `0` disables.
   *  CANTON_X402_VERIFY_WASTE_MAX_PER_PAYER. */
  verifyWasteMaxPerPayer: number;
  /** VALID /verify outcomes per (caller IP, proven payer) per window, below the
   *  per-caller valid cap so one payer alone cannot fill it. Default 90: an
   *  honest agent paying one merchant once a second makes 60 payments a minute,
   *  one valid verify each, and 90 leaves it half as much again. `0` disables.
   *  CANTON_X402_VERIFY_RATE_MAX_PER_PAYER. */
  verifyRateMaxPerPayer: number;
  /** VALID /verify outcomes per (caller IP, payment) per window, the payment
   *  keyed by its transaction hash. A payment that validated once can be
   *  replayed to /verify without end; before this, 120 replays of one payment
   *  filled a merchant's whole valid cap. Per caller, because anyone who saw
   *  the payment's bytes can send them: keyed on the payment alone, their
   *  replays used up the merchant's own budget for it. Default 10: one verify per payment, plus retries of the same payment
   *  after a transient error, which is what the middleware asks the payer to
   *  do. `0` disables. CANTON_X402_VERIFY_RATE_MAX_PER_PAYMENT. */
  verifyRateMaxPerPayment: number;
  jwtIssuer: "unsafe-hmac" | "oidc"; // unsafe-hmac for LocalNet only
  jwtSecret: string | undefined;     // for unsafe-hmac
  oidcTokenEndpoint: string | undefined;
  oidcClientId: string | undefined;
  oidcClientSecret: string | undefined;
  oidcScope: string | undefined;
  ledgerApiAudience: string | undefined;
  /**
   * A second participant that still hosts parties not yet moved to the primary
   * (party replication). When set, every relay call for a party goes to the
   * participant that hosts it (see participant-router.ts); new wallets and
   * everything not tied to one party stay on the primary. Unset: one
   * participant, exactly as before. Env: CANTON_SECONDARY_PARTICIPANT_URL,
   * CANTON_SECONDARY_USER_ID and, with JWT_ISSUER=oidc, the matching
   * CANTON_SECONDARY_OIDC_* / CANTON_SECONDARY_LEDGER_API_AUDIENCE.
   */
  /**
   * Co-host every NEW wallet on the secondary participant too
   * (`CANTON_X402_ONBOARD_CO_HOST_UID`: that participant's uid, no PAR::).
   * The party is generated with both participants confirming, threshold 1, and
   * allocated on both, so it never needs replicating later. Needs
   * `secondaryParticipant`. Unset: new wallets are hosted on the primary only.
   */
  onboardCoHostParticipantUid: string | undefined;
  /**
   * Co-validated onboarding (`CANTON_X402_COVALIDATORS`): new wallets whose
   * wallet asks for it ("covalidation-v1") are hosted on this participant plus
   * exactly two others, confirmation threshold 2. Unset: nothing changes.
   * Incompatible with `onboardCoHostParticipantUid`.
   */
  covalidation: CovalidationConfig | undefined;
  /**
   * Protocol version new wallets' topology is serialized for
   * (`CANTON_X402_ONBOARD_TOPOLOGY_PV`). Default 36: the v30 format agent
   * wallets up to 2.8 decode before signing. A PV 37 synchronizer (the
   * 12.12.2026 LSU) still accepts it, while its own default, v31, moves the
   * party's keys to a field those wallets refuse. `auto` omits the field and
   * lets the participant pick.
   */
  onboardTopologyProtocolVersion: number | undefined;
  /**
   * Grant our ledger user CanActAs on each wallet onboarded, on the primary
   * (`CANTON_GRANT_PARTY_RIGHTS`, default true). Set false where the user holds
   * CanReadAsAnyParty + CanExecuteAsAnyParty instead: per-party grants are then
   * unnecessary and would run into the participant's rights-per-user cap.
   */
  grantPartyRights: boolean;
  secondaryParticipant:
    | {
        url: string;
        userId: string;
        /** Same as `grantPartyRights`, for the co-host grant on this participant
         *  (`CANTON_SECONDARY_GRANT_PARTY_RIGHTS`, default true). */
        grantPartyRights: boolean;
        oidcTokenEndpoint: string | undefined;
        oidcClientId: string | undefined;
        oidcClientSecret: string | undefined;
        oidcScope: string | undefined;
        ledgerApiAudience: string | undefined;
      }
    | undefined;
  dbUrl: string | undefined;         // Postgres connection string (wired in M1.2)
  logLevel: "debug" | "info" | "warn" | "error";
  /** Register POST /close (graceful-shutdown route). Default false:
   *  /close is an UNAUTHENTICATED process.exit, so it stays OFF in
   *  production and is enabled only for the x402 conformance harness via
   *  CANTON_X402_ENABLE_CLOSE_ROUTE=true. */
  enableCloseRoute: boolean;
  /** Enable the facilitator-as-provider preapproval route
   *  (POST /v1/merchants/:party/preapproval). Default false: it submits a
   *  money-path AmuletRules_CreateTransferPreapproval and needs live DevNet
   *  validation before production. CANTON_X402_ENABLE_PREAPPROVAL_PROVIDER=true. */
  enablePreapprovalProvider: boolean;
  /** Agent-wallet relay (skill, Phase 1). OFF by default. */
  enableAgentWallet: boolean;
  agentWalletApiKey: string | undefined;
  /**
   * Which DAML choices `/v1/wallet/submit/prepare` will build a transaction
   * for.
   *
   * The relay is deliberately open — that is how the published agent wallet
   * onboards an agent with no credential, and locking it would break every
   * shipped integrator. But "open onboarding" was never meant to imply "build
   * me any transaction you like": the route forwarded `commands` verbatim with
   * no restriction, so anyone could make our participant do unbounded work.
   *
   * They could not MOVE anyone's money that way — execute verifies the party's
   * signature against topology, and the faucet has its own secret — so this is
   * resource abuse rather than theft. It is still ours to pay for.
   *
   * The default is the exact set the shipped client uses, measured from its
   * only call site rather than guessed. `*` disables the check for an operator
   * who knowingly wants the old behaviour.
   */
  walletSubmitChoiceAllowlist: readonly string[];
  /** Templates (`Module:Entity`, package-independent) the wallet relay's
   *  submit/prepare will CREATE directly. Empty (default) = no CreateCommand at
   *  all. The Tradecraft queued mode needs
   *  `TC.V4.Settle.WithdrawalRequest:SettlementWithdrawalRequest`. */
  walletSubmitCreateTemplates: readonly string[];
  /** Exact template / interface ids (`#package-name:Module:Entity`) the relay's
   *  `GET /v1/wallet/:party/contracts` may list. Empty (default) = route off. */
  walletReadIds: readonly string[];
  /** Signed relay reads (CANTON_X402_WALLET_READ_PROOF): off | observe | enforce. Default observe. */
  walletReadProofMode: ReadProofMode;
  /** Uncached signing-key lookups per minute for relay read proofs, all sources
   *  together (CANTON_X402_WALLET_READ_PROOF_LOOKUPS_PER_MIN). */
  walletReadProofLookupsPerMin: number;
  /** The same, per source: an IPv4 address or IPv6 /64 (..._LOOKUPS_PER_SOURCE_PER_MIN). */
  walletReadProofLookupsPerSourcePerMin: number;
  /** Pause of read-proof lookups after the breaker opens, ms (..._BREAKER_MS). */
  walletReadProofBreakerMs: number;
  /** Distinct parties whose lookups must fail to open that breaker (..._BREAKER_PARTIES). */
  walletReadProofBreakerParties: number;
  /** Agent CC faucet (out-of-box e2e). OFF by default on EVERY network incl.
   *  mainnet; the caps below are the guardrail when enabled. The faucet sends a
   *  tiny one-time CC seed from the facilitator's OWN party to an agent party
   *  (the same TransferFactory_Transfer the funder uses — see e2e/fund.mjs), so
   *  an agent can run a real x402 payment with no human funding step. It only
   *  works when the agent-wallet relay is also on. CANTON_X402_FAUCET_ENABLED=true. */
  faucetEnabled: boolean;
  /** Per-claim CC amount (Daml Decimal string). Default "0.02" — enough for one
   *  end-to-end test, no more. CANTON_X402_FAUCET_AMOUNT_CC. */
  faucetAmountCc: string;
  /** Max faucet claims per client IP within faucetWindowMs. Default 5; `<=0`
   *  disables the per-IP cap. CANTON_X402_FAUCET_MAX_PER_IP. */
  faucetMaxPerIp: number;
  /** Rolling-window CC payout ceiling: the faucet refuses (503) once the sum of
   *  payouts within faucetWindowMs would exceed this. Hard bound on worst-case
   *  spend ≈ this value per window. Default "1". CANTON_X402_FAUCET_DAILY_BUDGET_CC. */
  faucetDailyBudgetCc: string;
  /** ALL-TIME (no-window) CC payout ceiling: once the sum of EVERY faucet payout
   *  ever recorded would exceed this, the faucet latches closed (503) until the
   *  claim rows are pruned/reset. Bounds the lifetime bounty even though the
   *  daily budget recurs every window. Default "25"; "0" disables the lifetime
   *  cap (rely on the daily budget alone). CANTON_X402_FAUCET_LIFETIME_CAP_CC. */
  faucetLifetimeCapCc: string;
  /** Window (ms) for BOTH the per-IP cap and the budget sum. Default 24h.
   *  CANTON_X402_FAUCET_WINDOW_MS. */
  faucetWindowMs: number;
  /** When set, the raw faucet route (POST /v1/wallet/faucet/claim) requires a
   *  matching `X-Faucet-Secret` header (constant-time) and 403s otherwise —
   *  locking it to the trusted internal caller (the pay-proxy quest flow) so the
   *  public internet cannot curl the faucet directly. UNSET (default) → no gate
   *  (dev/back-compat). CANTON_X402_FAUCET_INTERNAL_SECRET. */
  faucetInternalSecret: string | undefined;
  /** GLOBAL burst cap: max faucet claims per `faucetBurstWindowMs` across ALL
   *  non-exempt callers. The daily budget bounds the 24h total but NOT a fast
   *  burst (a 500-claims-in-10-min flood fits under a big daily budget); this
   *  throttles the burst itself so nobody can hammer the public faucet. It is
   *  IP-independent (one shared bucket), so it works even when abusers rotate IPs
   *  or legit callers share one. Low-rate legit callers (a dev running auto_fund
   *  once) never hit it. `0` (default) disables it. CANTON_X402_FAUCET_MAX_GLOBAL_PER_MIN. */
  faucetMaxGlobalPerMin: number;
  /** Rolling window (ms) for the global burst cap. Default 60000 (1 min).
   *  CANTON_X402_FAUCET_BURST_WINDOW_MS. */
  faucetBurstWindowMs: number;
  /** Client IPs EXEMPT from the per-IP + global-burst faucet caps — trusted
   *  internal callers that do their OWN limiting. In prod this is the pay-proxy's
   *  internal docker IP (the quest funds only in STEP 2 after a real payment and
   *  is bounded by its own budget, so it must not be throttled by the raw-faucet
   *  burst cap). The per-party-once guard + daily budget still apply to exempt
   *  callers. Comma-separated; empty (default) → no exemptions.
   *  CANTON_X402_FAUCET_IP_EXEMPT. */
  faucetIpExempt: string[];
  /** Pay every newly onboarded wallet one faucet grant (`faucetAmountCc`) right
   *  after its party is allocated, so an agent's new wallet starts funded. Same
   *  guards as the faucet route: once per party, the daily budget, the lifetime
   *  cap, the per-IP cap, the burst cap and `faucetIpExempt`, plus
   *  `faucetOnboardMaxPerIp`. A refused grant never fails the onboarding. Needs
   *  the faucet enabled. CANTON_X402_FAUCET_ON_ONBOARD=true. */
  faucetOnOnboard: boolean;
  /** Max starter grants per client IP within faucetWindowMs. Parties are free
   *  to mint, so the per-party-once guard alone lets one host take the whole
   *  daily budget. Default 3; `0` disables. CANTON_X402_FAUCET_ONBOARD_MAX_PER_IP. */
  faucetOnboardMaxPerIp: number;
  /** Send faucet grants through packages/grant-sender (the Canton Rust SDK)
   *  instead of the ledger client. Same transaction, token and limits.
   *  CANTON_X402_FAUCET_RUST_SENDER=true. */
  faucetRustSender: boolean;
  /** Bearer token required for merchant-registry MUTATIONS
   *  (POST /v1/merchants/register and /:cid/accept). These make the
   *  facilitator party submit on-ledger writes, so they must not be
   *  anonymous. When UNSET, the mutation routes are disabled (503) —
   *  fail-secure. The read-only GET lookup stays public. Set via
   *  CANTON_X402_OPERATOR_TOKEN. */
  operatorToken: string | undefined;
  /** SV Scan URLs for attribution traffic fetching (comma-separated).
   *  Empty → attribution disabled even when DATABASE_URL is set.
   *  Always used with flavor:"sv". */
  attributionScanUrls: string[];
  /** Default false. The ledger token is never sent to an attribution Scan;
   *  true only logs a boot warning. */
  attributionScanAuth: boolean;
  /** When true, /settle returns error if attribution.record() fails.
   *  buildServices throws on startup if required but DB or scan URLs absent. */
  attributionRequired: boolean;
  /** Participant UIDs whose traffic is excluded from eligible_bytes. */
  excludedParticipants: string[];
  /** Parties whose transactions are excluded from eligible_bytes. */
  excludedParties: string[];
  /** Paid marker worker. When enabled, emits one FeaturedAppActivityMarker per
   *  mining round with weight = Σ traffic bytes / 1e6 * $60/MB. Requires
   *  DATABASE_URL (same DB as attribution). */
  markerEnabled: boolean;
  /** FTP party that holds the FeaturedAppRight and submits the markers; it also
   *  receives the app reward unless `markerBeneficiary` names another party. */
  markerFtpParty: string | undefined;
  /** Ledger userId for the FeaturedAppRight_CreateActivityMarker submission. */
  markerUserId: string | undefined;
  /** Who mints the marker reward (`CANTON_X402_MARKER_BENEFICIARY`). Unset:
   *  `markerFtpParty`. Set it when the marker party is not a wallet user on
   *  any validator (nobody would mint its coupons): name the validator operator
   *  whose wallet mints them, e.g. the one paying the facilitator's traffic. */
  markerBeneficiary: string | undefined;
  /** Marker weight multiplier (`CANTON_X402_MARKER_WEIGHT_MULTIPLIER`) — the
   *  overuse / cost-recovery coefficient applied to the round's total GS traffic
   *  weight (target 1.15 = +15%). Env-driven, re-tunable with a restart and no
   *  image rebuild; tune down if live overuse approaches the FA cap. Default 1.15;
   *  any non-numeric or non-positive value falls back to the default. */
  markerWeightMultiplier: number;
  /** Hard per-round FA marker weight ceiling in USD
   *  (`CANTON_X402_MARKER_MAX_WEIGHT_PER_ROUND`). Clamps an abuse/anomaly traffic
   *  spike so a single round can never be amplified into an overuse-cap breach.
   *  Default 1000; non-numeric/non-positive falls back to the default. */
  markerMaxWeightPerRound: number;
  /** Per-round free-base traffic grant in bytes added to the paid delta before
   *  pricing (`CANTON_X402_MARKER_FREE_BYTES_PER_ROUND`). Default 0 — claim only
   *  the purchased delta. Set it ONLY if the node's own built-in free-base FA
   *  emission is off; with that emission on, a non-zero value double-counts the
   *  free base and over-emits markers. Unlike the other marker knobs 0 is a
   *  MEANINGFUL value, so only negative/non-numeric falls back to the default. */
  markerFreeBytesPerRound: number;
  /** Attribution retry-worker tick interval in ms
   *  (`CANTON_X402_ATTRIBUTION_RETRY_MS`). Controls how quickly settled rows
   *  get their traffic bytes after Scan indexes the update — and therefore how
   *  fresh the per-round marker weights are (half a mining round is ~5 min, so
   *  the old fixed 5-minute tick could miss a round's window). Default 60s;
   *  clamped to ≥15s so a misconfig cannot hammer Scan. The worker is
   *  overlap-guarded, so a long tick (many pending rows × 500ms pacing) simply
   *  delays the next tick instead of stacking. */
  attributionRetryIntervalMs: number;
  /**
   * Bazaar discovery listing served at `GET /discovery/resources`. Each entry
   * advertises a payable resource URL plus the `accepts[]` payment-requirements
   * (the "input schema") an agent needs to pay for it. Operator-supplied via
   * `CANTON_X402_DISCOVERY_RESOURCES` (a JSON array); empty by default so the
   * endpoint stays a valid empty Bazaar until resources are registered.
   */
  discoveryResources: DiscoveryResource[];
}

/**
 * One entry in the `GET /discovery/resources` Bazaar listing. `accepts` mirrors
 * the `accepts[]` a 402 response for `resource` would carry, so a
 * discovery-driven agent gets the endpoint and the exact payment schema in one
 * read. `accepts` is a structural pass-through (shape-checked, not deeply
 * validated) so the registry survives PaymentRequirements evolution without a
 * config-parser change.
 */
export type DiscoveryResource = {
  /** The payable resource URL (e.g. `https://api.example.com/inference`). */
  resource: string;
  /** Resource transport type. Defaults to `"http"`. */
  type: string;
  /** Payment-requirements entries a client can satisfy to unlock `resource`. */
  accepts: unknown[];
  /** Optional free-form metadata (title, description, docs URL, ...). */
  metadata?: Record<string, unknown>;
  /** Optional ISO-8601 timestamp of the last registry update. */
  lastUpdated?: string;
};

/**
 * Parse `CANTON_X402_TRUST_PROXY` into a Fastify `trustProxy` value. See the
 * doc on {@link FacilitatorConfig.trustProxy} for the security rationale and the
 * accepted forms. Exported for unit testing.
 */
export function parseTrustProxy(
  raw: string | undefined
): boolean | string[] {
  // Default: trust only the loopback proxy (the documented Caddy/Nginx deploys
  // front the facilitator from 127.0.0.1). This is the SAFE default — a
  // client-forged XFF left of the proxy's appended real-client entry is
  // truncated, and a direct attacker's XFF is ignored entirely.
  if (raw === undefined || raw.trim() === "") return ["loopback"];
  const v = raw.trim();
  if (v.toLowerCase() === "false") return false;
  if (v.toLowerCase() === "true") return true; // UNSAFE; warned at startup.
  // A bare integer used to be a hop count. Refuse it rather than let it mean
  // something else now.
  if (/^\d+$/.test(v)) {
    throw new Error(
      `CANTON_X402_TRUST_PROXY="${v}": a hop count is no longer accepted. Fastify 5.12 ` +
        "treats a number as trust-nobody, so req.ip would silently become the proxy. " +
        "Set the proxy's IP/CIDR or a preset such as uniquelocal or loopback."
    );
  }
  // Otherwise a comma-separated IP/CIDR/keyword list of trusted proxies.
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env: ${name}`);
  return v;
}

/**
 * Parse `CANTON_X402_DISCOVERY_RESOURCES` (a JSON array of {@link DiscoveryResource})
 * into the Bazaar listing. Unset or empty → `[]` (a valid empty Bazaar).
 * Malformed JSON, a non-array, or an entry missing a `resource` string or a
 * non-empty `accepts` array is a fail-fast startup error, so a bad registration
 * is caught at deploy rather than silently dropping the resource. Exported for
 * unit testing.
 */
export function parseDiscoveryResources(
  raw: string | undefined
): DiscoveryResource[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(
      `CANTON_X402_DISCOVERY_RESOURCES is not valid JSON: ${(e as Error).message}`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `CANTON_X402_DISCOVERY_RESOURCES must be a JSON array of resource entries`
    );
  }
  return parsed.map((item, i) => {
    const o = (item ?? {}) as Partial<DiscoveryResource>;
    if (typeof o.resource !== "string" || o.resource.trim() === "") {
      throw new Error(
        `CANTON_X402_DISCOVERY_RESOURCES[${i}] is missing a non-empty "resource" string`
      );
    }
    if (!Array.isArray(o.accepts) || o.accepts.length === 0) {
      throw new Error(
        `CANTON_X402_DISCOVERY_RESOURCES[${i}] ("${o.resource}") must have a non-empty "accepts" array`
      );
    }
    return {
      resource: o.resource,
      type:
        typeof o.type === "string" && o.type.trim() !== "" ? o.type : "http",
      accepts: o.accepts,
      ...(o.metadata !== undefined ? { metadata: o.metadata } : {}),
      ...(typeof o.lastUpdated === "string"
        ? { lastUpdated: o.lastUpdated }
        : {}),
    };
  });
}

/**
 * A non-negative number from an env var, or the documented default.
 *
 * These fields are COST CAPS. A bare `Number()` turns a typo into NaN, and
 * every `>=` comparison against NaN is false — so a misspelled value does not
 * fall back, it REMOVES the cap, while the operator reads their own .env and
 * believes the limit is on. Silent removal of a limit is the one outcome worth
 * writing a helper to prevent.
 *
 * The helper did it anyway, through a door it did not look at. `??` only
 * substitutes for null/undefined, so a variable that is SET BUT EMPTY passed
 * straight through — and `Number("")` is 0, which satisfies `n >= 0`. Zero is
 * not a small cap here, it is the DISABLED sentinel for every consumer:
 * `<= 0 disables this cap` (rate-limit.ts) for the settle/verify/wallet
 * limiters, `<= 0 disables the breaker entirely` for the traffic breaker, and
 * a window of 0 makes the sliding window drop every hit it just recorded.
 *
 * `KEY=` with nothing after it is this repo's own house style for a placeholder
 * in the ops .env.example files, and the compose files pass those keys through bare —
 * so the shape that removes every cap is the shape an operator is invited to
 * write. Empty and whitespace now mean exactly what unset means.
 *
 * A non-empty value that is merely WRONG still falls back, which is this file's
 * existing, tested decision and a safe one: the fallback is the documented cap,
 * not "no cap". Only the empty case had to change.
 */
function numericEnv(raw: string | undefined, fallback: number): number {
  // EMPTY MEANS UNSET. Everything below already handled a typo correctly; this
  // line is the one that was missing, and it is the dangerous one.
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** A positive integer from the environment, or undefined when unset or empty. Anything else
 *  stops the start: for a cap, falling back to a default could open it wider than meant. */
function optionalPositiveIntEnv(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer (got "${raw}")`);
  return n;
}

/** An integer from the environment within [min, max]; unset or empty means the
 *  default. Anything else stops the start. */
function boundedIntEnv(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max} (got "${raw}")`);
  }
  return n;
}

/** A positive integer from the environment; empty means the default. Zero is
 *  refused rather than read as "off": for the read-proof lookup budgets 0 would
 *  make every proof unverifiable, and a breaker of 0 parties or 0 ms is
 *  meaningless. Turning read proofs off is CANTON_X402_WALLET_READ_PROOF=off. */
function positiveIntEnv(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive integer (got "${raw}"); use CANTON_X402_WALLET_READ_PROOF=off to turn read proofs off`);
  }
  return n;
}

const PARTICIPANT_UID_RE = /^[^:\s]+::1220[0-9a-f]{64}$/;
/** The hosting form agent wallets accept: our participant + two co-hosts, threshold 2. */
const COVALIDATION_HOST_COUNT = 2;
const COVALIDATION_THRESHOLD = 2;
const COVALIDATION_DEFAULT_ACTIVATION_TIMEOUT_MS = 60_000;
/** Co-host allocate (20 s) + our allocate (20 s) + this must stay under the
 *  wallet's 120 s relay timeout, with room for the wallet's own overhead. */
const COVALIDATION_MAX_ACTIVATION_TIMEOUT_MS = 60_000;

/**
 * CANTON_X402_COVALIDATORS and its companions. Unset: undefined and every
 * other CANTON_X402_COVALIDATION_* variable is ignored (a switch-off must not
 * stop the relay starting). Set: anything the wallet would refuse is refused
 * here, so a misconfigured relay never starts.
 */
function parseCovalidation(coHostUid: string | undefined, network: string): CovalidationConfig | undefined {
  const raw = (process.env.CANTON_X402_COVALIDATORS ?? "").trim();
  if (raw === "") return undefined;
  if (coHostUid) {
    throw new Error(
      "CANTON_X402_COVALIDATORS and CANTON_X402_ONBOARD_CO_HOST_UID are different hosting forms: set only one"
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("CANTON_X402_COVALIDATORS must be a JSON list of {uid,url,idp}");
  }
  if (!Array.isArray(parsed) || parsed.length !== COVALIDATION_HOST_COUNT) {
    throw new Error(
      `CANTON_X402_COVALIDATORS must list exactly ${COVALIDATION_HOST_COUNT} co-hosts (agent wallets accept only our participant plus two)`
    );
  }
  if (network !== "canton:mainnet") {
    throw new Error(
      `CANTON_X402_COVALIDATORS: the pinned co-validated hosting is a MainNet set, CANTON_NETWORK is ${network}`
    );
  }
  const memberId = process.env.CANTON_FACILITATOR_MEMBER_ID;
  if (!memberId) {
    throw new Error(
      "CANTON_X402_COVALIDATORS needs CANTON_FACILITATOR_MEMBER_ID (PAR::<our participant uid>): " +
        "our participant is the third host and must be the pinned one"
    );
  }
  const ownUid = memberId.replace(/^PAR::/, "");
  const seen = new Set<string>();
  const hosts = parsed.map((h: unknown, i): CovalidatorHost => {
    const o = (h ?? {}) as Record<string, unknown>;
    const at = `CANTON_X402_COVALIDATORS[${i}]`;
    if (typeof o.uid !== "string" || !PARTICIPANT_UID_RE.test(o.uid)) {
      throw new Error(`${at}.uid must be a participant uid <name>::1220<64 hex> (no PAR:: prefix)`);
    }
    if (ownUid !== undefined && o.uid === ownUid) {
      throw new Error(`${at}.uid names the participant this facilitator runs on (CANTON_FACILITATOR_MEMBER_ID)`);
    }
    if (seen.has(o.uid)) throw new Error(`${at}.uid is listed twice`);
    seen.add(o.uid);
    let url: URL;
    try {
      url = new URL(String(o.url));
    } catch {
      throw new Error(`${at}.url must be an https URL`);
    }
    if (url.protocol !== "https:") throw new Error(`${at}.url must be an https URL`);
    if (typeof o.idp !== "string" || o.idp.trim() === "") {
      throw new Error(`${at}.idp (identity provider id on that participant) is required`);
    }
    return { uid: o.uid, url: url.toString().replace(/\/+$/, ""), idp: o.idp.trim() };
  });
  const hostSet = [ownUid, ...hosts.map((h) => h.uid)].sort();
  const pinnedSet = [...COVALIDATED_HOSTING_UIDS].sort();
  if (hostSet.length !== pinnedSet.length || hostSet.some((u, i) => u !== pinnedSet[i])) {
    throw new Error(
      "CANTON_X402_COVALIDATORS plus our own participant (CANTON_FACILITATOR_MEMBER_ID) must be exactly " +
        `the set agent wallets pin: ${pinnedSet.join(", ")}; got ${hostSet.join(", ")}`
    );
  }
  const thresholdRaw = (process.env.CANTON_X402_COVALIDATION_THRESHOLD ?? "").trim();
  if (thresholdRaw !== "" && thresholdRaw !== String(COVALIDATION_THRESHOLD)) {
    throw new Error(
      `CANTON_X402_COVALIDATION_THRESHOLD must be ${COVALIDATION_THRESHOLD} (the only threshold agent wallets accept), got "${thresholdRaw}"`
    );
  }
  const timeoutRaw = (process.env.CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS ?? "").trim();
  const activationTimeoutMs =
    timeoutRaw === "" ? COVALIDATION_DEFAULT_ACTIVATION_TIMEOUT_MS : Number(timeoutRaw);
  if (
    !Number.isInteger(activationTimeoutMs) ||
    activationTimeoutMs <= 0 ||
    activationTimeoutMs > COVALIDATION_MAX_ACTIVATION_TIMEOUT_MS
  ) {
    throw new Error(
      `CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS must be a positive integer up to ${COVALIDATION_MAX_ACTIVATION_TIMEOUT_MS} ` +
        "(the whole finalize has to end inside the wallet's 120 s timeout)"
    );
  }
  const oidcEnv = {
    tokenEndpoint: process.env.CANTON_X402_COVALIDATION_OIDC_TOKEN_ENDPOINT?.trim(),
    clientId: process.env.CANTON_X402_COVALIDATION_OIDC_CLIENT_ID?.trim(),
    clientSecret: process.env.CANTON_X402_COVALIDATION_OIDC_CLIENT_SECRET?.trim(),
    audience: process.env.CANTON_X402_COVALIDATION_OIDC_AUDIENCE?.trim(),
  };
  const setCount = Object.values(oidcEnv).filter((v) => v).length;
  // The node-2 token is a ParticipantAdmin user's. A co-host needs only a
  // subject it knows (the identity provider), which may have no user on node 2.
  if (setCount !== 4) {
    throw new Error(
      "CANTON_X402_COVALIDATORS needs its own OIDC client: set CANTON_X402_COVALIDATION_OIDC_TOKEN_ENDPOINT, " +
        "_CLIENT_ID, _CLIENT_SECRET and _AUDIENCE (all four). Our node-2 token is never sent to other operators."
    );
  }
  return {
    hosts,
    threshold: COVALIDATION_THRESHOLD,
    activationTimeoutMs,
    ownUid,
    oidc: oidcEnv as CovalidationConfig["oidc"],
  };
}

/** The onboarding pause window from its two env values: both or neither, ISO 8601 with a zone, UNTIL after FROM. */
export function parseOnboardPause(from: string | undefined, until: string | undefined): { fromMs: number; untilMs: number } | undefined {
  const f = from?.trim() ?? "";
  const u = until?.trim() ?? "";
  if (f === "" && u === "") return undefined;
  if (f === "" || u === "") {
    throw new Error("CANTON_X402_WALLET_ONBOARD_PAUSED_FROM and CANTON_X402_WALLET_ONBOARD_PAUSED_UNTIL are set together");
  }
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  for (const [name, value] of [["FROM", f], ["UNTIL", u]] as const) {
    if (!iso.test(value) || Number.isNaN(Date.parse(value))) {
      throw new Error(`CANTON_X402_WALLET_ONBOARD_PAUSED_${name} is not an ISO 8601 time with a zone: ${value}`);
    }
  }
  const fromMs = Date.parse(f);
  const untilMs = Date.parse(u);
  if (untilMs <= fromMs) throw new Error("CANTON_X402_WALLET_ONBOARD_PAUSED_UNTIL is not after CANTON_X402_WALLET_ONBOARD_PAUSED_FROM");
  return { fromMs, untilMs };
}

export function loadConfig(): FacilitatorConfig {
  const network = required("CANTON_NETWORK");
  if (
    network !== "canton:devnet" &&
    network !== "canton:testnet" &&
    network !== "canton:mainnet"
  ) {
    throw new Error(
      `CANTON_NETWORK must be canton:devnet, canton:testnet, or canton:mainnet`
    );
  }
  const jwtIssuer = (process.env.JWT_ISSUER ?? "unsafe-hmac") as
    | "unsafe-hmac"
    | "oidc";

  // Fail fast on misconfiguration so a production facilitator can't
  // boot with an empty OIDC client_id that 401s on the first ledger
  // call. For unsafe-hmac the validation in services.ts (mintUnsafeHmacJwt)
  // is sufficient.
  if (jwtIssuer === "oidc") {
    for (const v of [
      "OIDC_TOKEN_ENDPOINT",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "LEDGER_API_AUDIENCE",
    ]) {
      if (!process.env[v]) {
        throw new Error(
          `JWT_ISSUER=oidc requires ${v}. Set it in the facilitator env, ` +
            `or switch to JWT_ISSUER=unsafe-hmac for LocalNet testing.`
        );
      }
    }
  }

  const scanFlavor = (process.env.CANTON_SCAN_FLAVOR ??
    (jwtIssuer === "oidc" ? "sv" : "validator")) as "validator" | "sv";
  if (scanFlavor !== "validator" && scanFlavor !== "sv") {
    throw new Error(
      `CANTON_SCAN_FLAVOR must be "validator" or "sv" (got ${scanFlavor})`
    );
  }

  // transfer-factory ("V3") gate — the sole settlement method now runs behind a
  // rounds-safe rollout gate: DEFAULT OFF everywhere; the advertise knob requires
  // the master switch so /supported can never advertise an inert path.
  const tfEnabled = process.env.CANTON_X402_TF_ENABLED === "true";
  const advertiseTf =
    tfEnabled && process.env.CANTON_X402_ADVERTISE_TF === "true";

  // Faucet gives away REAL CC when enabled, so fail fast on a footgun config:
  // a non-positive amount, or a budget that cannot cover even one payout (which
  // would 503 every claim). The caps themselves are the runtime guardrail.
  const faucetEnabled = process.env.CANTON_X402_FAUCET_ENABLED === "true";
  const faucetAmountCc = process.env.CANTON_X402_FAUCET_AMOUNT_CC ?? "0.02";
  const faucetDailyBudgetCc = process.env.CANTON_X402_FAUCET_DAILY_BUDGET_CC ?? "1";
  const faucetLifetimeCapCc =
    process.env.CANTON_X402_FAUCET_LIFETIME_CAP_CC ?? "25";
  const walletTrustedKeys = (process.env.CANTON_X402_WALLET_TRUSTED_KEYS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const shortKey = walletTrustedKeys.findIndex((k) => k.length < 32);
  if (shortKey !== -1) {
    // Each key lifts the per-IP caps for whoever sends it, so it must not be guessable.
    throw new Error(`CANTON_X402_WALLET_TRUSTED_KEYS: key ${shortKey + 1} is shorter than 32 characters`);
  }
  const secondaryUrl = process.env.CANTON_SECONDARY_PARTICIPANT_URL || undefined;
  const coHostUid = process.env.CANTON_X402_ONBOARD_CO_HOST_UID || undefined;
  if (coHostUid && !secondaryUrl) {
    throw new Error(
      "CANTON_X402_ONBOARD_CO_HOST_UID allocates new wallets on the secondary participant too: " +
        "it needs CANTON_SECONDARY_PARTICIPANT_URL"
    );
  }
  if (coHostUid && network === "canton:mainnet") {
    // The two-host threshold-1 form: agent-wallet 2.12 refuses it on MainNet (only the
    // pinned trio or one node alone), so every new wallet would fail to onboard.
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "CANTON_X402_ONBOARD_CO_HOST_UID builds a two-host threshold-1 hosting that agent-wallet 2.12 refuses on MainNet; unset it",
      })
    );
  }
  if (coHostUid) {
    // Every onboarding would fail on a malformed uid, and on the primary's own
    // uid (left set after the swap) the co-host allocation lands on a
    // participant the topology does not name.
    if (!/^[^:\s]+::1220[0-9a-f]{64}$/.test(coHostUid)) {
      throw new Error(
        "CANTON_X402_ONBOARD_CO_HOST_UID must be a participant uid <name>::1220<64 hex> " +
          `(no PAR:: prefix), got ${coHostUid}`
      );
    }
    if (process.env.CANTON_FACILITATOR_MEMBER_ID === `PAR::${coHostUid}`) {
      throw new Error(
        "CANTON_X402_ONBOARD_CO_HOST_UID names the participant this facilitator runs on " +
          "(CANTON_FACILITATOR_MEMBER_ID); it must be the secondary. Unset it once the secondary is retired."
      );
    }
  }

  const covalidation = parseCovalidation(coHostUid, network);
  if (secondaryUrl && process.env.CANTON_PARTICIPANT_URL &&
      participantId(secondaryUrl) === participantId(process.env.CANTON_PARTICIPANT_URL)) {
    // A settle records the participant by URL; two names for one URL make
    // that record ambiguous.
    throw new Error("CANTON_SECONDARY_PARTICIPANT_URL must be a different participant from CANTON_PARTICIPANT_URL");
  }
  if (secondaryUrl) {
    const needs = ["CANTON_SECONDARY_USER_ID"];
    if (jwtIssuer === "oidc") {
      needs.push(
        "CANTON_SECONDARY_OIDC_TOKEN_ENDPOINT",
        "CANTON_SECONDARY_OIDC_CLIENT_ID",
        "CANTON_SECONDARY_OIDC_CLIENT_SECRET",
        "CANTON_SECONDARY_LEDGER_API_AUDIENCE"
      );
    }
    for (const v of needs) {
      if (!process.env[v]) {
        throw new Error(`CANTON_SECONDARY_PARTICIPANT_URL is set, so ${v} is required`);
      }
    }
  }

  // The marker weight is this member's traffic. Guessing the member from the
  // facilitator party silently skips every round once the FA party is not the
  // participant's own operator party, so the member id must be explicit.
  if (process.env.CANTON_X402_MARKER_ENABLED === "true" && !process.env.CANTON_FACILITATOR_MEMBER_ID) {
    throw new Error(
      "CANTON_X402_MARKER_ENABLED=true needs CANTON_FACILITATOR_MEMBER_ID " +
        "(the participant member whose traffic the markers price, e.g. PAR::<participant uid>)"
    );
  }
  // A malformed beneficiary would be rejected by the ledger on every round,
  // silently ending emission; refuse to start instead.
  const markerBeneficiary = process.env.CANTON_X402_MARKER_BENEFICIARY?.trim();
  if (markerBeneficiary && !/^[^:\s]+::1220[0-9a-f]{64}$/.test(markerBeneficiary)) {
    throw new Error(
      "CANTON_X402_MARKER_BENEFICIARY must be a party id <hint>::1220<64 hex>, " +
        `got ${markerBeneficiary}`
    );
  }
  if (process.env.CANTON_X402_FAUCET_ON_ONBOARD === "true" && !faucetEnabled) {
    // Otherwise every new wallet is told nothing and silently gets nothing.
    throw new Error(
      "CANTON_X402_FAUCET_ON_ONBOARD=true pays the starter grant from the faucet: " +
        "it needs CANTON_X402_FAUCET_ENABLED=true"
    );
  }
  if (faucetEnabled) {
    const amt = Number(faucetAmountCc);
    const budget = Number(faucetDailyBudgetCc);
    const lifetime = Number(faucetLifetimeCapCc);
    if (!(amt > 0)) {
      throw new Error(
        `CANTON_X402_FAUCET_AMOUNT_CC must be a positive number when the faucet ` +
          `is enabled (got ${JSON.stringify(faucetAmountCc)})`
      );
    }
    if (!(budget >= amt)) {
      throw new Error(
        `CANTON_X402_FAUCET_DAILY_BUDGET_CC (${budget}) must be >= ` +
          `CANTON_X402_FAUCET_AMOUNT_CC (${amt}) — a budget below one payout ` +
          `would reject every claim`
      );
    }
    // Lifetime cap: "0" (disabled) is exempt; any positive value must cover at
    // least one payout, else the faucet would 503 from the very first claim.
    if (lifetime > 0 && !(lifetime >= amt)) {
      throw new Error(
        `CANTON_X402_FAUCET_LIFETIME_CAP_CC (${lifetime}) must be 0 (disabled) ` +
          `or >= CANTON_X402_FAUCET_AMOUNT_CC (${amt}) — a positive cap below ` +
          `one payout would reject every claim`
      );
    }
    // The faucet dispenses REAL CC and its per-party-once + lifetime guards are
    // only durable on Postgres. The in-memory fallback re-opens every party (and
    // resets the lifetime total) on restart, so NEVER run the money faucet
    // without a database. Fail fast rather than silently spend.
    if (!process.env.DATABASE_URL) {
      throw new Error(
        `CANTON_X402_FAUCET_ENABLED=true requires DATABASE_URL: the faucet sends ` +
          `real CC and its per-party-once + lifetime caps must be durable across ` +
          `restarts (the in-memory store re-opens every party on restart). Set ` +
          `DATABASE_URL, or disable the faucet.`
      );
    }
  }

  // HOW /settle ANSWERS REPEATS AND UNKNOWN OUTCOMES. "spec" answers an
  // unknown outcome `settlement_pending`, and its retry is safe only when the
  // dispatch mark lets the retry look the submission up instead of relaying it
  // again. So under spec the mark defaults to enforce, and spec with an
  // explicit off or observe refuses to start. legacy keeps its own default.
  const settleAnswers = (() => {
    const raw = process.env.CANTON_X402_SETTLE_ANSWERS;
    if (raw === undefined || raw.trim() === "") return "spec" as const;
    const v = raw.trim();
    if (v !== "spec" && v !== "legacy") {
      throw new Error(`CANTON_X402_SETTLE_ANSWERS must be spec or legacy, got ${JSON.stringify(v)}`);
    }
    return v;
  })();
  const settleDispatchMarkMode = (() => {
    const raw = process.env.CANTON_X402_SETTLE_DISPATCH_MARK;
    if (raw === undefined || raw.trim() === "") {
      return settleAnswers === "spec" ? ("enforce" as const) : ("off" as const);
    }
    const v = raw.trim();
    if (v !== "off" && v !== "observe" && v !== "enforce") {
      throw new Error(
        `CANTON_X402_SETTLE_DISPATCH_MARK must be one of off|observe|enforce, ` +
          `got ${JSON.stringify(v)}`
      );
    }
    if (settleAnswers === "spec" && v !== "enforce") {
      throw new Error(
        `CANTON_X402_SETTLE_ANSWERS=spec needs CANTON_X402_SETTLE_DISPATCH_MARK=enforce, got ${v}: ` +
          `without the mark, the retry a pending answer asks for relays the payment again. ` +
          `Set the mark to enforce, or the answers to legacy.`
      );
    }
    return v;
  })();

  return {
    port: Number(process.env.PORT ?? 4022),
    trustProxy: parseTrustProxy(process.env.CANTON_X402_TRUST_PROXY),
    network,
    participantUrl: required("CANTON_PARTICIPANT_URL"),
    facilitatorParty: required("CANTON_FACILITATOR_PARTY"),
    facilitatorMemberId: process.env.CANTON_FACILITATOR_MEMBER_ID || undefined,
    trafficWarnRemainingBytes: numericEnv(process.env.CANTON_X402_TRAFFIC_WARN_REMAINING_MB, 0.5) * 1_000_000,
    synchronizerId: required("CANTON_SYNCHRONIZER_ID"),
    scanUrl: required("CANTON_SCAN_URL"),
    scanFallbackUrls: (process.env.CANTON_SCAN_FALLBACK_URLS ?? "")
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean),
    scanFlavor,
    scanAuth: process.env.CANTON_SCAN_AUTH === "true",
    tokenRegistries: (() => {
      const raw = process.env.CANTON_X402_TOKEN_REGISTRIES;
      if (!raw || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const out: Record<string, string> = {};
          for (const [admin, url] of Object.entries(
            parsed as Record<string, unknown>
          )) {
            if (typeof url === "string" && url.trim()) {
              out[admin] = url.trim().replace(/\/$/, "");
            }
          }
          return out;
        }
      } catch {
        /* fall through to empty — an unparseable value must not settle CC on a
           registry the operator did not actually configure */
      }
      console.warn(
        "CANTON_X402_TOKEN_REGISTRIES is set but not a valid JSON object of {admin: url}; ignoring (Amulet-only)"
      );
      return {};
    })(),
    tokenInstruments: (() => {
      const raw = process.env.CANTON_X402_TOKEN_INSTRUMENTS;
      if (!raw || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const out: Record<string, { id: string; symbol?: string }> = {};
          for (const [admin, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") {
              const id = (v as { id: string }).id.trim();
              const symbolRaw = (v as { symbol?: unknown }).symbol;
              if (!id) continue;
              out[admin] = {
                id,
                ...(typeof symbolRaw === "string" && symbolRaw.trim()
                  ? { symbol: symbolRaw.trim() }
                  : {}),
              };
            }
          }
          return out;
        }
      } catch {
        /* fall through — an unparseable value just means no id/symbol enrichment */
      }
      console.warn(
        "CANTON_X402_TOKEN_INSTRUMENTS is set but not a valid JSON object of {admin:{id,symbol}}; ignoring"
      );
      return {};
    })(),
    registryTrustedParties: (() => {
      const raw = process.env.CANTON_X402_REGISTRY_TRUSTED_PARTIES;
      if (!raw || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const out: Record<string, string[]> = {};
          for (const [admin, parties] of Object.entries(
            parsed as Record<string, unknown>
          )) {
            if (Array.isArray(parties)) {
              const ps = parties.filter(
                (p): p is string => typeof p === "string" && p.trim().length > 0
              );
              if (ps.length > 0) out[admin] = ps;
            }
          }
          return out;
        }
      } catch {
        /* fall through to empty — a malformed trust set must not silently widen
           the foreign-party backstop */
      }
      console.warn(
        "CANTON_X402_REGISTRY_TRUSTED_PARTIES is set but not a valid JSON object of {admin: string[]}; ignoring"
      );
      return {};
    })(),
    tfEnabled,
    advertiseTf,
    tfDefaultExecuteBeforeSeconds: (() => {
      const raw = Number(process.env.CANTON_X402_TF_DEFAULT_EXECUTE_BEFORE_S);
      return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 120;
    })(),
    tfMaxExecuteBeforeSeconds: (() => {
      const raw = Number(process.env.CANTON_X402_TF_MAX_EXECUTE_BEFORE_S);
      if (raw > 3600) {
        throw new Error(`CANTON_X402_TF_MAX_EXECUTE_BEFORE_S must be at most 3600 (got "${raw}")`);
      }
      return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 600;
    })(),
    settleRateMaxPerPayer: numericEnv(
      process.env.CANTON_X402_SETTLE_RATE_MAX_PER_PAYER,
      10
    ),
    // Through `numericEnv`, not a hand-rolled copy. The copy read `Number("")`
    // as 0, and 0 is the DISABLE value for this cap — so blanking the line in
    // .env (how an operator comments a knob out, and how it appears in
    // .env.example) removed the cap instead of restoring the default. An
    // explicit `0` still disables, which is the documented switch.
    settleRateMaxPerIp: numericEnv(
      process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP,
      100
    ),
    settleRateMaxGlobal: numericEnv(
      process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL,
      120
    ),
    settleRateWindowMs: numericEnv(
      process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS,
      60000
    ),
    settleBreakerThreshold: numericEnv(
      process.env.CANTON_X402_SETTLE_BREAKER_THRESHOLD,
      3
    ),
    settleBreakerCooldownMs: numericEnv(
      process.env.CANTON_X402_SETTLE_BREAKER_COOLDOWN_MS,
      60000
    ),
    settleBreakerWindowMs: numericEnv(
      process.env.CANTON_X402_SETTLE_BREAKER_WINDOW_MS,
      60000
    ),
    // Clamp to [0,1]: a fraction outside that range is a misconfig; a value > 1
    // would make the rate arm un-trippable, < 0 would trip on the first failure.
    settleBreakerFailureRate: (() => {
      const raw = Number(process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE);
      const v = Number.isFinite(raw) ? raw : 0.5;
      return Math.min(1, Math.max(0, v));
    })(),
    settleBreakerMinSamples: (() => {
      const raw = Number(process.env.CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES);
      return Number.isFinite(raw) && raw >= 1 ? raw : 10;
    })(),
    completionWaitMs: boundedIntEnv(
      "CANTON_X402_COMPLETION_WAIT_MS",
      process.env.CANTON_X402_COMPLETION_WAIT_MS,
      40000,
      31000,
      45000
    ),
    settleDeadlineMs: boundedIntEnv(
      "CANTON_X402_SETTLE_DEADLINE_MS",
      process.env.CANTON_X402_SETTLE_DEADLINE_MS,
      55000,
      31000,
      60000
    ),
    topologyReaderUrl: (() => {
      const list = (process.env.CANTON_X402_TOPOLOGY_READER_URL ?? "")
        .split(",")
        .map((u) => u.trim())
        .filter((u) => u.length > 0);
      return list.length > 0 ? list : undefined;
    })(),
    topologyReaderToken: process.env.CANTON_X402_TOPOLOGY_READER_TOKEN,
    topologyReaderStaleMaxMs: (() => {
      const raw = process.env.CANTON_X402_TOPOLOGY_READER_STALE_HOURS;
      if (raw === undefined || raw.trim() === "") return 168 * 3_600_000;
      const hours = Number(raw);
      if (!Number.isInteger(hours) || hours < 0) {
        throw new Error(
          `CANTON_X402_TOPOLOGY_READER_STALE_HOURS must be a whole number of hours, 0 to turn it off (got "${raw}")`
        );
      }
      return hours * 3_600_000;
    })(),
    inlineMerchantPolicy: (() => {
      const raw = process.env.CANTON_X402_INLINE_MERCHANT_POLICY;
      if (raw === undefined || raw.trim() === "") return "open" as const;
      const v = raw.trim();
      // THROW on a value we do not recognise rather than falling back.
      //
      // This gate is the only thing standing between an unauthenticated
      // /settle and a stranger making us burn our own Global Synchronizer
      // traffic. Every other spelling of "be safe on bad input" would be
      // wrong here: falling back to the MOST permissive setting means a typo
      // silently disables the protection while the operator reads their own
      // .env and believes it is on. A boot that refuses is loud and cheap; a
      // gate that is quietly off is neither.
      if (v !== "open" && v !== "provider" && v !== "allowlist" && v !== "provider-or-allowlist") {
        throw new Error(
          `CANTON_X402_INLINE_MERCHANT_POLICY must be one of open|provider|allowlist|provider-or-allowlist, got ${JSON.stringify(v)}`
        );
      }
      return v;
    })(),
    walletSubmitRateMaxPerKey: numericEnv(
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX,
      60
    ),
    walletOnboardRateMaxGlobal: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_RATE_MAX_GLOBAL,
      60
    ),
    walletOnboardDailyMax: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX,
      200
    ),
    walletOnboardDailyMaxAnonymous: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX_ANONYMOUS,
      Math.floor(numericEnv(process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX, 200) * 0.75)
    ),
    walletOnboardDailyMaxPerIp: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX_PER_IP,
      20
    ),
    walletOnboardBlockGithubActions:
      process.env.CANTON_X402_WALLET_ONBOARD_BLOCK_GITHUB_ACTIONS === "true",
    walletOnboardPause: parseOnboardPause(
      process.env.CANTON_X402_WALLET_ONBOARD_PAUSED_FROM,
      process.env.CANTON_X402_WALLET_ONBOARD_PAUSED_UNTIL
    ),
    walletOnboardDailyMaxTrusted: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX_TRUSTED,
      Math.floor(numericEnv(process.env.CANTON_X402_WALLET_ONBOARD_DAILY_MAX, 200) * 0.75)
    ),
    walletTrustedKeys,
    walletOnboardRateMaxPerIp: numericEnv(
      process.env.CANTON_X402_WALLET_ONBOARD_RATE_MAX_PER_IP,
      10
    ),
    walletReadRateMaxPerIp: numericEnv(process.env.CANTON_X402_WALLET_READ_RATE_MAX_PER_IP, 600),
    walletScanReadRateMaxPerIp: numericEnv(
      process.env.CANTON_X402_WALLET_SCAN_READ_RATE_MAX_PER_IP,
      120
    ),
    scanBudgetPerMin: numericEnv(process.env.CANTON_X402_SCAN_BUDGET_PER_MIN, 300),
    scanCooldownMs: numericEnv(process.env.CANTON_X402_SCAN_COOLDOWN_MS, 2_000),
    abuseStrikesToBan: numericEnv(
      process.env.CANTON_X402_ABUSE_STRIKES_TO_BAN,
      5
    ),
    abuseStrikeWindowMs: numericEnv(
      process.env.CANTON_X402_ABUSE_STRIKE_WINDOW_MS,
      600_000
    ),
    abuseBaseBanMs: numericEnv(
      process.env.CANTON_X402_ABUSE_BASE_BAN_MS,
      3_600_000
    ),
    abuseBanMultiplier: numericEnv(
      process.env.CANTON_X402_ABUSE_BAN_MULTIPLIER,
      2
    ),
    abuseMaxBanMs: numericEnv(
      process.env.CANTON_X402_ABUSE_MAX_BAN_MS,
      86_400_000
    ),
    abuseStrikeSpacingMs: numericEnv(
      process.env.CANTON_X402_ABUSE_STRIKE_SPACING_MS,
      60_000
    ),
    walletSubmitRateMaxPerIp: numericEnv(
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_IP,
      240
    ),
    walletSubmitRateMaxGlobal: numericEnv(
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL,
      20
    ),
    walletSubmitRateMaxAnonymous: optionalPositiveIntEnv(
      "CANTON_X402_WALLET_SUBMIT_RATE_MAX_ANONYMOUS",
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_ANONYMOUS
    ),
    walletSubmitRateMaxPerTrustedKey: optionalPositiveIntEnv(
      "CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY",
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY
    ),
    walletPayPrepareRateMaxPerKey: numericEnv(process.env.CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX, 60),
    walletPayPrepareRateMaxPerIp: numericEnv(process.env.CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX_PER_IP, 120),
    walletPrepareWasteMax: numericEnv(
      process.env.CANTON_X402_WALLET_PREPARE_WASTE_MAX,
      10
    ),
    walletPrepareWasteWindowMs: numericEnv(
      process.env.CANTON_X402_WALLET_PREPARE_WASTE_WINDOW_MS,
      300_000
    ),
    // HOW THE UNKNOWN-OUTCOME GUARD ROLLS OUT, and why it is not simply "on".
    //
    // The guard changes a MERCHANT-VISIBLE response class: a retry of a
    // submission we dispatched and never resolved gets 503 instead of a settle
    // verdict. Measured against the running build, that class does not exist
    // there at all — so switching it on in a deploy would change what every
    // integrator sees, in one step, on the strength of unit tests alone.
    //
    // Nobody knows how often the unknown outcome actually happens in
    // production. `observe` is how we find out: the mark is written, the
    // metric and the log line fire, and the response stays byte-for-byte what
    // it is today. It does NOT resolve — resolving is a ledger read, and
    // observe is supposed to cost nothing observable. The counter alone
    // answers the question the flip depends on: how often, on real traffic.
    // Then that number decides, and deciding is one environment variable, no
    // rebuild.
    //
    //   off      (default with legacy answers) nothing is written, nothing is
    //            read. Identical to the build before the guard.
    //   observe  mark + metric, response unchanged, no resolve.
    //   enforce  (default with spec answers) an unresolved mark answers 503:
    //            settle_outcome_unknown, or under spec settlement_pending.
    //
    // A staged-rollout knob: off → observe → enforce. Parsed above, with the
    // answers it has to agree with.
    settleAnswers,
    settleDispatchMarkMode,
    inlineMerchantAllowlist: (
      process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST ?? ""
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    acceptedFeePayers: [
      ...new Set(
        (process.env.CANTON_X402_ACCEPTED_FEE_PAYERS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s && s !== process.env.CANTON_FACILITATOR_PARTY)
      ),
    ],
    // 120 (was 60): /verify is also keyed on the MERCHANT IP, so a merchant
    // fronting many agents shares one /verify bucket. Raised to match the
    // settle per-IP cap so /verify does not become the new bottleneck once the
    // settle IP cap is lifted. Each settle is preceded by one verify. It now
    // counts valid outcomes only, so the same number admits at least as much
    // honest traffic as before.
    verifyRateMaxPerIp: numericEnv(
      process.env.CANTON_X402_VERIFY_RATE_MAX_PER_IP,
      120
    ),
    verifyRateWindowMs: numericEnv(
      process.env.CANTON_X402_VERIFY_RATE_WINDOW_MS ??
        process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS,
      60000
    ),
    verifyWasteMaxPerIp: numericEnv(process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_IP, 120),
    verifyWasteMaxPerPayer: numericEnv(process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_PAYER, 20),
    verifyRateMaxPerPayer: numericEnv(process.env.CANTON_X402_VERIFY_RATE_MAX_PER_PAYER, 90),
    verifyRateMaxPerPayment: numericEnv(process.env.CANTON_X402_VERIFY_RATE_MAX_PER_PAYMENT, 10),
    jwtIssuer,
    jwtSecret: process.env.JWT_SECRET,
    oidcTokenEndpoint: process.env.OIDC_TOKEN_ENDPOINT,
    oidcClientId: process.env.OIDC_CLIENT_ID,
    oidcClientSecret: process.env.OIDC_CLIENT_SECRET,
    oidcScope: process.env.OIDC_SCOPE,
    ledgerApiAudience: process.env.LEDGER_API_AUDIENCE,
    onboardCoHostParticipantUid: coHostUid,
    covalidation,
    onboardTopologyProtocolVersion: (() => {
      const raw = (process.env.CANTON_X402_ONBOARD_TOPOLOGY_PV ?? "").trim();
      if (raw === "") return 36;
      if (raw.toLowerCase() === "auto") return undefined;
      const pv = Number(raw);
      if (!Number.isInteger(pv) || pv < 1) {
        throw new Error(`CANTON_X402_ONBOARD_TOPOLOGY_PV must be a protocol version such as 36, or auto (got "${raw}")`);
      }
      return pv;
    })(),
    grantPartyRights: process.env.CANTON_GRANT_PARTY_RIGHTS !== "false",
    secondaryParticipant: secondaryUrl
      ? {
          url: secondaryUrl,
          userId: process.env.CANTON_SECONDARY_USER_ID!,
          grantPartyRights: process.env.CANTON_SECONDARY_GRANT_PARTY_RIGHTS !== "false",
          oidcTokenEndpoint: process.env.CANTON_SECONDARY_OIDC_TOKEN_ENDPOINT,
          oidcClientId: process.env.CANTON_SECONDARY_OIDC_CLIENT_ID,
          oidcClientSecret: process.env.CANTON_SECONDARY_OIDC_CLIENT_SECRET,
          oidcScope: process.env.CANTON_SECONDARY_OIDC_SCOPE,
          ledgerApiAudience: process.env.CANTON_SECONDARY_LEDGER_API_AUDIENCE,
        }
      : undefined,
    dbUrl: process.env.DATABASE_URL,
    logLevel: (process.env.LOG_LEVEL ?? "info") as FacilitatorConfig["logLevel"],
    enableCloseRoute: process.env.CANTON_X402_ENABLE_CLOSE_ROUTE === "true",
    enablePreapprovalProvider:
      process.env.CANTON_X402_ENABLE_PREAPPROVAL_PROVIDER === "true",
    enableAgentWallet:
      process.env.CANTON_X402_ENABLE_AGENT_WALLET === "true",
    agentWalletApiKey: process.env.CANTON_X402_AGENT_WALLET_KEY,
    walletSubmitChoiceAllowlist: (() => {
      const raw = process.env.CANTON_X402_WALLET_SUBMIT_CHOICES;
      if (raw === undefined || raw.trim() === "") {
        // What agent-wallet's prepareSignExecute builds outside Tradecraft: a
        // transfer, the accept of an incoming offer (claim), and the withdraw
        // of the wallet's own offer the receiver never took (reclaim). Each is
        // verified wallet-side before signing. Anything else has never been
        // part of the documented path.
        return ["TransferFactory_Transfer", "TransferInstruction_Accept", "TransferInstruction_Withdraw"] as const;
      }
      return Object.freeze(
        raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
      );
    })(),
    walletSubmitCreateTemplates: (() => {
      const raw = process.env.CANTON_X402_WALLET_SUBMIT_CREATE_TEMPLATES;
      if (raw === undefined || raw.trim() === "") return Object.freeze([] as string[]);
      return Object.freeze(raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0));
    })(),
    walletReadProofMode: parseReadProofMode(process.env.CANTON_X402_WALLET_READ_PROOF),
    walletReadProofLookupsPerMin: positiveIntEnv("CANTON_X402_WALLET_READ_PROOF_LOOKUPS_PER_MIN", process.env.CANTON_X402_WALLET_READ_PROOF_LOOKUPS_PER_MIN, 120),
    walletReadProofLookupsPerSourcePerMin: positiveIntEnv("CANTON_X402_WALLET_READ_PROOF_LOOKUPS_PER_SOURCE_PER_MIN", process.env.CANTON_X402_WALLET_READ_PROOF_LOOKUPS_PER_SOURCE_PER_MIN, 10),
    walletReadProofBreakerMs: positiveIntEnv("CANTON_X402_WALLET_READ_PROOF_BREAKER_MS", process.env.CANTON_X402_WALLET_READ_PROOF_BREAKER_MS, 10_000),
    walletReadProofBreakerParties: positiveIntEnv("CANTON_X402_WALLET_READ_PROOF_BREAKER_PARTIES", process.env.CANTON_X402_WALLET_READ_PROOF_BREAKER_PARTIES, 3),
    walletReadIds: (() => {
      const raw = process.env.CANTON_X402_WALLET_READ_IDS;
      if (raw === undefined || raw.trim() === "") return Object.freeze([] as string[]);
      return Object.freeze(raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0));
    })(),
    faucetEnabled,
    faucetAmountCc,
    // Same reason as settleRateMaxPerIp above: empty must mean UNSET, because
    // here 0 means uncapped and this one gates a faucet that sends real CC.
    faucetMaxPerIp: numericEnv(process.env.CANTON_X402_FAUCET_MAX_PER_IP, 5),
    faucetDailyBudgetCc,
    faucetLifetimeCapCc,
    faucetWindowMs: (() => {
      const raw = Number(process.env.CANTON_X402_FAUCET_WINDOW_MS);
      return Number.isFinite(raw) && raw > 0 ? raw : 86_400_000;
    })(),
    faucetInternalSecret:
      process.env.CANTON_X402_FAUCET_INTERNAL_SECRET?.trim() || undefined,
    faucetMaxGlobalPerMin: (() => {
      const raw = Number(process.env.CANTON_X402_FAUCET_MAX_GLOBAL_PER_MIN);
      return Number.isFinite(raw) && raw >= 0 ? raw : 0;
    })(),
    faucetBurstWindowMs: (() => {
      const raw = Number(process.env.CANTON_X402_FAUCET_BURST_WINDOW_MS);
      return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
    })(),
    faucetIpExempt: (process.env.CANTON_X402_FAUCET_IP_EXEMPT ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    faucetOnOnboard: process.env.CANTON_X402_FAUCET_ON_ONBOARD === "true",
    faucetOnboardMaxPerIp: numericEnv(process.env.CANTON_X402_FAUCET_ONBOARD_MAX_PER_IP, 3),
    faucetRustSender: process.env.CANTON_X402_FAUCET_RUST_SENDER === "true",
    operatorToken: process.env.CANTON_X402_OPERATOR_TOKEN,
    attributionScanUrls: (process.env.CANTON_ATTRIBUTION_SCAN_URLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    attributionScanAuth: process.env.CANTON_ATTRIBUTION_SCAN_AUTH === "true",
    attributionRequired: process.env.CANTON_ATTRIBUTION_REQUIRED === "true",
    excludedParticipants: (process.env.CANTON_EXCLUDED_PARTICIPANTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    excludedParties: (process.env.CANTON_EXCLUDED_PARTIES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    markerEnabled: process.env.CANTON_X402_MARKER_ENABLED === "true",
    markerFtpParty: process.env.CANTON_X402_MARKER_FTP_PARTY,
    markerUserId: process.env.CANTON_X402_MARKER_USER_ID,
    markerBeneficiary: markerBeneficiary || undefined,
    markerWeightMultiplier: (() => {
      const raw = Number(process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER);
      return Number.isFinite(raw) && raw > 0 ? raw : 1.15;
    })(),
    markerMaxWeightPerRound: (() => {
      const raw = Number(process.env.CANTON_X402_MARKER_MAX_WEIGHT_PER_ROUND);
      return Number.isFinite(raw) && raw > 0 ? raw : 1000;
    })(),
    markerFreeBytesPerRound: (() => {
      // 0 is meaningful here (claim nothing extra) and is also the default, so
      // the guard is >= 0, not > 0 — a `0` must survive, not fall back.
      const raw = Number(process.env.CANTON_X402_MARKER_FREE_BYTES_PER_ROUND);
      return Number.isFinite(raw) && raw >= 0 ? raw : 0;
    })(),
    attributionRetryIntervalMs: (() => {
      const raw = Number(process.env.CANTON_X402_ATTRIBUTION_RETRY_MS);
      const v = Number.isFinite(raw) && raw > 0 ? raw : 60_000;
      return Math.max(15_000, v);
    })(),
    discoveryResources: parseDiscoveryResources(
      process.env.CANTON_X402_DISCOVERY_RESOURCES
    ),
  };
}
