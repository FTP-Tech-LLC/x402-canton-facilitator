import { describe, it, expect } from "vitest";
import {
  BREAKER_FAILURES,
  BREAKER_OPEN_MS,
  CoHostBreaker,
  CovalidationPendingError,
  hostLabel,
  isAlreadyAllocated,
  isHostLevelFailure,
  PartyCharges,
  RoundBudget,
  checkPartyRound,
  recordPartyRound,
  PARTY_ROUNDS_PER_HOUR,
  canonicalSignatureBase64,
  isTransientError,
  onboardingBundleKey,
  StagedBundles,
} from "./covalidation.js";

const http = (status: number, id?: string) =>
  Object.assign(new Error("x"), { code: "HTTP_ERROR", status, responseBody: id ? JSON.stringify({ code: id }) : "" });

describe("onboardingBundleKey", () => {
  it("is order-sensitive and length-prefixed", () => {
    expect(onboardingBundleKey(["a", "b"])).not.toBe(onboardingBundleKey(["b", "a"]));
    expect(onboardingBundleKey(["ab", "c"])).not.toBe(onboardingBundleKey(["a", "bc"]));
    expect(onboardingBundleKey(["a"])).toBe(onboardingBundleKey(["a"]));
  });
});

const init = (party: string) => ({ party, publicKeyDer: Buffer.from("k"), fingerprint: `fp-${party}`, multiHash: "mh" });

describe("StagedBundles", () => {
  it("keeps the party and what checks its signature, expires after the TTL, and is capped oldest first", () => {
    let now = 0;
    const st = new StagedBundles(() => now, 1000, 2);
    st.stage("k1", init("p1"));
    expect(st.get("k1")).toMatchObject({ party: "p1", attempts: 0, fingerprint: "fp-p1", multiHash: "mh" });
    st.stage("k2", init("p2"));
    st.stage("k3", init("p3"));
    expect(st.get("k1")).toBeUndefined();
    expect(st.get("k2")?.party).toBe("p2");
    expect(st.get("k3")?.party).toBe("p3");
    now = 1001;
    expect(st.get("k3")).toBeUndefined();
  });

  it("remove spends an entry; staging again resets its attempts", () => {
    const st = new StagedBundles();
    st.stage("k", init("p"));
    st.get("k")!.attempts = 5;
    st.stage("k", init("p"));
    expect(st.get("k")!.attempts).toBe(0);
    st.remove("k");
    expect(st.get("k")).toBeUndefined();
  });
});

describe("PartyCharges", () => {
  const refund = () => undefined;
  it("charges a party once: the second call finds the record, and a refusal records nothing", () => {
    const pc = new PartyCharges();
    let charges = 0;
    const first = pc.chargeOnce("p", () => (charges++, refund));
    const second = pc.chargeOnce("p", () => (charges++, refund));
    expect(first).toMatchObject({ fresh: true });
    expect(second).toMatchObject({ fresh: false });
    expect(second!.entry).toBe(first!.entry);
    expect(charges).toBe(1);
    expect(pc.chargeOnce("q", () => false)).toBeUndefined();
    expect(pc.get("q")).toBeUndefined();
  });

  it("keeps the record for 24 h and is capped oldest first", () => {
    let now = 0;
    const pc = new PartyCharges(() => now, 1000, 2);
    pc.chargeOnce("p1", () => refund);
    pc.chargeOnce("p2", () => refund);
    pc.chargeOnce("p3", () => refund);
    expect(pc.get("p1")).toBeUndefined();
    expect(pc.get("p3")).toBeDefined();
    now = 1001;
    expect(pc.get("p3")).toBeUndefined();
  });

  it("delete ends it; node2Allocated and the rounds live on the record", () => {
    const pc = new PartyCharges();
    const { entry } = pc.chargeOnce("p", () => refund)!;
    entry.node2Allocated = true;
    recordPartyRound(entry, 5);
    expect(pc.get("p")).toMatchObject({ rounds: [5], node2Allocated: true });
    pc.delete("p");
    expect(pc.get("p")).toBeUndefined();
  });
});

describe("a party's rounds", () => {
  const entry = () => new PartyCharges().chargeOnce("p", () => () => undefined)!.entry;
  it("spaces two rounds by 5 s, and says how long is left", () => {
    const e = entry();
    expect(checkPartyRound(e, 1000)).toBeUndefined();
    recordPartyRound(e, 1000);
    expect(checkPartyRound(e, 3500)).toEqual({ status: 503, retryAfterS: 3 });
    expect(checkPartyRound(e, 6000)).toBeUndefined();
  });

  it("allows 30 in a sliding hour, then 429 with the time until the oldest ages out", () => {
    const e = entry();
    for (let i = 0; i < PARTY_ROUNDS_PER_HOUR; i++) recordPartyRound(e, i * 10_000);
    const now = 300_000;
    expect(checkPartyRound(e, now)).toEqual({ status: 429, retryAfterS: Math.ceil((3_600_000 - now) / 1000) });
    // the oldest leaves the hour: one slot is free again (spacing satisfied)
    expect(checkPartyRound(e, 3_600_001)).toBeUndefined();
  });

  it("rounds older than an hour are forgotten", () => {
    const e = entry();
    recordPartyRound(e, 0);
    expect(checkPartyRound(e, 3_600_001)).toBeUndefined();
    expect(e.rounds).toEqual([]);
  });
});

