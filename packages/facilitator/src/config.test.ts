import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { loadConfig, parseOnboardPause, parseTrustProxy } from "./config.js";

/**
 * Config defaults matter for first-run UX — if a fresh dev sets
 * the minimum required env vars and starts the server, it should
 * speak the LocalNet protocol (unsafe-hmac, well-known port). These
 * tests pin those defaults so we don't accidentally regress to
 * "OIDC by default" (which silently uses the secret string as the
 * token and fails at first ledger call).
 */

const REQUIRED = [
  "CANTON_NETWORK",
  "CANTON_PARTICIPANT_URL",
  "CANTON_FACILITATOR_PARTY",
  "CANTON_SYNCHRONIZER_ID",
  "CANTON_SCAN_URL",
] as const;

const OPTIONAL = [
  "CANTON_X402_INLINE_MERCHANT_ALLOWLIST",
  "CANTON_X402_INLINE_MERCHANT_POLICY",
  "PORT",
  "JWT_ISSUER",
  "JWT_SECRET",
  "OIDC_TOKEN_ENDPOINT",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_SCOPE",
  "LEDGER_API_AUDIENCE",
  "CANTON_SCAN_FLAVOR",
  "LOG_LEVEL",
  "DATABASE_URL",
  "CANTON_X402_TRUST_PROXY",
  "CANTON_X402_MARKER_WEIGHT_MULTIPLIER",
  "CANTON_X402_SETTLE_RATE_MAX_PER_IP",
  "CANTON_X402_VERIFY_RATE_MAX_PER_IP",
  "CANTON_SCAN_FALLBACK_URLS",
  "CANTON_X402_FAUCET_ENABLED",
  "CANTON_X402_FAUCET_AMOUNT_CC",
  "CANTON_X402_FAUCET_MAX_PER_IP",
  "CANTON_X402_FAUCET_DAILY_BUDGET_CC",
  "CANTON_X402_FAUCET_LIFETIME_CAP_CC",
  "CANTON_X402_FAUCET_WINDOW_MS",
  "CANTON_X402_FAUCET_ON_ONBOARD",
  "CANTON_X402_MARKER_ENABLED",
  "CANTON_X402_MARKER_BENEFICIARY",
  "CANTON_FACILITATOR_MEMBER_ID",
  "CANTON_X402_TRAFFIC_WARN_REMAINING_MB",
  "CANTON_X402_ACCEPTED_FEE_PAYERS",
  "CANTON_SECONDARY_PARTICIPANT_URL",
  "CANTON_SECONDARY_USER_ID",
  "CANTON_SECONDARY_OIDC_TOKEN_ENDPOINT",
  "CANTON_SECONDARY_OIDC_CLIENT_ID",
  "CANTON_SECONDARY_OIDC_CLIENT_SECRET",
  "CANTON_SECONDARY_LEDGER_API_AUDIENCE",
  "CANTON_X402_ONBOARD_CO_HOST_UID",
  "CANTON_X402_COVALIDATORS",
  "CANTON_X402_COVALIDATION_THRESHOLD",
  "CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS",
  "CANTON_X402_COVALIDATION_OIDC_TOKEN_ENDPOINT",
  "CANTON_X402_COVALIDATION_OIDC_CLIENT_ID",
  "CANTON_X402_COVALIDATION_OIDC_CLIENT_SECRET",
  "CANTON_X402_COVALIDATION_OIDC_AUDIENCE",
  "CANTON_X402_ONBOARD_TOPOLOGY_PV",
  "CANTON_GRANT_PARTY_RIGHTS",
  "CANTON_SECONDARY_GRANT_PARTY_RIGHTS",
  "CANTON_X402_SETTLE_ANSWERS",
  "CANTON_X402_SETTLE_DISPATCH_MARK",
  "CANTON_X402_COMPLETION_WAIT_MS",
  "CANTON_X402_SETTLE_DEADLINE_MS",
  "CANTON_X402_TF_MAX_EXECUTE_BEFORE_S",
  "CANTON_X402_WALLET_SUBMIT_RATE_MAX_ANONYMOUS",
  "CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY",
] as const;

describe("loadConfig", () => {
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = {};
    for (const key of [...REQUIRED, ...OPTIONAL]) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function minimal(): void {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
    process.env.DATABASE_URL = "postgres://x:x@localhost/x";
  }

  it("reads the anonymous submit share and the per-key minute strictly: a typo stops the start, not a wider cap", () => {
    minimal();
    expect(loadConfig()).toMatchObject({ walletSubmitRateMaxAnonymous: undefined, walletSubmitRateMaxPerTrustedKey: undefined });
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_ANONYMOUS = "15";
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY = " ";
    expect(loadConfig()).toMatchObject({ walletSubmitRateMaxAnonymous: 15, walletSubmitRateMaxPerTrustedKey: undefined });
    for (const bad of ["0", "-1", "1.5", "15x"]) {
      process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY = bad;
      expect(() => loadConfig(), bad).toThrow(/CANTON_X402_WALLET_SUBMIT_RATE_MAX_PER_TRUSTED_KEY must be a positive integer/);
    }
  });

  it("refuses to start markers without an explicit member id (guessing it silently skipped every round)", () => {
    minimal();
    process.env.CANTON_X402_MARKER_ENABLED = "true";
    expect(() => loadConfig()).toThrow(/CANTON_FACILITATOR_MEMBER_ID/);
    process.env.CANTON_FACILITATOR_MEMBER_ID = "PAR::ftp-validator-2::1220da86";
    expect(loadConfig().facilitatorMemberId).toBe("PAR::ftp-validator-2::1220da86");
  });

  it("the traffic warning floor is CANTON_X402_TRAFFIC_WARN_REMAINING_MB in bytes, default 0.5 MB", () => {
    minimal();
    expect(loadConfig().trafficWarnRemainingBytes).toBe(500_000);
    process.env.CANTON_X402_TRAFFIC_WARN_REMAINING_MB = "12.5";
    expect(loadConfig().trafficWarnRemainingBytes).toBe(12_500_000);
    for (const fallback of ["", " ", "-1", "abc"]) {
      process.env.CANTON_X402_TRAFFIC_WARN_REMAINING_MB = fallback;
      expect(loadConfig().trafficWarnRemainingBytes, fallback).toBe(500_000);
    }
  });

  it("the completion wait and the settle deadline have defaults, and a value out of range stops the start", () => {
    minimal();
    expect(loadConfig()).toMatchObject({ completionWaitMs: 40000, settleDeadlineMs: 55000 });
    process.env.CANTON_X402_COMPLETION_WAIT_MS = "31000";
    process.env.CANTON_X402_SETTLE_DEADLINE_MS = "60000";
    expect(loadConfig()).toMatchObject({ completionWaitMs: 31000, settleDeadlineMs: 60000 });
    process.env.CANTON_X402_COMPLETION_WAIT_MS = " ";
    expect(loadConfig().completionWaitMs).toBe(40000);
    for (const bad of ["30999", "45001", "40000.5", "abc", "-1"]) {
      process.env.CANTON_X402_COMPLETION_WAIT_MS = bad;
      expect(() => loadConfig(), bad).toThrow(/CANTON_X402_COMPLETION_WAIT_MS must be an integer from 31000 to 45000/);
    }
    process.env.CANTON_X402_COMPLETION_WAIT_MS = "";
    for (const bad of ["30000", "60001", "x"]) {
      process.env.CANTON_X402_SETTLE_DEADLINE_MS = bad;
      expect(() => loadConfig(), bad).toThrow(/CANTON_X402_SETTLE_DEADLINE_MS must be an integer from 31000 to 60000/);
    }
  });

  it("the executeBefore ceiling stays within the 24 h a tombstone is kept", () => {
    minimal();
    expect(loadConfig().tfMaxExecuteBeforeSeconds).toBe(600);
    process.env.CANTON_X402_TF_MAX_EXECUTE_BEFORE_S = "3600";
    expect(loadConfig().tfMaxExecuteBeforeSeconds).toBe(3600);
    process.env.CANTON_X402_TF_MAX_EXECUTE_BEFORE_S = "3601";
    expect(() => loadConfig()).toThrow(/CANTON_X402_TF_MAX_EXECUTE_BEFORE_S must be at most 3600/);
    process.env.CANTON_X402_TF_MAX_EXECUTE_BEFORE_S = "abc";
    expect(loadConfig().tfMaxExecuteBeforeSeconds).toBe(600);
  });

  it("settle answers: spec by default with the mark enforced; legacy keeps the mark off", () => {
    minimal();
    expect(loadConfig()).toMatchObject({ settleAnswers: "spec", settleDispatchMarkMode: "enforce" });
    process.env.CANTON_X402_SETTLE_ANSWERS = "legacy";
    expect(loadConfig()).toMatchObject({ settleAnswers: "legacy", settleDispatchMarkMode: "off" });
    process.env.CANTON_X402_SETTLE_DISPATCH_MARK = "observe";
    expect(loadConfig()).toMatchObject({ settleAnswers: "legacy", settleDispatchMarkMode: "observe" });
  });

  it("spec with the mark off or observe refuses to start: its pending answer needs the mark", () => {
    minimal();
    process.env.CANTON_X402_SETTLE_ANSWERS = "spec";
    for (const mark of ["off", "observe"]) {
      process.env.CANTON_X402_SETTLE_DISPATCH_MARK = mark;
      expect(() => loadConfig(), mark).toThrow(/CANTON_X402_SETTLE_ANSWERS=spec needs CANTON_X402_SETTLE_DISPATCH_MARK=enforce/);
    }
    process.env.CANTON_X402_SETTLE_DISPATCH_MARK = "enforce";
    expect(loadConfig().settleDispatchMarkMode).toBe("enforce");
  });

  it("without markers the member id stays optional", () => {
    minimal();
    expect(loadConfig().facilitatorMemberId).toBeUndefined();
  });

  it("marker beneficiary: unset or blank means the marker party; a party id is kept; junk refuses to start", () => {
    const VALIDATOR = "FTP-validator-2::1220" + "da".repeat(32);
    minimal();
    expect(loadConfig().markerBeneficiary).toBeUndefined();
    process.env.CANTON_X402_MARKER_BENEFICIARY = "  ";
    expect(loadConfig().markerBeneficiary).toBeUndefined();
    process.env.CANTON_X402_MARKER_BENEFICIARY = ` ${VALIDATOR} `;
    expect(loadConfig().markerBeneficiary).toBe(VALIDATOR);
    // The ledger would refuse every round's marker; fail at boot instead.
    for (const bad of ["FTP-validator-2", "FTP-validator-2::1220da", `PAR::${VALIDATOR}`]) {
      process.env.CANTON_X402_MARKER_BENEFICIARY = bad;
      expect(() => loadConfig()).toThrow(/CANTON_X402_MARKER_BENEFICIARY/);
    }
  });

  it("no secondary participant by default: one participant, as before", () => {
    minimal();
    expect(loadConfig().secondaryParticipant).toBeUndefined();
  });

  it("a secondary participant needs its own ledger user, and its own OIDC client under oidc", () => {
    minimal();
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node1:7575";
    expect(() => loadConfig()).toThrow(/CANTON_SECONDARY_USER_ID/);
    process.env.CANTON_SECONDARY_USER_ID = "node1-user";
    expect(loadConfig().secondaryParticipant).toMatchObject({ url: "http://node1:7575", userId: "node1-user" });
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_TOKEN_ENDPOINT = "https://idp/token";
    process.env.OIDC_CLIENT_ID = "c";
    process.env.OIDC_CLIENT_SECRET = "s";
    process.env.LEDGER_API_AUDIENCE = "aud";
    expect(() => loadConfig()).toThrow(/CANTON_SECONDARY_OIDC_TOKEN_ENDPOINT/);
    process.env.CANTON_SECONDARY_OIDC_TOKEN_ENDPOINT = "https://idp1/token";
    process.env.CANTON_SECONDARY_OIDC_CLIENT_ID = "c1";
    process.env.CANTON_SECONDARY_OIDC_CLIENT_SECRET = "s1";
    process.env.CANTON_SECONDARY_LEDGER_API_AUDIENCE = "aud1";
    expect(loadConfig().secondaryParticipant).toMatchObject({ oidcClientId: "c1", ledgerApiAudience: "aud1" });
  });

  const NODE2_UID = "FTP-validator-2::1220" + "da".repeat(32);

  it("co-hosting new wallets needs the secondary participant it allocates on", () => {
    minimal();
    process.env.CANTON_X402_ONBOARD_CO_HOST_UID = NODE2_UID;
    expect(() => loadConfig()).toThrow(/CANTON_SECONDARY_PARTICIPANT_URL/);
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node2:7575";
    process.env.CANTON_SECONDARY_USER_ID = "node2-user";
    expect(loadConfig().onboardCoHostParticipantUid).toBe(NODE2_UID);
  });

  it("warns at start when the two-host co-host form is set on MainNet (agent-wallet 2.12 refuses it there)", () => {
    minimal();
    process.env.CANTON_NETWORK = "canton:mainnet";
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node2:7575";
    process.env.CANTON_SECONDARY_USER_ID = "node2-user";
    process.env.CANTON_X402_ONBOARD_CO_HOST_UID = NODE2_UID;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      loadConfig();
      expect(warn.mock.calls.some((c) => /CANTON_X402_ONBOARD_CO_HOST_UID.*refuses on MainNet/.test(String(c[0])))).toBe(true);
      warn.mockClear();
      process.env.CANTON_NETWORK = "canton:devnet";
      loadConfig();
      expect(warn.mock.calls.some((c) => /refuses on MainNet/.test(String(c[0])))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses a co-host uid every onboarding would fail on: PAR:: prefix, or the primary's own", () => {
    minimal();
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node2:7575";
    process.env.CANTON_SECONDARY_USER_ID = "node2-user";
    process.env.CANTON_X402_ONBOARD_CO_HOST_UID = `PAR::${NODE2_UID}`;
    expect(() => loadConfig()).toThrow(/no PAR:: prefix/);
    process.env.CANTON_X402_ONBOARD_CO_HOST_UID = NODE2_UID;
    process.env.CANTON_FACILITATOR_MEMBER_ID = `PAR::${NODE2_UID}`;
    expect(() => loadConfig()).toThrow(/must be the secondary/);
  });

  describe("co-validated onboarding", () => {
    // The three uids agent wallets pin: ours (node 2) and the two co-hosts.
    const OWN = "FTP-validator-2::1220da867ceb28e1531ebfbea9ca9b25f75be06755999f48f0ec4b96f4174e3cd133";
    const NJ = "nodejumper-main-1::122013e01068556122b6878a6ca33508f36127fbb59ca0b8d1706f7d5ddab6f1ca04";
    const QA = "qasara-validator-1::1220632cdae7977b01e0024d6310a32003bb67a6215cbdfffc6bbc8791be2382f0e0";
    const hosts = (over: Array<Record<string, unknown>> = []) => [
      { uid: NJ, url: "https://cohost-a.example.com", idp: "ftp", ...over[0] },
      { uid: QA, url: "https://cohost-b.example.com/", idp: "ftp", ...over[1] },
    ];
    const set = (list: unknown) => {
      process.env.CANTON_X402_COVALIDATORS = JSON.stringify(list);
    };
    const oidc = () => {
      process.env.CANTON_X402_COVALIDATION_OIDC_TOKEN_ENDPOINT = "https://idp/token";
      process.env.CANTON_X402_COVALIDATION_OIDC_CLIENT_ID = "c";
      process.env.CANTON_X402_COVALIDATION_OIDC_CLIENT_SECRET = "s";
      process.env.CANTON_X402_COVALIDATION_OIDC_AUDIENCE = "aud";
    };
    /** A valid prod setup; tests then break one thing. */
    const prod = () => {
      minimal();
      process.env.CANTON_NETWORK = "canton:mainnet";
      process.env.CANTON_FACILITATOR_MEMBER_ID = `PAR::${OWN}`;
      set(hosts());
      oidc();
    };

    it("off without CANTON_X402_COVALIDATORS, and its companions are then ignored", () => {
      minimal();
      expect(loadConfig().covalidation).toBeUndefined();
      process.env.CANTON_X402_COVALIDATION_THRESHOLD = "7";
      process.env.CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS = "abc";
      process.env.CANTON_X402_COVALIDATION_OIDC_CLIENT_ID = "half";
      expect(loadConfig().covalidation).toBeUndefined();
    });

    it("reads two co-hosts, threshold 2, the default 60 s activation timeout and its own OIDC client", () => {
      prod();
      process.env.CANTON_X402_COVALIDATION_THRESHOLD = "2";
      const c = loadConfig().covalidation!;
      expect(c.hosts).toEqual([
        { uid: NJ, url: "https://cohost-a.example.com", idp: "ftp" },
        { uid: QA, url: "https://cohost-b.example.com", idp: "ftp" },
      ]);
      expect(c).toMatchObject({ threshold: 2, activationTimeoutMs: 60_000, ownUid: OWN });
      expect(c.oidc).toEqual({ tokenEndpoint: "https://idp/token", clientId: "c", clientSecret: "s", audience: "aud" });
      process.env.CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS = "30000";
      expect(loadConfig().covalidation!.activationTimeoutMs).toBe(30_000);
    });

    it("refuses to start without its own OIDC client, whole: the node-2 token is never sent to other operators", () => {
      prod();
      for (const k of ["TOKEN_ENDPOINT", "CLIENT_ID", "CLIENT_SECRET", "AUDIENCE"]) {
        const saved = process.env[`CANTON_X402_COVALIDATION_OIDC_${k}`];
        delete process.env[`CANTON_X402_COVALIDATION_OIDC_${k}`];
        expect(() => loadConfig(), k).toThrow(/own OIDC client/);
        process.env[`CANTON_X402_COVALIDATION_OIDC_${k}`] = saved;
      }
      process.env.CANTON_X402_COVALIDATION_ALLOW_PRIMARY_TOKEN = "true"; // the old escape hatch is gone
      for (const k of ["TOKEN_ENDPOINT", "CLIENT_ID", "CLIENT_SECRET", "AUDIENCE"]) {
        delete process.env[`CANTON_X402_COVALIDATION_OIDC_${k}`];
      }
      expect(() => loadConfig()).toThrow(/own OIDC client/);
      delete process.env.CANTON_X402_COVALIDATION_ALLOW_PRIMARY_TOKEN;
    });

    it.each([
      ["not JSON", "nope", /JSON list/],
      ["one co-host", JSON.stringify(hosts().slice(0, 1)), /exactly 2/],
      ["three co-hosts", JSON.stringify([...hosts(), hosts()[0]]), /exactly 2/],
      ["a bad uid", JSON.stringify(hosts([{ uid: "PAR::" + NJ }])), /uid must be/],
      ["a short fingerprint", JSON.stringify(hosts([{ uid: "x::1220abcd" }])), /uid must be/],
      ["a duplicate", JSON.stringify(hosts([{}, { uid: NJ }])), /listed twice/],
      ["an http URL", JSON.stringify(hosts([{ url: "http://co-host.example" }])), /https/],
      ["no URL", JSON.stringify(hosts([{ url: undefined }])), /https/],
      ["no idp", JSON.stringify(hosts([{ idp: "" }])), /idp/],
    ])("refuses %s", (_name, raw, re) => {
      prod();
      process.env.CANTON_X402_COVALIDATORS = raw;
      expect(() => loadConfig()).toThrow(re);
    });

    it("refuses a co-host that is not in the set agent wallets pin", () => {
      prod();
      set(hosts([{}, { uid: "other-validator::1220" + "77".repeat(32) }]));
      expect(() => loadConfig()).toThrow(/exactly\s+the set agent wallets pin/);
    });

    it("refuses when our own uid is not the pinned one, or is missing", () => {
      prod();
      process.env.CANTON_FACILITATOR_MEMBER_ID = "PAR::FTP-validator-1::1220" + "11".repeat(32);
      expect(() => loadConfig()).toThrow(/exactly\s+the set agent wallets pin/);
      delete process.env.CANTON_FACILITATOR_MEMBER_ID;
      expect(() => loadConfig()).toThrow(/CANTON_FACILITATOR_MEMBER_ID/);
    });

    it("is a MainNet form: refused on devnet and testnet", () => {
      for (const net of ["canton:devnet", "canton:testnet"]) {
        prod();
        process.env.CANTON_NETWORK = net;
        expect(() => loadConfig(), net).toThrow(/MainNet/);
      }
    });

    it("refuses any threshold but 2", () => {
      prod();
      for (const t of ["1", "3", "two"]) {
        process.env.CANTON_X402_COVALIDATION_THRESHOLD = t;
        expect(() => loadConfig(), t).toThrow(/THRESHOLD must be 2/);
      }
    });

    it("refuses a bad activation timeout, or one that would outlast the wallet's 120 s", () => {
      prod();
      for (const t of ["0", "-5", "1.5", "soon", "60001", "90000"]) {
        process.env.CANTON_X402_COVALIDATION_ACTIVATION_TIMEOUT_MS = t;
        expect(() => loadConfig(), t).toThrow(/ACTIVATION_TIMEOUT_MS/);
      }
    });

    it("refuses a co-host that is the participant this facilitator runs on", () => {
      prod();
      process.env.CANTON_FACILITATOR_MEMBER_ID = `PAR::${QA}`;
      expect(() => loadConfig()).toThrow(/CANTON_FACILITATOR_MEMBER_ID/);
    });

    it("is incompatible with the one-co-host form", () => {
      prod();
      process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node2:7575";
      process.env.CANTON_SECONDARY_USER_ID = "node2-user";
      process.env.CANTON_X402_ONBOARD_CO_HOST_UID = "FTP-validator-2::1220" + "da".repeat(32);
      expect(() => loadConfig()).toThrow(/set only one/);
    });
  });

  it("new wallets' topology is pinned to PV 36 unless told otherwise", () => {
    minimal();
    expect(loadConfig().onboardTopologyProtocolVersion).toBe(36);
    process.env.CANTON_X402_ONBOARD_TOPOLOGY_PV = "37";
    expect(loadConfig().onboardTopologyProtocolVersion).toBe(37);
    process.env.CANTON_X402_ONBOARD_TOPOLOGY_PV = "auto";
    expect(loadConfig().onboardTopologyProtocolVersion).toBeUndefined();
    for (const bad of ["0", "-1", "36.5", "v36"]) {
      process.env.CANTON_X402_ONBOARD_TOPOLOGY_PV = bad;
      expect(() => loadConfig(), bad).toThrow(/CANTON_X402_ONBOARD_TOPOLOGY_PV/);
    }
  });

  it("per-party rights grants are on by default and can be turned off per participant", () => {
    minimal();
    expect(loadConfig().grantPartyRights).toBe(true);
    process.env.CANTON_GRANT_PARTY_RIGHTS = "false";
    expect(loadConfig().grantPartyRights).toBe(false);
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://node2:7575";
    process.env.CANTON_SECONDARY_USER_ID = "node2-user";
    expect(loadConfig().secondaryParticipant?.grantPartyRights).toBe(true);
    process.env.CANTON_SECONDARY_GRANT_PARTY_RIGHTS = "false";
    expect(loadConfig().secondaryParticipant?.grantPartyRights).toBe(false);
  });

  it("the secondary must be another participant: a settle records which one by URL", () => {
    minimal();
    process.env.CANTON_SECONDARY_PARTICIPANT_URL = "http://LOCALHOST:3975/";
    process.env.CANTON_SECONDARY_USER_ID = "u";
    expect(() => loadConfig()).toThrow(/different participant/);
  });

  it("accepted fee payers: trimmed, de-duplicated, never the facilitator party itself", () => {
    minimal();
    expect(loadConfig().acceptedFeePayers).toEqual([]);
    process.env.CANTON_X402_ACCEPTED_FEE_PAYERS = " old::1220a, other::1220b,,old::1220a, ftp_facilitator::1220 ";
    expect(loadConfig().acceptedFeePayers).toEqual(["old::1220a", "other::1220b"]);
  });

  it("returns sensible defaults with minimum required env", () => {
    minimal();
    const c = loadConfig();
    expect(c.port).toBe(4022);
    expect(c.jwtIssuer).toBe("unsafe-hmac"); // LocalNet default
    expect(c.logLevel).toBe("info");
    expect(c.network).toBe("canton:devnet");
  });

  /** Set the four OIDC env vars to non-empty values so loadConfig
   *  passes the JWT_ISSUER=oidc validation. */
  function oidcEnv(): void {
    process.env.OIDC_TOKEN_ENDPOINT = "https://idp.example/oauth/token";
    process.env.OIDC_CLIENT_ID = "client-id";
    process.env.OIDC_CLIENT_SECRET = "client-secret";
    process.env.LEDGER_API_AUDIENCE = "https://canton.network.global";
  }

  it("honors JWT_ISSUER=oidc when explicitly set with all OIDC vars present", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    expect(loadConfig().jwtIssuer).toBe("oidc");
  });

  for (const missing of [
    "OIDC_TOKEN_ENDPOINT",
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET",
    "LEDGER_API_AUDIENCE",
  ]) {
    it(`hard-fails fast when JWT_ISSUER=oidc but ${missing} is missing`, () => {
      minimal();
      oidcEnv();
      process.env.JWT_ISSUER = "oidc";
      delete process.env[missing];
      expect(() => loadConfig()).toThrow(new RegExp(missing));
    });
  }

  it("defaults CANTON_SCAN_FLAVOR to 'validator' under unsafe-hmac", () => {
    minimal();
    expect(loadConfig().scanFlavor).toBe("validator");
  });

  it("defaults CANTON_SCAN_FLAVOR to 'sv' under oidc (public SV Scan, no auth)", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    expect(loadConfig().scanFlavor).toBe("sv");
  });

  it("honors an explicit CANTON_SCAN_FLAVOR override", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.CANTON_SCAN_FLAVOR = "validator";
    expect(loadConfig().scanFlavor).toBe("validator");
  });

  it("rejects an invalid CANTON_SCAN_FLAVOR", () => {
    minimal();
    process.env.CANTON_SCAN_FLAVOR = "garbage";
    expect(() => loadConfig()).toThrow(/CANTON_SCAN_FLAVOR/);
  });

  it("rejects an invalid CANTON_NETWORK", () => {
    minimal();
    process.env.CANTON_NETWORK = "ethereum:mainnet";
    expect(() => loadConfig()).toThrow(/CANTON_NETWORK must be/);
  });

  it("accepts canton:testnet", () => {
    minimal();
    process.env.CANTON_NETWORK = "canton:testnet";
    expect(loadConfig().network).toBe("canton:testnet");
  });

  it("LOG_LEVEL defaults to 'info' when not set", () => {
    minimal();
    expect(loadConfig().logLevel).toBe("info");
  });

  it("PORT defaults to 4022 when not set", () => {
    minimal();
    expect(loadConfig().port).toBe(4022);
  });

  it("trustProxy defaults to loopback-only (safe; NOT true) when unset", () => {
    // Adversarial-review HIGH fix: the default must NOT be `true` (whole-chain
    // trust, which makes req.ip client-forgeable). Loopback-only matches the
    // documented Caddy/Nginx-on-127.0.0.1 deploys.
    minimal();
    delete process.env.CANTON_X402_TRUST_PROXY;
    expect(loadConfig().trustProxy).toEqual(["loopback"]);
  });

  it("CANTON_X402_TRUST_PROXY=true is honoured (explicit opt-in to the unsafe mode)", () => {
    minimal();
    process.env.CANTON_X402_TRUST_PROXY = "true";
    expect(loadConfig().trustProxy).toBe(true);
  });

  it("CANTON_X402_TRUST_PROXY accepts a CIDR list for a non-loopback proxy", () => {
    minimal();
    process.env.CANTON_X402_TRUST_PROXY = "10.0.0.0/8, 192.168.1.1";
    expect(loadConfig().trustProxy).toEqual(["10.0.0.0/8", "192.168.1.1"]);
  });

  it("markerWeightMultiplier defaults to 1.15 when unset", () => {
    minimal();
    delete process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER;
    expect(loadConfig().markerWeightMultiplier).toBe(1.15);
  });

  it("CANTON_X402_MARKER_WEIGHT_MULTIPLIER overrides the uplift", () => {
    minimal();
    process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER = "1.5";
    expect(loadConfig().markerWeightMultiplier).toBe(1.5);
  });

  it("markerWeightMultiplier honors a fractional value below 1.0 (discount)", () => {
    minimal();
    process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER = "0.5";
    expect(loadConfig().markerWeightMultiplier).toBe(0.5);
  });

  it("markerWeightMultiplier falls back to 1.15 on a non-numeric / non-positive value", () => {
    minimal();
    process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER = "not-a-number";
    expect(loadConfig().markerWeightMultiplier).toBe(1.15);
    process.env.CANTON_X402_MARKER_WEIGHT_MULTIPLIER = "0";
    expect(loadConfig().markerWeightMultiplier).toBe(1.15);
  });

  it("markerMaxWeightPerRound defaults to 1000; honors a valid override", () => {
    minimal();
    delete process.env.CANTON_X402_MARKER_MAX_WEIGHT_PER_ROUND;
    expect(loadConfig().markerMaxWeightPerRound).toBe(1000);
    process.env.CANTON_X402_MARKER_MAX_WEIGHT_PER_ROUND = "2500";
    expect(loadConfig().markerMaxWeightPerRound).toBe(2500);
    process.env.CANTON_X402_MARKER_MAX_WEIGHT_PER_ROUND = "nope";
    expect(loadConfig().markerMaxWeightPerRound).toBe(1000);
  });

  it("verifyRateMaxPerIp defaults to 120; window inherits the settle window default", () => {
    minimal();
    delete process.env.CANTON_X402_VERIFY_RATE_MAX_PER_IP;
    delete process.env.CANTON_X402_VERIFY_RATE_WINDOW_MS;
    delete process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS;
    const c = loadConfig();
    // Raised 60 -> 120: /verify is keyed on the merchant IP too, so it must not
    // become the bottleneck once the settle per-IP cap is lifted.
    expect(c.verifyRateMaxPerIp).toBe(120);
    expect(c.verifyRateWindowMs).toBe(60000); // ultimate default
  });

  it("settleRateMaxPerIp defaults to 100 (above per-payer, below global) and overrides via env", () => {
    minimal();
    delete process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP;
    expect(loadConfig().settleRateMaxPerIp).toBe(100);
    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "500";
    expect(loadConfig().settleRateMaxPerIp).toBe(500);
    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "0"; // 0 = disable IP cap
    expect(loadConfig().settleRateMaxPerIp).toBe(0);
    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "garbage";
    expect(loadConfig().settleRateMaxPerIp).toBe(100); // invalid -> default
  });

  it("settle breaker window/rate/min-samples default and override (rate clamped to 0..1, min-samples floored at 1)", () => {
    minimal();
    delete process.env.CANTON_X402_SETTLE_BREAKER_WINDOW_MS;
    delete process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE;
    delete process.env.CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES;
    let c = loadConfig();
    expect(c.settleBreakerWindowMs).toBe(60000);
    expect(c.settleBreakerFailureRate).toBe(0.5);
    expect(c.settleBreakerMinSamples).toBe(10);
    // Valid overrides.
    process.env.CANTON_X402_SETTLE_BREAKER_WINDOW_MS = "30000";
    process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE = "0.8";
    process.env.CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES = "20";
    c = loadConfig();
    expect(c.settleBreakerWindowMs).toBe(30000);
    expect(c.settleBreakerFailureRate).toBe(0.8);
    expect(c.settleBreakerMinSamples).toBe(20);
    // Failure-rate clamped into [0,1]; a >1 value would make the rate arm
    // un-trippable and <0 would trip on the first failure.
    process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE = "5";
    expect(loadConfig().settleBreakerFailureRate).toBe(1);
    process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE = "-2";
    expect(loadConfig().settleBreakerFailureRate).toBe(0);
    process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE = "garbage";
    expect(loadConfig().settleBreakerFailureRate).toBe(0.5); // invalid -> default
    // min-samples floored at 1 (0/negative/garbage -> default 10).
    process.env.CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES = "0";
    expect(loadConfig().settleBreakerMinSamples).toBe(10);
    delete process.env.CANTON_X402_SETTLE_BREAKER_WINDOW_MS;
    delete process.env.CANTON_X402_SETTLE_BREAKER_FAILURE_RATE;
    delete process.env.CANTON_X402_SETTLE_BREAKER_MIN_SAMPLES;
  });

  it("scanFallbackUrls parses a comma list (trim, strip trailing slash, drop empties); empty by default", () => {
    minimal();
    delete process.env.CANTON_SCAN_FALLBACK_URLS;
    expect(loadConfig().scanFallbackUrls).toEqual([]);
    process.env.CANTON_SCAN_FALLBACK_URLS =
      " https://a.test/ , https://b.test ,, ";
    expect(loadConfig().scanFallbackUrls).toEqual([
      "https://a.test",
      "https://b.test",
    ]);
  });

  it("CANTON_X402_VERIFY_RATE_MAX_PER_IP overrides the per-IP cap", () => {
    minimal();
    process.env.CANTON_X402_VERIFY_RATE_MAX_PER_IP = "5";
    expect(loadConfig().verifyRateMaxPerIp).toBe(5);
    delete process.env.CANTON_X402_VERIFY_RATE_MAX_PER_IP;
  });

  it("verifyRateWindowMs falls back to the settle window when its own var is unset", () => {
    minimal();
    delete process.env.CANTON_X402_VERIFY_RATE_WINDOW_MS;
    process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS = "12345";
    expect(loadConfig().verifyRateWindowMs).toBe(12345);
    delete process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS;
  });

  it("CANTON_X402_VERIFY_RATE_WINDOW_MS takes precedence over the settle window", () => {
    minimal();
    process.env.CANTON_X402_VERIFY_RATE_WINDOW_MS = "777";
    process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS = "12345";
    expect(loadConfig().verifyRateWindowMs).toBe(777);
    delete process.env.CANTON_X402_VERIFY_RATE_WINDOW_MS;
    delete process.env.CANTON_X402_SETTLE_RATE_WINDOW_MS;
  });

  it("loads a valid mainnet config correctly", () => {
    minimal();
    oidcEnv();
    process.env.CANTON_NETWORK = "canton:mainnet";
    process.env.CANTON_PARTICIPANT_URL = "https://participant.canton.network";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::mainnet1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::mainnet1220";
    process.env.CANTON_SCAN_URL = "https://scan.sv-1.canton.network";
    process.env.JWT_ISSUER = "oidc";
    const c = loadConfig();
    expect(c.network).toBe("canton:mainnet");
    expect(c.jwtIssuer).toBe("oidc");
    expect(c.participantUrl).toBe("https://participant.canton.network");
    expect(c.facilitatorParty).toBe("ftp_facilitator::mainnet1220");
    expect(c.synchronizerId).toBe("global-domain::mainnet1220");
    expect(c.scanUrl).toBe("https://scan.sv-1.canton.network");
    expect(c.scanFlavor).toBe("sv"); // oidc defaults to sv
  });

  for (const key of REQUIRED) {
    it(`throws when ${key} is missing`, () => {
      minimal();
      delete process.env[key];
      expect(() => loadConfig()).toThrow(new RegExp(`missing required env: ${key}`));
    });
  }

  it("honors custom PORT=9999", () => {
    minimal();
    process.env.PORT = "9999";
    expect(loadConfig().port).toBe(9999);
  });

  it("honors custom LOG_LEVEL=debug", () => {
    minimal();
    process.env.LOG_LEVEL = "debug";
    expect(loadConfig().logLevel).toBe("debug");
  });

  it("JWT_SECRET env var is passed through to jwtSecret field", () => {
    minimal();
    process.env.JWT_SECRET = "my-super-secret-key";
    expect(loadConfig().jwtSecret).toBe("my-super-secret-key");
  });

  it("OIDC_SCOPE is passed through to oidcScope field", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_SCOPE = "openid profile";
    expect(loadConfig().oidcScope).toBe("openid profile");
  });

  it("all OIDC fields are mapped correctly when JWT_ISSUER=oidc", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_SCOPE = "openid offline_access";
    const c = loadConfig();
    expect(c.jwtIssuer).toBe("oidc");
    expect(c.oidcTokenEndpoint).toBe("https://idp.example/oauth/token");
    expect(c.oidcClientId).toBe("client-id");
    expect(c.oidcClientSecret).toBe("client-secret");
    expect(c.oidcScope).toBe("openid offline_access");
    expect(c.ledgerApiAudience).toBe("https://canton.network.global");
  });

  it("CANTON_PARTICIPANT_URL is stored verbatim in participantUrl", () => {
    minimal();
    process.env.CANTON_PARTICIPANT_URL = "https://participant.example.com:7575";
    expect(loadConfig().participantUrl).toBe("https://participant.example.com:7575");
  });

  it("CANTON_FACILITATOR_PARTY is stored verbatim in facilitatorParty", () => {
    minimal();
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::122012345abc";
    expect(loadConfig().facilitatorParty).toBe("ftp_facilitator::122012345abc");
  });

  it("CANTON_SYNCHRONIZER_ID is stored verbatim in synchronizerId", () => {
    minimal();
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::122099xyz";
    expect(loadConfig().synchronizerId).toBe("global-domain::122099xyz");
  });

  it("PORT=0 (zero) is loaded as port:0", () => {
    minimal();
    process.env.PORT = "0";
    expect(loadConfig().port).toBe(0);
  });

  it("LOG_LEVEL=warn is honored", () => {
    minimal();
    process.env.LOG_LEVEL = "warn";
    expect(loadConfig().logLevel).toBe("warn");
  });

  it("LOG_LEVEL=error is honored", () => {
    minimal();
    process.env.LOG_LEVEL = "error";
    expect(loadConfig().logLevel).toBe("error");
  });

  it("JWT_SECRET=undefined (not set) → jwtSecret is undefined in config", () => {
    minimal();
    // JWT_SECRET is already deleted in beforeEach via OPTIONAL list
    const c = loadConfig();
    expect(c.jwtSecret).toBeUndefined();
  });

  it("OIDC_TOKEN_ENDPOINT with trailing slash is preserved verbatim", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_TOKEN_ENDPOINT = "https://idp.example/oauth/token/";
    expect(loadConfig().oidcTokenEndpoint).toBe("https://idp.example/oauth/token/");
  });

  it("CANTON_SCAN_FLAVOR=validator explicitly set → scanFlavor=validator even under oidc", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.CANTON_SCAN_FLAVOR = "validator";
    expect(loadConfig().scanFlavor).toBe("validator");
  });

  it("CANTON_SCAN_FLAVOR=sv explicitly set → scanFlavor=sv even under unsafe-hmac", () => {
    minimal();
    process.env.CANTON_SCAN_FLAVOR = "sv";
    expect(loadConfig().scanFlavor).toBe("sv");
  });

  it("CANTON_PARTICIPANT_URL with path component is stored verbatim (no stripping)", () => {
    minimal();
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975/some/path";
    expect(loadConfig().participantUrl).toBe("http://localhost:3975/some/path");
  });

  it("PORT=65535 → port:65535 (max valid port)", () => {
    minimal();
    process.env.PORT = "65535";
    expect(loadConfig().port).toBe(65535);
  });

  it("OIDC_CLIENT_ID is stored verbatim in oidcClientId", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_CLIENT_ID = "my-exact-client-id-with-dashes_and.dots";
    expect(loadConfig().oidcClientId).toBe("my-exact-client-id-with-dashes_and.dots");
  });

  it("OIDC_CLIENT_SECRET is stored verbatim in oidcClientSecret", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.OIDC_CLIENT_SECRET = "s3cr3t!@#$%^&*()-_=+verbatim";
    expect(loadConfig().oidcClientSecret).toBe("s3cr3t!@#$%^&*()-_=+verbatim");
  });

  it("network=canton:mainnet with all required vars → loads cleanly", () => {
    minimal();
    oidcEnv();
    process.env.CANTON_NETWORK = "canton:mainnet";
    process.env.JWT_ISSUER = "oidc";
    const c = loadConfig();
    expect(c.network).toBe("canton:mainnet");
    expect(c.jwtIssuer).toBe("oidc");
    expect(c.scanFlavor).toBe("sv"); // oidc defaults to sv
  });

  it("CANTON_SCAN_URL stored verbatim in scanUrl", () => {
    minimal();
    process.env.CANTON_SCAN_URL = "https://scan.example.canton.network:9001/path";
    expect(loadConfig().scanUrl).toBe("https://scan.example.canton.network:9001/path");
  });

  it("PORT=1 → port:1 (minimum meaningful port)", () => {
    minimal();
    process.env.PORT = "1";
    expect(loadConfig().port).toBe(1);
  });

  it("CANTON_SCAN_FLAVOR=sv + JWT_ISSUER=unsafe-hmac → scanFlavor='sv'", () => {
    minimal();
    process.env.CANTON_SCAN_FLAVOR = "sv";
    // Even under unsafe-hmac the explicit override must be honored
    const c = loadConfig();
    expect(c.scanFlavor).toBe("sv");
    expect(c.jwtIssuer).toBe("unsafe-hmac");
  });

  it("all required env vars plus all optional env vars → loads without error", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.PORT = "8080";
    process.env.LOG_LEVEL = "debug";
    process.env.OIDC_SCOPE = "openid";
    process.env.CANTON_SCAN_FLAVOR = "sv";
    // Should not throw
    expect(() => loadConfig()).not.toThrow();
    const c = loadConfig();
    expect(c.port).toBe(8080);
    expect(c.logLevel).toBe("debug");
    expect(c.oidcScope).toBe("openid");
    expect(c.scanFlavor).toBe("sv");
  });

  it("oidcClientId and oidcClientSecret are both undefined when JWT_ISSUER=unsafe-hmac", () => {
    minimal();
    // OIDC env vars are cleaned in beforeEach — only minimal() is set
    const c = loadConfig();
    expect(c.jwtIssuer).toBe("unsafe-hmac");
    expect(c.oidcClientId).toBeUndefined();
    expect(c.oidcClientSecret).toBeUndefined();
  });

  it("LEDGER_API_AUDIENCE stored verbatim in ledgerApiAudience", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    process.env.LEDGER_API_AUDIENCE = "https://my-exact-audience.canton.network";
    expect(loadConfig().ledgerApiAudience).toBe("https://my-exact-audience.canton.network");
  });

  it("jwt_secret is undefined when JWT_ISSUER=oidc and JWT_SECRET not set", () => {
    minimal();
    oidcEnv();
    process.env.JWT_ISSUER = "oidc";
    // JWT_SECRET is already deleted in beforeEach (in OPTIONAL list)
    const c = loadConfig();
    expect(c.jwtIssuer).toBe("oidc");
    expect(c.jwtSecret).toBeUndefined();
  });

  it("faucet is OFF by default with safe default caps", () => {
    minimal();
    const c = loadConfig();
    expect(c.faucetEnabled).toBe(false);
    expect(c.faucetAmountCc).toBe("0.02");
    expect(c.faucetMaxPerIp).toBe(5);
    expect(c.faucetDailyBudgetCc).toBe("1");
    expect(c.faucetLifetimeCapCc).toBe("25");
    expect(c.faucetWindowMs).toBe(86_400_000);
  });

  it("faucetLifetimeCapCc honours the env override and 0 (disabled)", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_LIFETIME_CAP_CC = "50";
    expect(loadConfig().faucetLifetimeCapCc).toBe("50");
    process.env.CANTON_X402_FAUCET_LIFETIME_CAP_CC = "0"; // 0 = disabled
    expect(loadConfig().faucetLifetimeCapCc).toBe("0");
  });

  it("rejects an enabled faucet whose lifetime cap is below one payout (but > 0)", () => {
    // A positive lifetime cap that cannot cover even one payout would 503 every
    // claim — same footgun guard as the daily budget. 0 (disabled) is exempt.
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0.5";
    process.env.CANTON_X402_FAUCET_LIFETIME_CAP_CC = "0.1";
    expect(() => loadConfig()).toThrow(/CANTON_X402_FAUCET_LIFETIME_CAP_CC/);
  });

  it("allows an enabled faucet with lifetime cap 0 (disabled) regardless of amount", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0.5";
    process.env.CANTON_X402_FAUCET_LIFETIME_CAP_CC = "0";
    expect(() => loadConfig()).not.toThrow();
  });

  it("hard-fails when the faucet is enabled without DATABASE_URL (no in-memory money faucet)", () => {
    // The faucet dispenses REAL CC; on the non-durable in-memory store a restart
    // re-opens every party (per-party-once + lifetime cap both reset), so a
    // production faucet MUST have a durable DB. Fail fast at startup.
    minimal();
    delete process.env.DATABASE_URL;
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    expect(() => loadConfig()).toThrow(/DATABASE_URL/);
  });

  it("an enabled faucet WITH DATABASE_URL loads cleanly (durable store)", () => {
    minimal(); // minimal() sets DATABASE_URL
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    expect(() => loadConfig()).not.toThrow();
  });

  it("does NOT require DATABASE_URL when the faucet is OFF", () => {
    minimal();
    delete process.env.DATABASE_URL;
    expect(() => loadConfig()).not.toThrow();
  });

  it("faucet enabled with the defaults loads cleanly", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    expect(() => loadConfig()).not.toThrow();
    expect(loadConfig().faucetEnabled).toBe(true);
  });

  it("faucet env overrides are honoured (incl. 0 to disable the per-IP cap)", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0.05";
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "0";
    process.env.CANTON_X402_FAUCET_DAILY_BUDGET_CC = "2";
    process.env.CANTON_X402_FAUCET_WINDOW_MS = "3600000";
    const c = loadConfig();
    expect(c.faucetAmountCc).toBe("0.05");
    expect(c.faucetMaxPerIp).toBe(0);
    expect(c.faucetDailyBudgetCc).toBe("2");
    expect(c.faucetWindowMs).toBe(3_600_000);
  });

  it("faucetMaxPerIp falls back to 5 on a non-numeric / negative value", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "garbage";
    expect(loadConfig().faucetMaxPerIp).toBe(5);
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "-1";
    expect(loadConfig().faucetMaxPerIp).toBe(5);
  });

  it("rejects an enabled faucet with a non-positive amount", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0";
    expect(() => loadConfig()).toThrow(/CANTON_X402_FAUCET_AMOUNT_CC/);
  });

  it("rejects an enabled faucet whose daily budget is below one payout", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0.5";
    process.env.CANTON_X402_FAUCET_DAILY_BUDGET_CC = "0.1";
    expect(() => loadConfig()).toThrow(/CANTON_X402_FAUCET_DAILY_BUDGET_CC/);
  });

  it("does NOT validate faucet amount/budget when the faucet is OFF", () => {
    minimal();
    // Footgun values are tolerated while disabled (nothing reads them).
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "0";
    process.env.CANTON_X402_FAUCET_DAILY_BUDGET_CC = "0";
    expect(() => loadConfig()).not.toThrow();
  });

  it("the Rust grant sender is off unless asked for", () => {
    minimal();
    expect(loadConfig().faucetRustSender).toBe(false);
    process.env.CANTON_X402_FAUCET_RUST_SENDER = "true";
    expect(loadConfig().faucetRustSender).toBe(true);
    delete process.env.CANTON_X402_FAUCET_RUST_SENDER;
  });

  it("the starter grant is off by default and rides on the faucet", () => {
    minimal();
    expect(loadConfig().faucetOnOnboard).toBe(false);
    process.env.CANTON_X402_FAUCET_ENABLED = "true";
    process.env.CANTON_X402_FAUCET_ON_ONBOARD = "true";
    process.env.CANTON_X402_FAUCET_AMOUNT_CC = "1";
    process.env.CANTON_X402_FAUCET_DAILY_BUDGET_CC = "200";
    expect(loadConfig().faucetOnOnboard).toBe(true);
  });

  it("refuses a starter grant with the faucet off (it would silently pay nothing)", () => {
    minimal();
    process.env.CANTON_X402_FAUCET_ON_ONBOARD = "true";
    expect(() => loadConfig()).toThrow(/CANTON_X402_FAUCET_ENABLED/);
  });

  it("trusted relay keys: none by default, a trimmed comma list, a short key refuses to start", () => {
    minimal();
    expect(loadConfig().walletTrustedKeys).toEqual([]);
    const a = "a".repeat(32);
    const b = "b".repeat(48);
    process.env.CANTON_X402_WALLET_TRUSTED_KEYS = ` ${a} ,, ${b} ,`;
    try {
      expect(loadConfig().walletTrustedKeys).toEqual([a, b]);
      // The error names the key's place in the list, never the key.
      process.env.CANTON_X402_WALLET_TRUSTED_KEYS = `${a},${"c".repeat(31)}`;
      expect(() => loadConfig()).toThrow(
        /^CANTON_X402_WALLET_TRUSTED_KEYS: key 2 is shorter than 32 characters$/
      );
    } finally {
      delete process.env.CANTON_X402_WALLET_TRUSTED_KEYS;
    }
  });

  it("one IP's onboarding and starter-grant share defaults well below the shared budgets", () => {
    minimal();
    const c = loadConfig();
    expect(c.walletOnboardRateMaxPerIp).toBe(10);
    expect(c.walletOnboardRateMaxPerIp).toBeLessThan(c.walletOnboardRateMaxGlobal);
    expect(c.faucetOnboardMaxPerIp).toBe(3);
    process.env.CANTON_X402_WALLET_ONBOARD_RATE_MAX_PER_IP = "4";
    process.env.CANTON_X402_FAUCET_ONBOARD_MAX_PER_IP = "0";
    try {
      expect(loadConfig().walletOnboardRateMaxPerIp).toBe(4);
      expect(loadConfig().faucetOnboardMaxPerIp).toBe(0);
    } finally {
      delete process.env.CANTON_X402_WALLET_ONBOARD_RATE_MAX_PER_IP;
      delete process.env.CANTON_X402_FAUCET_ONBOARD_MAX_PER_IP;
    }
  });

  it("relay read caps are on by default, per IP only, the Scan tier stricter", () => {
    minimal();
    const c = loadConfig();
    expect(c.walletReadRateMaxPerIp).toBe(600);
    expect(c.walletScanReadRateMaxPerIp).toBe(120);
    process.env.CANTON_X402_WALLET_SCAN_READ_RATE_MAX_PER_IP = "0";
    try {
      expect(loadConfig().walletScanReadRateMaxPerIp).toBe(0);
    } finally {
      delete process.env.CANTON_X402_WALLET_SCAN_READ_RATE_MAX_PER_IP;
    }
  });
});