describe("RoundBudget", () => {
  it("allows max rounds in any minute, then again as they age out", () => {
    let now = 0;
    const rb = new RoundBudget(2, 0, () => now);
    expect([rb.take(false), rb.take(false), rb.take(false)]).toEqual([true, true, false]);
    now = 59_999;
    expect(rb.take(false)).toBe(false);
    now = 60_000;
    expect(rb.take(false)).toBe(true);
  });

  it("keeps some rounds for trusted callers only", () => {
    const rb = new RoundBudget(20, 5, () => 0);
    let untrusted = 0;
    while (rb.take(false)) untrusted++;
    expect(untrusted).toBe(15);
    let trusted = 0;
    while (rb.take(true)) trusted++;
    expect(trusted).toBe(5);
  });
});

describe("canonicalSignatureBase64", () => {
  const good = Buffer.alloc(64, 7).toString("base64");
  it("accepts standard padded base64 of exactly 64 bytes and returns that same string", () => {
    expect(canonicalSignatureBase64(good)).toBe(good);
  });
  it("refuses everything else", () => {
    for (const bad of [
      good + "junk",
      good.slice(0, -2),
      good.replace(/=+$/, "") + "A==",
      Buffer.alloc(63, 7).toString("base64"),
      Buffer.alloc(65, 7).toString("base64"),
      Buffer.alloc(64, 0xfb).toString("base64").replace(/\+/g, "-").replace(/\//g, "_"), // URL alphabet
      "AAAA=AAA",
      "",
      42,
      undefined,
    ]) {
      expect(canonicalSignatureBase64(bad)).toBeUndefined();
    }
    // non-canonical padding bits: same bytes, different spelling
    const bytes = Buffer.alloc(64, 0);
    bytes[63] = 0x40;
    const canon = bytes.toString("base64");
    const alt = canon.slice(0, -3) + "B" + "==";
    expect(Buffer.from(alt, "base64").equals(bytes)).toBe(true);
    expect(canonicalSignatureBase64(alt)).toBeUndefined();
  });
});

describe("CoHostBreaker", () => {
  it("opens after 3 failures in a row, for 10 minutes; a success resets the count", () => {
    let now = 0;
    const b = new CoHostBreaker(() => now);
    for (let i = 0; i < BREAKER_FAILURES - 1; i++) expect(b.recordFailure()).toBe(false);
    b.recordSuccess();
    for (let i = 0; i < BREAKER_FAILURES - 1; i++) expect(b.recordFailure()).toBe(false);
    expect(b.isOpen()).toBe(false);
    expect(b.recordFailure()).toBe(true);
    expect(b.isOpen()).toBe(true);
    now = BREAKER_OPEN_MS - 1;
    expect(b.isOpen()).toBe(true);
    now = BREAKER_OPEN_MS;
    expect(b.isOpen()).toBe(false);
  });
});

describe("failure classification", () => {
  it("transient: our timeout, TIMEOUT, TRANSPORT_ERROR, 5xx, 408, 429", () => {
    for (const e of [
      new CovalidationPendingError("x"),
      Object.assign(new Error("x"), { code: "TIMEOUT" }),
      Object.assign(new Error("x"), { code: "TRANSPORT_ERROR" }),
      http(500),
      http(503),
      http(408),
      http(429),
    ]) {
      expect(isTransientError(e)).toBe(true);
    }
  });

  it("final: a definite 4xx, a bad answer, anything unknown", () => {
    for (const e of [http(400), http(401), http(403), http(404), http(409), Object.assign(new Error("x"), { code: "BAD_RESPONSE" }), new Error("x"), "x"]) {
      expect(isTransientError(e)).toBe(false);
    }
  });

  it("already allocated: only a 409 with one of the two Canton ids", () => {
    expect(isAlreadyAllocated(http(409, "EXTERNAL_PARTY_ALREADY_EXISTS"))).toBe(true);
    expect(isAlreadyAllocated(http(409, "TOPOLOGY_MAPPING_ALREADY_EXISTS"))).toBe(true);
    expect(isAlreadyAllocated(http(409, "SOMETHING_ELSE"))).toBe(false);
    expect(isAlreadyAllocated(http(400, "EXTERNAL_PARTY_ALREADY_EXISTS"))).toBe(false);
    expect(isAlreadyAllocated(new Error("EXTERNAL_PARTY_ALREADY_EXISTS"))).toBe(false);
  });

  it("host label is the name part of the uid", () => {
    expect(hostLabel("nodejumper-main-1::1220ab")).toBe("nodejumper-main-1");
  });

  it("host-level: transient failures (not a 429) and 401/403/404; not the other 4xx", () => {
    expect(isHostLevelFailure(http(429))).toBe(false); // pending, but the partner only asked us to slow down
    for (const e of [http(500), http(503), http(408), http(401), http(403), http(404), Object.assign(new Error("x"), { code: "TIMEOUT" })]) {
      expect(isHostLevelFailure(e)).toBe(true);
    }
    for (const e of [http(400), http(409), http(422), Object.assign(new Error("x"), { code: "BAD_RESPONSE" }), new Error("x")]) {
      expect(isHostLevelFailure(e)).toBe(false);
    }
  });
});