describe("inline merchant policy — the switch that gates whose traffic we burn", () => {
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {
      p: process.env.CANTON_X402_INLINE_MERCHANT_POLICY,
      a: process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST,
    };
    delete process.env.CANTON_X402_INLINE_MERCHANT_POLICY;
    delete process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST;
  });
  afterEach(() => {
    if (saved.p === undefined) delete process.env.CANTON_X402_INLINE_MERCHANT_POLICY;
    else process.env.CANTON_X402_INLINE_MERCHANT_POLICY = saved.p;
    if (saved.a === undefined) delete process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST;
    else process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST = saved.a;
  });

  function cfg(): ReturnType<typeof loadConfig> {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
    process.env.DATABASE_URL = "postgres://x:x@localhost/x";
    return loadConfig();
  }

  it("defaults to open, so an existing deploy changes nothing", () => {
    expect(cfg().inlineMerchantPolicy).toBe("open");
    expect(cfg().inlineMerchantAllowlist).toEqual([]);
  });

  it("accepts each real mode", () => {
    for (const v of ["provider", "allowlist", "provider-or-allowlist"]) {
      process.env.CANTON_X402_INLINE_MERCHANT_POLICY = v;
      expect(cfg().inlineMerchantPolicy).toBe(v);
    }
  });

  it("REFUSES TO BOOT on a typo, rather than silently running wide open", () => {
    // This test used to assert the opposite, reasoning that failing closed
    // would take the money path down over a typo. That framing had only two
    // options in it — silently permissive, or silently refusing everything —
    // and both are silent. There is a third: do not start.
    //
    // It matters which way this falls because the value is a SECURITY gate. A
    // misspelling that resolves to `open` disables the only control over whose
    // payments make us burn our own Global Synchronizer traffic, while the
    // operator reads their .env and believes the gate is on. A boot that
    // refuses is loud, immediate, happens at deploy time rather than under
    // load, and names the mistake.
    process.env.CANTON_X402_INLINE_MERCHANT_POLICY = "providr";
    expect(() => cfg()).toThrow(/CANTON_X402_INLINE_MERCHANT_POLICY must be one of/);
  });

  it("treats unset and empty as open, so existing deploys are untouched", () => {
    // The strictness above must not turn an ordinary `FOO=` in a compose file
    // into an outage.
    process.env.CANTON_X402_INLINE_MERCHANT_POLICY = "";
    expect(cfg().inlineMerchantPolicy).toBe("open");
    process.env.CANTON_X402_INLINE_MERCHANT_POLICY = "  ";
    expect(cfg().inlineMerchantPolicy).toBe("open");
  });

  it("parses the allowlist, trimming and dropping blanks", () => {
    process.env.CANTON_X402_INLINE_MERCHANT_POLICY = "allowlist";
    process.env.CANTON_X402_INLINE_MERCHANT_ALLOWLIST = " a::1 , ,b::2 ";
    expect(cfg().inlineMerchantAllowlist).toEqual(["a::1", "b::2"]);
  });
});
describe("parseTrustProxy (security: forgeable req.ip mitigation)", () => {
  it("unset / empty → loopback-only (the SAFE default, not whole-chain trust)", () => {
    expect(parseTrustProxy(undefined)).toEqual(["loopback"]);
    expect(parseTrustProxy("")).toEqual(["loopback"]);
    expect(parseTrustProxy("   ")).toEqual(["loopback"]);
  });

  it("'false' → false (no proxy trusted; req.ip = socket peer)", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("FALSE")).toBe(false);
  });

  it("'true' → true (explicit, documented-unsafe opt-in)", () => {
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("True")).toBe(true);
  });

  it("a bare integer is refused: Fastify 5.12 reads a hop count as trust-nobody", () => {
    for (const v of ["0", "1", "2"]) {
      expect(() => parseTrustProxy(v), v).toThrow(/hop count is no longer accepted/);
    }
  });

  it("a single CIDR/IP/keyword → one-element trust list", () => {
    expect(parseTrustProxy("10.0.0.0/8")).toEqual(["10.0.0.0/8"]);
    expect(parseTrustProxy("loopback")).toEqual(["loopback"]);
    expect(parseTrustProxy("127.0.0.1")).toEqual(["127.0.0.1"]);
  });

  it("a comma list → trimmed, empties dropped", () => {
    expect(parseTrustProxy("loopback, 10.1.2.3 , 192.168.0.0/16")).toEqual([
      "loopback",
      "10.1.2.3",
      "192.168.0.0/16",
    ]);
    expect(parseTrustProxy("10.0.0.1, ,10.0.0.2,")).toEqual([
      "10.0.0.1",
      "10.0.0.2",
    ]);
  });
});

describe("cost caps fall back on a typo instead of vanishing", () => {
  const KEYS = [
    ["CANTON_X402_SETTLE_RATE_MAX_GLOBAL", "settleRateMaxGlobal"],
    ["CANTON_X402_SETTLE_RATE_MAX_PER_PAYER", "settleRateMaxPerPayer"],
    ["CANTON_X402_VERIFY_RATE_MAX_PER_IP", "verifyRateMaxPerIp"],
    ["CANTON_X402_SETTLE_BREAKER_THRESHOLD", "settleBreakerThreshold"],
  ] as const;

  function base() {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
  }

  it("a misspelled value keeps the documented default, never NaN", () => {
    // NaN is the dangerous outcome, not zero: every `>= max` comparison against
    // NaN is false, so the cap does not become strict — it disappears, while
    // the operator's .env still reads like the limit is on.
    for (const [env, field] of KEYS) {
      const saved = process.env[env];
      base();
      const good = (loadConfig() as unknown as Record<string, number>)[field]!;
      process.env[env] = "12O"; // letter O
      const got = (loadConfig() as unknown as Record<string, number>)[field]!;
      expect(Number.isFinite(got), `${field} must stay finite`).toBe(true);
      expect(got).toBe(good);
      if (saved === undefined) delete process.env[env];
      else process.env[env] = saved;
    }
  });

  it("a SET-BUT-EMPTY value means unset, not zero", () => {
    // The dangerous shape, and the one this repo invites: `KEY=` with nothing
    // after it is the house style for a placeholder in the ops .env.example
    // files, and the compose files pass those keys through bare. `??` does not
    // substitute for "", `Number("")` is 0, and 0 is the DISABLED sentinel for
    // every consumer here — so the placeholder removed the cap while the
    // operator's own .env read like the limit was on.
    for (const [env, field] of KEYS) {
      const saved = process.env[env];
      base();
      const documented = (loadConfig() as unknown as Record<string, number>)[field]!;
      for (const empty of ["", "   ", "\t"]) {
        process.env[env] = empty;
        const got = (loadConfig() as unknown as Record<string, number>)[field]!;
        expect(got, `${field} with ${JSON.stringify(empty)}`).toBe(documented);
        expect(got, `${field} must not silently disable`).not.toBe(0);
      }
      if (saved === undefined) delete process.env[env];
      else process.env[env] = saved;
    }
  });

  it("a real value is still honoured", () => {
    const saved = process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL;
    base();
    process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL = "7";
    expect(loadConfig().settleRateMaxGlobal).toBe(7);
    // Zero means "disabled" in this codebase and must survive the guard.
    process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL = "0";
    expect(loadConfig().settleRateMaxGlobal).toBe(0);
    if (saved === undefined) delete process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL;
    else process.env.CANTON_X402_SETTLE_RATE_MAX_GLOBAL = saved;
  });
});

describe("wasted-prepare budget config", () => {
  let saved: Record<string, string | undefined> = {};
  const KEYS = [
    "CANTON_X402_WALLET_PREPARE_WASTE_MAX",
    "CANTON_X402_WALLET_PREPARE_WASTE_WINDOW_MS",
  ];
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function cfg(): ReturnType<typeof loadConfig> {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
    process.env.DATABASE_URL = "postgres://x:x@localhost/x";
    return loadConfig();
  }

  it("defaults to 10 wasted prepares per 5 minutes", () => {
    const c = cfg();
    expect(c.walletPrepareWasteMax).toBe(10);
    expect(c.walletPrepareWasteWindowMs).toBe(300_000);
  });

  it("is operator-tunable, and 0 disables it", () => {
    process.env.CANTON_X402_WALLET_PREPARE_WASTE_MAX = "3";
    process.env.CANTON_X402_WALLET_PREPARE_WASTE_WINDOW_MS = "60000";
    expect(cfg().walletPrepareWasteMax).toBe(3);
    expect(cfg().walletPrepareWasteWindowMs).toBe(60_000);
    process.env.CANTON_X402_WALLET_PREPARE_WASTE_MAX = "0";
    expect(cfg().walletPrepareWasteMax).toBe(0);
  });
});

/**
 * AN EMPTY ENV VALUE IS "UNSET", NOT "ZERO" — AND HERE ZERO MEANS UNCAPPED.
 *
 * `numericEnv` says so in its own comment ("EMPTY MEANS UNSET"), and it was
 * written after exactly this bug. Two readers in the same file never got
 * routed through it and kept their hand-rolled `Number(raw) >= 0` shape:
 * `Number("")` is 0, `0 >= 0` is true, so the reader returns 0 — and 0 is the
 * documented DISABLE value for both caps (`rate-limit.ts`: `if (max <= 0)
 * continue; // this key is not capped`).
 *
 * So blanking a line in .env — `CANTON_X402_SETTLE_RATE_MAX_PER_IP=`, which is
 * how an operator comments a knob out, and which appears verbatim in
 * .env.example — silently removes the cap instead of restoring the default.
 * Two readers of the same idea, disagreeing about the one input an operator is
 * most likely to produce.
 */
describe("blanking a capped env line restores the default, never uncaps", () => {
  const KEYS = [
    "CANTON_X402_SETTLE_RATE_MAX_PER_IP",
    "CANTON_X402_FAUCET_MAX_PER_IP",
  ] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function cfg(): ReturnType<typeof loadConfig> {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
    process.env.DATABASE_URL = "postgres://x:x@localhost/x";
    return loadConfig();
  }

  it("empty and whitespace fall back to the default cap, not to 0", () => {
    for (const blank of ["", "   "]) {
      process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = blank;
      process.env.CANTON_X402_FAUCET_MAX_PER_IP = blank;
      const c = cfg();
      expect(c.settleRateMaxPerIp).toBe(100);
      expect(c.faucetMaxPerIp).toBe(5);
    }
  });

  it("absent still gives the default", () => {
    const c = cfg();
    expect(c.settleRateMaxPerIp).toBe(100);
    expect(c.faucetMaxPerIp).toBe(5);
  });

  // ── discriminator: an EXPLICIT 0 must keep meaning "uncapped" ─────────────
  it("an explicit 0 still disables the cap — that is the documented switch", () => {
    // .env.example says "0 disables", and a relay operator fronting many agents
    // relies on it. A guard that refused 0 would break a supported deployment.
    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "0";
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "0";
    const c = cfg();
    expect(c.settleRateMaxPerIp).toBe(0);
    expect(c.faucetMaxPerIp).toBe(0);
  });

  it("a real value is still honoured, and a typo falls back rather than uncapping", () => {
    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "7";
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "3";
    let c = cfg();
    expect(c.settleRateMaxPerIp).toBe(7);
    expect(c.faucetMaxPerIp).toBe(3);

    process.env.CANTON_X402_SETTLE_RATE_MAX_PER_IP = "abc";
    process.env.CANTON_X402_FAUCET_MAX_PER_IP = "-1";
    c = cfg();
    expect(c.settleRateMaxPerIp).toBe(100);
    expect(c.faucetMaxPerIp).toBe(5);
  });
});

describe("relay and Scan budgets: defaults, blank lines, explicit 0", () => {
  const KEYS = [
    "CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL",
    "CANTON_X402_SCAN_BUDGET_PER_MIN",
    "CANTON_X402_SCAN_COOLDOWN_MS",
    "CANTON_X402_VERIFY_WASTE_MAX_PER_IP",
    "CANTON_X402_VERIFY_WASTE_MAX_PER_PAYER",
    "CANTON_X402_VERIFY_RATE_MAX_PER_PAYER",
    "CANTON_X402_VERIFY_RATE_MAX_PER_PAYMENT",
    "CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX",
    "CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX_PER_IP",
  ] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  function cfg(): ReturnType<typeof loadConfig> {
    process.env.CANTON_NETWORK = "canton:devnet";
    process.env.CANTON_PARTICIPANT_URL = "http://localhost:3975";
    process.env.CANTON_FACILITATOR_PARTY = "ftp_facilitator::1220";
    process.env.CANTON_SYNCHRONIZER_ID = "global-domain::1220";
    process.env.CANTON_SCAN_URL = "http://localhost:3903";
    return loadConfig();
  }

  it("the relay submission arm is on by default, far above production's single-digit rate", () => {
    // 20 a minute: production makes single-digit relay submissions in ten
    // hours, and callers without a key then get 15 of our traffic, not 45.
    expect(cfg().walletSubmitRateMaxGlobal).toBe(20);
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL = "";
    expect(cfg().walletSubmitRateMaxGlobal).toBe(20);
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL = "abc";
    expect(cfg().walletSubmitRateMaxGlobal).toBe(20);
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL = "25";
    expect(cfg().walletSubmitRateMaxGlobal).toBe(25);
    process.env.CANTON_X402_WALLET_SUBMIT_RATE_MAX_GLOBAL = "0";
    expect(cfg().walletSubmitRateMaxGlobal).toBe(0);
  });

  it("the shared Scan budget is on by default; 0 turns it off, a blank line does not", () => {
    let c = cfg();
    expect(c.scanBudgetPerMin).toBe(300);
    expect(c.scanCooldownMs).toBe(2000);
    process.env.CANTON_X402_SCAN_BUDGET_PER_MIN = " ";
    process.env.CANTON_X402_SCAN_COOLDOWN_MS = "";
    c = cfg();
    expect(c.scanBudgetPerMin).toBe(300);
    expect(c.scanCooldownMs).toBe(2000);
    process.env.CANTON_X402_SCAN_BUDGET_PER_MIN = "0";
    process.env.CANTON_X402_SCAN_COOLDOWN_MS = "500";
    c = cfg();
    expect(c.scanBudgetPerMin).toBe(0);
    expect(c.scanCooldownMs).toBe(500);
  });

  it("the /verify waste budgets are on by default, the per-caller one equal to the valid cap", () => {
    let c = cfg();
    expect(c.verifyWasteMaxPerIp).toBe(120);
    expect(c.verifyWasteMaxPerPayer).toBe(20);
    expect(c.verifyWasteMaxPerIp).toBe(c.verifyRateMaxPerIp);
    process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_IP = "";
    process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_PAYER = "x";
    c = cfg();
    expect(c.verifyWasteMaxPerIp).toBe(120);
    expect(c.verifyWasteMaxPerPayer).toBe(20);
    process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_IP = "0";
    process.env.CANTON_X402_VERIFY_WASTE_MAX_PER_PAYER = "5";
    c = cfg();
    expect(c.verifyWasteMaxPerIp).toBe(0);
    expect(c.verifyWasteMaxPerPayer).toBe(5);
  });

  it("/verify valid outcomes: 90 per payer (an agent paying once a second fits), 10 per payment", () => {
    let c = cfg();
    expect(c.verifyRateMaxPerPayer).toBe(90);
    expect(c.verifyRateMaxPerPayment).toBe(10);
    expect(c.verifyRateMaxPerPayer).toBeGreaterThan(60);
    expect(c.verifyRateMaxPerPayer).toBeLessThan(c.verifyRateMaxPerIp);
    process.env.CANTON_X402_VERIFY_RATE_MAX_PER_PAYER = "";
    process.env.CANTON_X402_VERIFY_RATE_MAX_PER_PAYMENT = "0";
    c = cfg();
    expect(c.verifyRateMaxPerPayer).toBe(90);
    expect(c.verifyRateMaxPerPayment).toBe(0);
  });

  it("pay/prepare admissions: 60 per party and IP, 120 per IP, by default", () => {
    let c = cfg();
    expect(c.walletPayPrepareRateMaxPerKey).toBe(60);
    expect(c.walletPayPrepareRateMaxPerIp).toBe(120);
    process.env.CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX = "0";
    process.env.CANTON_X402_WALLET_PAY_PREPARE_RATE_MAX_PER_IP = "";
    c = cfg();
    expect(c.walletPayPrepareRateMaxPerKey).toBe(0);
    expect(c.walletPayPrepareRateMaxPerIp).toBe(120);
  });
});

describe("onboarding pause window (CANTON_X402_WALLET_ONBOARD_PAUSED_FROM / _UNTIL)", () => {
  it("is off when neither is set, and reads both times with any zone", () => {
    expect(parseOnboardPause(undefined, undefined)).toBeUndefined();
    expect(parseOnboardPause("", "  ")).toBeUndefined();
    expect(parseOnboardPause("2026-12-11T14:00:00Z", "2026-12-12T15:00:00Z")).toEqual({
      fromMs: Date.parse("2026-12-11T14:00:00Z"),
      untilMs: Date.parse("2026-12-12T15:00:00Z"),
    });
    expect(parseOnboardPause("2026-12-11T09:00:00-05:00", "2026-12-12T10:00-05:00")).toEqual({
      fromMs: Date.parse("2026-12-11T14:00:00Z"),
      untilMs: Date.parse("2026-12-12T15:00:00Z"),
    });
  });

  it("refuses to start on half a window, a time without a zone, a malformed time or UNTIL not after FROM", () => {
    expect(() => parseOnboardPause("2026-12-11T14:00:00Z", undefined)).toThrow(/set together/);
    expect(() => parseOnboardPause(undefined, "2026-12-12T15:00:00Z")).toThrow(/set together/);
    expect(() => parseOnboardPause("2026-12-11T14:00:00", "2026-12-12T15:00:00Z")).toThrow(/FROM is not an ISO 8601 time with a zone/);
    expect(() => parseOnboardPause("2026-12-11 14:00Z", "2026-12-12T15:00:00Z")).toThrow(/FROM is not an ISO 8601/);
    expect(() => parseOnboardPause("2026-12-11T14:00:00Z", "2026-13-40T15:00:00Z")).toThrow(/UNTIL is not an ISO 8601/);
    expect(() => parseOnboardPause("2026-12-12T15:00:00Z", "2026-12-12T15:00:00Z")).toThrow(/not after/);
  });
});

