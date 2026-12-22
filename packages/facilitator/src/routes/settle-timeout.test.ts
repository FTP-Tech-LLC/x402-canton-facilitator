/**
 * /settle when the mediator rejects a transfer by timeout
 * (MEDIATOR_SAYS_TX_TIMED_OUT, reported 30 s after sequencing), the other
 * rejections of a relay, one submission id per relay, the settle deadline,
 * what is logged, and the instrument label, on real MainNet bytes.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FacilitatorRequest } from "@ftptech/x402-canton-core";
import { encodeInlinePaymentPayload, decodePrepared } from "@ftptech/x402-canton-core";
import { CantonClient, CantonError, recomputeHash } from "@ftptech/x402-canton-ledger";
import {
  registerSettleRoute,
  settleInstrumentLabel,
  settlePaymentRateKey,
  type SettleRouteServices,
} from "./settle.js";
import { createInMemoryInlineSettleStore } from "../db/inline-settle-store.js";
import { SubmissionOutcomeUnknownError, TransferFactoryService } from "../canton/transfer-factory.js";
import { createMetrics } from "../metrics.js";

const FIXTURES = fileURLToPath(new URL("../../../agent-wallet/src/__fixtures__/", import.meta.url));
const RAW = Buffer.from(
  readFileSync(FIXTURES + "mainnet-transfer-preapproval-0.1.21.b64", "utf8").trim(),
  "base64"
);
const META = JSON.parse(readFileSync(FIXTURES + "mainnet-0.1.21.json", "utf8")).transfer as {
  sender: string;
  receiver: string;
  instrumentId: { admin: string; id: string };
};
const FACILITATOR = "ftp_facilitator::1220" + "ff".repeat(32);
const UPDATE_ID = "1220-settled";
const SIGNATURE = Buffer.alloc(64, 7).toString("base64");
/** The status message Canton puts on the completion (MediatorError.Timeout). */
const TIMED_OUT =
  "MEDIATOR_SAYS_TX_TIMED_OUT(2,0): Rejected transaction as the mediator did not receive sufficient confirmations within the expected timeframe.";
const NOT_SEQUENCED = "NOT_SEQUENCED_TIMEOUT(2,0): the request was not sequenced in time";
const DUPLICATE = "DUPLICATE_COMMAND(10,0): A command with the given command id has already been successfully processed";
const SILENT = "excellar-issuer::1220" + "aa".repeat(32);
/** The completion status as the JSON API sends it: each detail a protobuf
 *  Any, with valueDecoded where the API could decode it. */
const STATUS = {
  code: 10,
  message: TIMED_OUT,
  details: [
    {
      typeUrl: "type.googleapis.com/google.rpc.ErrorInfo",
      value: "ChpNRURJQVRPUl9TQVlTX1RYX1RJTUVEX09VVA==",
      valueDecoded: {
        reason: "MEDIATOR_SAYS_TX_TIMED_OUT",
        domain: "",
        metadata: { unresponsiveParties: SILENT, category: "2", definite_answer: "false" },
        unknownFields: { fields: {} },
      },
      unknownFields: { fields: {} },
    },
    { typeUrl: "type.googleapis.com/google.rpc.RetryInfo", value: "CgIIAQ==", unknownFields: { fields: {} } },
  ],
};
/** The same without valueDecoded, as an older JSON API sends it. */
const STATUS_UNDECODED = {
  code: 10,
  message: TIMED_OUT,
  details: [{ typeUrl: "type.googleapis.com/google.rpc.ErrorInfo", value: "ChpNRURJQVRPUl9TQVlT", unknownFields: { fields: {} } }],
};
const SUBMISSION_ID = /^x402-inline-tx:[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let HASH = "";
let T0 = 0;

beforeAll(async () => {
  HASH = Buffer.from(await recomputeHash(RAW.toString("base64")), "base64").toString("hex");
  T0 = Number((decodePrepared(RAW.toString("base64")).preparationTime ?? 0n) / 1000n) + 1000;
});
beforeEach(() => {
  // Only Date is faked (fastify's inject stalls on a faked timer queue), and it
  // runs with real time so the completion poll's deadline passes.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

const rejected = (message: string) =>
  new CantonError(`interactive submission rejected: ${message}`, "SUBMISSION_FAILED");
/** As pollCompletionUpdateId throws it: the status rides along, not enumerable. */
const timedOut = (status: unknown = STATUS) =>
  Object.defineProperty(rejected(TIMED_OUT), "completionStatus", { value: status });
const http = (status: number, responseBody: string) =>
  new CantonError(`POST /v2/interactive-submission/execute returned HTTP ${status}`, "HTTP_ERROR", status, responseBody);
const settled = { updateId: UPDATE_ID, transferred: true, confirmInconclusive: false };

function body(): FacilitatorRequest {
  return {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      scheme: "exact",
      network: "canton:mainnet",
      resource: { url: "https://api.example.com/x" },
      accepted: {} as never,
      payload: encodeInlinePaymentPayload({
        preparedTransactionBytes: RAW,
        preparedTxHash: "1220" + HASH,
        signatureB64: SIGNATURE,
      }) as never,
    },
    paymentRequirements: {
      scheme: "exact",
      network: "canton:mainnet",
      amount: "100000000",
      asset: "CC",
      payTo: META.receiver,
      maxTimeoutSeconds: 60,
      extra: {
        assetTransferMethod: "transfer-factory",
        feePayer: FACILITATOR,
        instrumentId: META.instrumentId,
        executeBeforeSeconds: 60,
      },
    } as never,
  } as FacilitatorRequest;
}

type Relay = { submissionId: string; deadline?: number };

/** The services production runs with (spec answers, mark enforced); `execute`
 *  answers each relay in turn. */
function harness(
  over: Partial<SettleRouteServices> = {},
  execute: (relay: Relay) => Promise<unknown> = async () => settled
) {
  const relays: Relay[] = [];
  const store = createInMemoryInlineSettleStore();
  const svc = {
    network: "canton:mainnet",
    facilitatorParty: FACILITATOR,
    tfEnabled: true,
    settleDispatchMark: "enforce",
    inline: {
      verifySignature: async () => ({ verified: true, preparedTxHashHex: HASH }),
      fetchPreapproval: async () => ({
        receiver: META.receiver,
        dso: META.instrumentId.admin,
        expiresAt: new Date(Date.now() + 365 * 864e5).toISOString(),
      }),
    },
    transferFactory: {
      preapprovalKind: async () => "yes",
      ledgerEnd: async () => 11,
      execute: async (args: Relay) => {
        const relay = { submissionId: args.submissionId, ...(args.deadline !== undefined ? { deadline: args.deadline } : {}) };
        relays.push(relay);
        return execute(relay);
      },
    },
    inlineSettles: store,
    ...over,
  } as unknown as SettleRouteServices;
  return { svc, store, relays, executes: () => relays.length };
}

/** Every warn-or-worse line the route logs, parsed. */
function logs() {
  const lines: Array<Record<string, unknown>> = [];
  return {
    lines,
    logger: { level: "warn", stream: { write: (s: string) => void lines.push(JSON.parse(s)) } },
    timeouts: () => lines.filter((l) => String(l.msg).startsWith("/settle: mediator timeout")),
    relayFailed: () => lines.filter((l) => l.msg === "/settle: inline relay failed"),
  };
}

/** One app for several requests. */
async function server(svc: SettleRouteServices, logger?: ReturnType<typeof logs>["logger"]) {
  const app = Fastify(logger ? { logger } : {});
  await registerSettleRoute(app, svc);
  return {
    async settle() {
      const res = await app.inject({ method: "POST", url: "/settle", payload: body() });
      return {
        status: res.statusCode,
        retryAfter: res.headers["retry-after"],
        json: res.json() as Record<string, unknown>,
      };
    },
    close: () => app.close(),
  };
}

async function settleOnce(svc: SettleRouteServices, logger?: ReturnType<typeof logs>["logger"]) {
  const s = await server(svc, logger);
  try {
    return await s.settle();
  } finally {
    await s.close();
  }
}

const nothingMoved = {
  success: false,
  errorReason: "invalid_exact_canton_input_contention",
  transaction: "",
  network: "canton:mainnet",
};

/** What the warn line must carry, and must not. */
function expectTimeoutLine(
  line: Record<string, unknown> | undefined,
  how: string,
  errorReason: string,
  completion: unknown = STATUS
) {
  expect(line).toMatchObject({
    level: 40,
    msg: `/settle: mediator timeout ${how}; nothing moved`,
    payer: META.sender,
    merchant: META.receiver,
    instrument: "Amulet",
    submissionId: expect.stringMatching(SUBMISSION_ID),
    errorReason,
    completion,
  });
  const text = JSON.stringify(line);
  expect(text).not.toContain(RAW.toString("base64").slice(0, 64));
  expect(text).not.toContain(SIGNATURE);
}

describe("a mediator timeout is final for the bytes it rejected", () => {
  it("the relay's own timeout becomes a tombstone: nothing moved, and the same bytes are answered from the record, never relayed again", async () => {
    const metrics = createMetrics({ collectDefault: false });
    const h = harness({ metrics }, async () => {
      throw timedOut();
    });
    const log = logs();
    const first = await settleOnce(h.svc, log.logger);
    expect(first.status).toBe(200);
    expect(first.json).toEqual(nothingMoved);
    expect(await h.store.getRecord(HASH)).toEqual({ state: "rejected", errorReason: "invalid_exact_canton_input_contention" });
    expect(log.timeouts()).toHaveLength(1);
    expectTimeoutLine(log.timeouts()[0], "seen in the completion", "invalid_exact_canton_input_contention");
    expect(log.timeouts()[0]).toMatchObject({ unresponsiveParties: SILENT });
    expect(log.relayFailed()).toHaveLength(0);

    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, payer: META.sender });
    vi.setSystemTime(T0 + 600_000);
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, payer: META.sender });
    expect(h.executes()).toBe(1);

    const text = await metrics.registry.metrics();
    expect(text).toContain('x402_facilitator_settle_total{result="mediator_timeout",instrument="Amulet"} 1');
    expect(text).toContain('x402_facilitator_settle_total{result="validation_failed",instrument="Amulet"} 2');
  });

  it("without a tombstone the payer is not told nothing moved: execute_failed, and the mark stays", async () => {
    const h = harness({}, async () => {
      throw timedOut();
    });
    (h.svc.inlineSettles as unknown as Record<string, unknown>).recordRejected = async () => false;
    const log = logs();
    const first = await settleOnce(h.svc, log.logger);
    expect(first.json).toMatchObject({ success: false, errorReason: "invalid_exact_canton_execute_failed" });
    expectTimeoutLine(log.timeouts()[0], "seen in the completion", "invalid_exact_canton_execute_failed");
    expect(await h.store.getRecord(HASH)).toMatchObject({ state: "dispatched" });
    const retry = await settleOnce(h.svc);
    expect(retry.status).toBe(503);
    expect(retry.json.errorReason).toBe("settlement_pending");
    expect(h.executes()).toBe(1);
  });

  it("a timeout found by the lookup on a retry becomes the tombstone too", async () => {
    let calls = 0;
    const h = harness({}, async () => {
      calls += 1;
      if (calls === 1) throw new SubmissionOutcomeUnknownError(new Error("no completion"));
      return settled;
    });
    expect((await settleOnce(h.svc)).json.errorReason).toBe("settlement_pending");
    (h.svc.transferFactory as unknown as Record<string, unknown>).resolveDispatched = async () => ({
      state: "rejected",
      message: TIMED_OUT,
      status: STATUS,
    });
    const log = logs();
    const looked = await settleOnce(h.svc, log.logger);
    expect(looked.status).toBe(200);
    expect(looked.json).toEqual({ ...nothingMoved, payer: META.sender });
    expect(log.timeouts()).toHaveLength(1);
    expectTimeoutLine(log.timeouts()[0], "found on a retry", "invalid_exact_canton_input_contention");
    expect(await h.store.getRecord(HASH)).toMatchObject({ state: "rejected" });
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, payer: META.sender });
    expect(h.executes()).toBe(1);
  });

  it("with the mark observed only, a timeout is execute_failed and leaves no mark", async () => {
    const h = harness({ settleDispatchMark: "observe" }, async () => {
      throw timedOut();
    });
    expect((await settleOnce(h.svc)).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
    expect(await h.store.getRecord(HASH)).toBeNull();
  });
});

describe("the other rejections of a relay", () => {
  it("a rejected completion drops this relay's mark: the retry is relayed", async () => {
    let calls = 0;
    const h = harness({}, async () => {
      calls += 1;
      if (calls === 1) throw rejected(NOT_SEQUENCED);
      return settled;
    });
    const log = logs();
    expect((await settleOnce(h.svc, log.logger)).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
    expect(log.timeouts()).toHaveLength(0);
    expect(log.relayFailed()).toHaveLength(1);
    expect(await h.store.getRecord(HASH)).toBeNull();
    expect((await settleOnce(h.svc)).json).toMatchObject({ success: true, transaction: UPDATE_ID });
    expect(h.executes()).toBe(2);
  });

  it("a 4xx that proves nothing committed drops it too; a duplicate does not", async () => {
    let calls = 0;
    const h = harness({}, async () => {
      calls += 1;
      if (calls === 1) throw http(400, '{"code":"INVALID_ARGUMENT","cause":"bad signature"}');
      if (calls === 2) throw http(409, '{"code":"DUPLICATE_COMMAND","cause":"already processed"}');
      return settled;
    });
    expect((await settleOnce(h.svc)).json.success).toBe(false);
    expect(await h.store.getRecord(HASH)).toBeNull();
    expect((await settleOnce(h.svc)).json.success).toBe(false);
    expect(await h.store.getRecord(HASH)).toMatchObject({ state: "dispatched" });
    expect((await settleOnce(h.svc)).status).toBe(503);
    expect(h.executes()).toBe(2);
  });

  it("a duplicate keeps the mark on the live path and on the lookup, so the bytes are never relayed again", async () => {
    const h = harness({}, async () => {
      throw rejected(DUPLICATE);
    });
    (h.svc.transferFactory as unknown as Record<string, unknown>).resolveDispatched = async () => ({
      state: "rejected",
      message: DUPLICATE,
    });
    for (let i = 0; i < 3; i++) {
      expect((await settleOnce(h.svc)).json.errorReason).toBe("invalid_exact_canton_execute_failed");
      expect(await h.store.getRecord(HASH)).toMatchObject({ state: "dispatched" });
    }
    expect(h.executes()).toBe(1);
  });

  it("found by the lookup, a rejection other than a timeout keeps execute_failed, and drops the mark", async () => {
    let calls = 0;
    const h = harness({}, async () => {
      calls += 1;
      if (calls === 1) throw new SubmissionOutcomeUnknownError(new Error("no completion"));
      return settled;
    });
    expect((await settleOnce(h.svc)).json.errorReason).toBe("settlement_pending");
    (h.svc.transferFactory as unknown as Record<string, unknown>).resolveDispatched = async () => ({
      state: "rejected",
      message: "LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction is referring to locked contracts",
    });
    expect((await settleOnce(h.svc)).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed", payer: META.sender });
    expect(await h.store.getRecord(HASH)).toBeNull();
    expect((await settleOnce(h.svc)).json).toMatchObject({ success: true });
    expect(h.executes()).toBe(2);
  });
});

describe("one submission id per relay", () => {
  it("each relay of the same bytes gets its own", async () => {
    let calls = 0;
    const h = harness({}, async () => {
      calls += 1;
      if (calls === 1) throw rejected(NOT_SEQUENCED);
      return settled;
    });
    await settleOnce(h.svc);
    await settleOnce(h.svc);
    const [a, b] = h.relays.map((r) => r.submissionId);
    expect(a).toMatch(SUBMISSION_ID);
    expect(b).toMatch(SUBMISSION_ID);
    expect(a).not.toBe(b);
    expect(a!.slice(0, 47)).toBe(b!.slice(0, 47));
  });

  it("an older relay's late rejection cannot drop the mark of a newer relay", async () => {
    const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    let resolveAnswer: unknown = { state: "unknown" };
    const h = harness({}, () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    (h.svc.transferFactory as unknown as Record<string, unknown>).resolveDispatched = async () => resolveAnswer;
    const s = await server(h.svc);
    const a = s.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    resolveAnswer = { state: "rejected", message: NOT_SEQUENCED };
    expect((await s.settle()).json.errorReason).toBe("invalid_exact_canton_execute_failed");
    expect(await h.store.getRecord(HASH)).toBeNull();

    resolveAnswer = { state: "unknown" };
    const d = s.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const newer = await h.store.getRecord(HASH);
    expect(newer).toMatchObject({ state: "dispatched", submissionId: h.relays[1]!.submissionId });

    pending[0]!.reject(rejected(NOT_SEQUENCED));
    expect((await a).json.errorReason).toBe("invalid_exact_canton_execute_failed");
    expect(await h.store.getRecord(HASH)).toEqual(newer);
    expect((await s.settle()).json.errorReason).toBe("settlement_pending");
    expect(pending).toHaveLength(2);

    pending[1]!.resolve(settled);
    expect((await d).json).toMatchObject({ success: true });
    await s.close();
  });

  it("observe: a relay that ends in a rejection leaves a sibling's mark alone", async () => {
    const pending: Array<{ resolve: (v: unknown) => void }> = [];
    let calls = 0;
    const h = harness({ settleDispatchMark: "observe" }, () => {
      calls += 1;
      if (calls === 2) return Promise.reject(rejected(NOT_SEQUENCED));
      return new Promise((resolve) => pending.push({ resolve }));
    });
    const s = await server(h.svc);
    const a = s.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const sibling = await h.store.getRecord(HASH);
    expect(sibling).toMatchObject({ state: "dispatched", submissionId: h.relays[0]!.submissionId });
    expect((await s.settle()).json.errorReason).toBe("invalid_exact_canton_execute_failed");
    expect(await h.store.getRecord(HASH)).toEqual(sibling);
    pending[0]!.resolve(settled);
    expect((await a).json).toMatchObject({ success: true });
    await s.close();
  });
});

describe("the settle deadline", () => {
  it("the relay is given arrival plus the deadline", async () => {
    const h = harness({ settleDeadlineMs: 31_000 });
    expect((await settleOnce(h.svc)).json.success).toBe(true);
    const deadline = h.relays[0]!.deadline!;
    expect(deadline - T0).toBeGreaterThanOrEqual(31_000);
    expect(deadline - T0).toBeLessThan(32_000);
  });

  it("too little of it left at the relay: 503 before any budget is charged or mark written", async () => {
    let slow = true;
    const h = harness({
      settleDeadlineMs: 31_000,
      settleRateLimit: { maxPerPayer: 0, maxPerIp: 100, maxGlobal: 1, windowMs: 60_000 },
    });
    const inline = h.svc.inline as unknown as { verifySignature: () => Promise<unknown> };
    const verify = inline.verifySignature;
    inline.verifySignature = async () => {
      if (slow) {
        slow = false;
        vi.setSystemTime(Date.now() + 27_000);
      }
      return verify();
    };
    const s = await server(h.svc);
    const late = await s.settle();
    expect(late.status).toBe(503);
    expect(late.json).toEqual({ error: "settle_deadline" });
    expect(await h.store.getRecord(HASH)).toBeNull();
    expect((await s.settle()).json).toMatchObject({ success: true });
    await s.close();
    expect(h.executes()).toBe(1);
  });
});

describe("every answer that tells the payer nothing moved makes the bytes dead", () => {
  it.each([
    ["LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction is referring to locked contracts", "invalid_exact_canton_input_contention"],
    ["INACTIVE_CONTRACTS(2,0): the input holdings have been archived", "invalid_exact_canton_input_contention"],
    ["DAML_INTERPRETATION_ERROR ITR_InsufficientFunds: the input holdings do not cover the amount", "invalid_exact_canton_insufficient_balance"],
  ] as const)("%s: a tombstone, and every repeat gets the same answer with no relay", async (message, reason) => {
    const metrics = createMetrics({ collectDefault: false });
    const h = harness({ metrics }, async () => {
      throw rejected(message);
    });
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, errorReason: reason });
    expect(await h.store.getRecord(HASH)).toEqual({ state: "rejected", errorReason: reason });
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, errorReason: reason, payer: META.sender });
    expect(h.executes()).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain('result="mediator_timeout"');
  });

  it.each(["observe", "off"] as const)(
    "%s: a contended input is execute_failed, and leaves no mark to count as open or unknown",
    async (mark) => {
      const metrics = createMetrics({ collectDefault: false });
      const h = harness({ settleDispatchMark: mark, metrics }, async () => {
        throw rejected("LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction is referring to locked contracts");
      });
      const s = await server(h.svc);
      expect((await s.settle()).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
      expect((await s.settle()).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
      await s.close();
      expect(await h.store.countOpenDispatched(0)).toBe(0);
      expect(await metrics.registry.metrics()).not.toContain("outcome_unknown");
      expect(h.executes()).toBe(2);
    }
  );

  it("observe: a contended relay leaves a sibling's mark alone", async () => {
    const h = harness({ settleDispatchMark: "observe" }, async () => {
      throw rejected("LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction is referring to locked contracts");
    });
    await h.store.recordDispatched(HASH, { submissionId: "sibling" });
    expect((await settleOnce(h.svc)).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
    expect(await h.store.getRecord(HASH)).toMatchObject({ state: "dispatched", submissionId: "sibling" });
  });

  it("without the tombstone a contended input is not named: execute_failed, and the mark stays", async () => {
    const h = harness({}, async () => {
      throw rejected("LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction is referring to locked contracts");
    });
    (h.svc.inlineSettles as unknown as Record<string, unknown>).recordRejected = async () => false;
    expect((await settleOnce(h.svc)).json).toMatchObject({ errorReason: "invalid_exact_canton_execute_failed" });
    expect(await h.store.getRecord(HASH)).toMatchObject({ state: "dispatched" });
    expect((await settleOnce(h.svc)).status).toBe(503);
    expect(h.executes()).toBe(1);
  });
});

describe("a settle record store that cannot be read", () => {
  const unreadable = (h: ReturnType<typeof harness>, read: () => Promise<unknown>) => {
    (h.svc.inlineSettles as unknown as Record<string, unknown>).getRecord = read;
  };

  it("with the mark enforced, refuses the settle with nothing relayed", async () => {
    const metrics = createMetrics({ collectDefault: false });
    const h = harness({ metrics });
    unreadable(h, async () => {
      throw new Error("db down");
    });
    const r = await settleOnce(h.svc);
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: "settle_store_unavailable" });
    expect(h.executes()).toBe(0);
    expect(await metrics.registry.metrics()).toContain(
      'x402_facilitator_settle_total{result="store_unavailable",instrument="Amulet"} 1'
    );
  });

  it("with the mark enforced, a mark that cannot be written refuses the settle with nothing relayed", async () => {
    const h = harness();
    (h.svc.inlineSettles as unknown as Record<string, unknown>).recordDispatched = async () => "unrecorded";
    const r = await settleOnce(h.svc);
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: "settle_store_unavailable" });
    expect(h.executes()).toBe(0);
  });

  it("observed, a mark that cannot be written still relays, as before", async () => {
    const h = harness({ settleDispatchMark: "observe" });
    (h.svc.inlineSettles as unknown as Record<string, unknown>).recordDispatched = async () => "unrecorded";
    expect((await settleOnce(h.svc)).json).toMatchObject({ success: true });
    expect(h.executes()).toBe(1);
  });

  it.each(["observe", "off"] as const)("%s: fails open and relays, as before", async (mark) => {
    const h = harness({ settleDispatchMark: mark });
    unreadable(h, async () => {
      throw new Error("db down");
    });
    expect((await settleOnce(h.svc)).json).toMatchObject({ success: true });
    expect(h.executes()).toBe(1);
  });

  it.each([
    ["fails", async () => {
      throw new Error("db down");
    }],
    ["reads as empty", async () => null],
  ] as const)("a tombstone this process wrote still holds when the store then %s", async (_how, read) => {
    const h = harness({}, async () => {
      throw timedOut();
    });
    const s = await server(h.svc);
    expect((await s.settle()).json).toEqual(nothingMoved);
    unreadable(h, read);
    expect((await s.settle()).json).toEqual({ ...nothingMoved, payer: META.sender });
    await s.close();
    expect(h.executes()).toBe(1);
  });

  it("a settle the store records later wins over this process's tombstone", async () => {
    const h = harness({}, async () => {
      throw timedOut();
    });
    const s = await server(h.svc);
    expect((await s.settle()).json).toEqual(nothingMoved);
    expect(await h.store.recordSettled(HASH, "1220-late")).toBe(true);
    expect((await s.settle()).json).toMatchObject({ success: false, transaction: "1220-late" });
    await s.close();
    expect(h.executes()).toBe(1);
  });
});

describe("through the real completion read and TransferFactoryService", () => {
  /** A participant: the first relay's completion is what `first` returns for
   *  the time since it was submitted; later relays commit. */
  function participant(opts: {
    first: (sinceSubmitMs: number, submissionId: string) => Record<string, unknown> | undefined;
    completionWaitMs?: number;
    onRead?: () => void;
    onLedgerEnd?: () => void;
    readsFail?: boolean;
  }) {
    let offset = 10;
    let submissionId = "";
    let submittedAt = 0;
    const submits: Array<{ offset: number; submissionId: string; timeoutMs?: number }> = [];
    let reads = 0;
    const completion = (v: Record<string, unknown>) => ({ completionResponse: { Completion: { value: v } } });
    const reader = new CantonClient({
      participantUrl: "http://participant.test",
      token: "t",
      packageName: "canton-x402",
      completionWaitMs: opts.completionWaitMs ?? 2_000,
      fetch: (async (_url: unknown, init?: RequestInit) => {
        reads += 1;
        opts.onRead?.();
        if (opts.readsFail) throw new DOMException("This operation was aborted", "AbortError");
        const { beginExclusive } = JSON.parse(String(init?.body)) as { beginExclusive: number };
        const value =
          beginExclusive !== submits[0]?.offset
            ? { submissionId, updateId: UPDATE_ID, status: { code: 0 } }
            : opts.first(Date.now() - submittedAt, submits[0]!.submissionId);
        return new Response(JSON.stringify(value ? [completion(value)] : []), { status: 200 });
      }) as typeof fetch,
    });
    const client = {
      getLedgerEnd: async () => {
        opts.onLedgerEnd?.();
        return { offset: ++offset };
      },
      interactiveSubmissionExecute: async (input: { submissionId: string }, o?: { timeoutMs?: number }) => {
        submissionId = input.submissionId;
        submittedAt = Date.now();
        submits.push({ offset, submissionId, ...(o?.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
        return {};
      },
      pollCompletionUpdateId: reader.pollCompletionUpdateId.bind(reader),
      findCompletion: reader.findCompletion.bind(reader),
      getTransactionById: async () => ({
        events: [{ ArchivedEvent: { templateId: "pkg:Splice.Amulet:Amulet" } }],
      }),
    };
    const transferFactory = new TransferFactoryService({
      client: client as never,
      scan: {} as never,
      facilitatorParty: FACILITATOR,
      userId: "relay-user",
      confirmRetry: { attempts: 1, delayMs: 0 },
    });
    return { transferFactory, submits, reads: () => reads };
  }

  it("a verdict 1.5 s into a 2 s wait is final: logged with its status, and the bytes are never relayed again", async () => {
    const p = participant({ first: (ms, id) => (ms >= 1_500 ? { submissionId: id, status: STATUS } : undefined) });
    const h = harness({ transferFactory: p.transferFactory as never });
    const log = logs();
    const started = Date.now();
    expect((await settleOnce(h.svc, log.logger)).json).toEqual(nothingMoved);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(log.timeouts()).toHaveLength(1);
    expectTimeoutLine(log.timeouts()[0], "seen in the completion", "invalid_exact_canton_input_contention");
    expect(log.timeouts()[0]).toMatchObject({ unresponsiveParties: SILENT, submissionId: p.submits[0]!.submissionId });
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, payer: META.sender });
    expect(p.submits).toHaveLength(1);
  });

  it("a status without decoded details is logged raw, with no parties guessed", async () => {
    const p = participant({ first: (_ms, id) => ({ submissionId: id, status: STATUS_UNDECODED }) });
    const h = harness({ transferFactory: p.transferFactory as never });
    const log = logs();
    expect((await settleOnce(h.svc, log.logger)).json).toEqual(nothingMoved);
    expectTimeoutLine(log.timeouts()[0], "seen in the completion", "invalid_exact_canton_input_contention", STATUS_UNDECODED);
    expect(log.timeouts()[0]).not.toHaveProperty("unresponsiveParties");
  });

  it("a wait that ends without a completion is still unknown, and the payload is not relayed again", async () => {
    const p = participant({ first: () => undefined });
    const metrics = createMetrics({ collectDefault: false });
    const h = harness({ metrics, transferFactory: p.transferFactory as never });
    for (let i = 0; i < 2; i++) {
      const r = await settleOnce(h.svc);
      expect(r.status).toBe(503);
      expect(r.json).toEqual({
        success: false,
        errorReason: "settlement_pending",
        transaction: HASH,
        network: "canton:mainnet",
        payer: META.sender,
      });
    }
    expect(p.submits).toHaveLength(1);
    expect(await metrics.registry.metrics()).toContain(
      'x402_facilitator_settle_total{result="outcome_unknown",instrument="Amulet"} 2'
    );
  });

  it("a timeout that lands after the wait is found on the retry and becomes the tombstone", async () => {
    let landed = false;
    const p = participant({ first: (_ms, id) => (landed ? { submissionId: id, status: STATUS } : undefined) });
    const h = harness({ transferFactory: p.transferFactory as never });
    expect((await settleOnce(h.svc)).json.errorReason).toBe("settlement_pending");
    landed = true;
    const log = logs();
    expect((await settleOnce(h.svc, log.logger)).json).toEqual({ ...nothingMoved, payer: META.sender });
    expectTimeoutLine(log.timeouts()[0], "found on a retry", "invalid_exact_canton_input_contention");
    expect((await settleOnce(h.svc)).json).toEqual({ ...nothingMoved, payer: META.sender });
    expect(p.submits).toHaveLength(1);
  });

  it("an accepted completion without an updateId is unknown, never a success with an empty transaction", async () => {
    const p = participant({ first: (_ms, id) => ({ submissionId: id, status: { code: 0 } }) });
    const h = harness({ transferFactory: p.transferFactory as never });
    const r = await settleOnce(h.svc);
    expect(r.status).toBe(503);
    expect(r.json.errorReason).toBe("settlement_pending");
  });

  it("the settle deadline cuts the wait and the execute timeout; the answer is pending", async () => {
    const p = participant({
      first: () => undefined,
      completionWaitMs: 40_000,
      onRead: () => vi.setSystemTime(Date.now() + 10_000),
    });
    const h = harness({ settleDeadlineMs: 31_000, transferFactory: p.transferFactory as never });
    const r = await settleOnce(h.svc);
    expect(r.status).toBe(503);
    expect(r.json.errorReason).toBe("settlement_pending");
    expect(p.reads()).toBe(3);
    expect(p.submits[0]!.timeoutMs).toBeGreaterThan(30_000);
    expect(p.submits[0]!.timeoutMs).toBeLessThanOrEqual(31_000);
  });

  it("a relay's poll does not take an earlier relay's rejection of the same bytes for its own", async () => {
    const old = `x402-inline-${settlePaymentRateKey(body().paymentPayload.payload)}`;
    const stream: Array<{ offset: number; v: Record<string, unknown> }> = [
      { offset: 21, v: { submissionId: old, offset: 21, status: STATUS } },
    ];
    const reader = new CantonClient({
      participantUrl: "http://participant.test",
      token: "t",
      packageName: "canton-x402",
      completionWaitMs: 2_000,
      fetch: (async (_u: unknown, init?: RequestInit) => {
        const { beginExclusive } = JSON.parse(String(init?.body)) as { beginExclusive: number };
        const out = stream
          .filter((x) => x.offset > beginExclusive)
          .map((x) => ({ completionResponse: { Completion: { value: x.v } } }));
        return new Response(JSON.stringify(out), { status: 200 });
      }) as typeof fetch,
    });
    const client = {
      getLedgerEnd: async () => ({ offset: 20 }),
      interactiveSubmissionExecute: async (input: { submissionId: string }) => {
        expect(input.submissionId).toMatch(SUBMISSION_ID);
        stream.push({ offset: 23, v: { submissionId: input.submissionId, offset: 23, updateId: "U2", status: { code: 0 } } });
        return {};
      },
      pollCompletionUpdateId: reader.pollCompletionUpdateId.bind(reader),
      findCompletion: reader.findCompletion.bind(reader),
      getTransactionById: async () => ({ events: [{ ArchivedEvent: { templateId: "pkg:Splice.Amulet:Amulet" } }] }),
    };
    const transferFactory = new TransferFactoryService({
      client: client as never,
      scan: {} as never,
      facilitatorParty: FACILITATOR,
      userId: "relay-user",
      confirmRetry: { attempts: 1, delayMs: 0 },
    });
    const h = harness({ transferFactory: transferFactory as never });
    expect((await settleOnce(h.svc)).json).toMatchObject({ success: true, transaction: "U2" });
    expect(await h.store.getRecord(HASH)).toEqual({ state: "settled", updateId: "U2" });
  });
});

describe("an unread completion and an execute that is not sent", () => {
  /** Execute accepted; every completion read aborts. */
  function abortingReads() {
    const reader = new CantonClient({
      participantUrl: "http://participant.test",
      token: "t",
      packageName: "canton-x402",
      completionWaitMs: 1_200,
      fetch: (async () => {
        throw new DOMException("This operation was aborted", "AbortError");
      }) as typeof fetch,
    });
    const client = {
      getLedgerEnd: async () => ({ offset: 10 }),
      interactiveSubmissionExecute: async () => ({}),
      pollCompletionUpdateId: reader.pollCompletionUpdateId.bind(reader),
      findCompletion: reader.findCompletion.bind(reader),
      getTransactionById: async () => ({ events: [] }),
    };
    return new TransferFactoryService({
      client: client as never,
      scan: {} as never,
      facilitatorParty: FACILITATOR,
      userId: "relay-user",
      confirmRetry: { attempts: 1, delayMs: 0 },
    });
  }

  it.each(["off", "observe"] as const)(
    "%s: aborted reads leave the old unknown answer, not a traffic one, and do not feed the breaker",
    async (mark) => {
      const h = harness({
        settleDispatchMark: mark,
        settleBreaker: { threshold: 1, cooldownMs: 60_000 },
        transferFactory: abortingReads() as never,
      });
      const log = logs();
      const s = await server(h.svc, log.logger);
      expect((await s.settle()).json).toMatchObject({ success: false, errorReason: "invalid_exact_canton_execute_failed" });
      expect((await s.settle()).json.error).not.toBe("facilitator_traffic_unavailable");
      await s.close();
      const line = log.relayFailed()[0]!;
      const wait = line.completionWait as { reads: number; failedReads: number; lastError: string };
      expect(wait.lastError).toBe("This operation was aborted");
      expect(wait.failedReads).toBe(wait.reads);
      expect(wait.reads).toBeGreaterThanOrEqual(2);
      expect(String((line.err as { message?: unknown }).message)).not.toMatch(/abort/i);
    }
  );

  it.each(["off", "observe", "enforce"] as const)(
    "%s: an unknown outcome is never a traffic failure, whatever its text says",
    async (mark) => {
      const h = harness({ settleDispatchMark: mark, settleBreaker: { threshold: 1, cooldownMs: 60_000 } }, async () => {
        throw new SubmissionOutcomeUnknownError(new Error("completion read ABORTED by the sequencer proxy"));
      });
      const s = await server(h.svc);
      expect((await s.settle()).json.errorReason).toBe(
        mark === "enforce" ? "settlement_pending" : "invalid_exact_canton_execute_failed"
      );
      expect((await s.settle()).json.error).not.toBe("facilitator_traffic_unavailable");
      await s.close();
    }
  );

  it("enforced: aborted reads are pending, and the breaker is not fed", async () => {
    const h = harness({ settleBreaker: { threshold: 1, cooldownMs: 60_000 }, transferFactory: abortingReads() as never });
    const log = logs();
    const s = await server(h.svc, log.logger);
    const first = await s.settle();
    expect(first.status).toBe(503);
    expect(first.json.errorReason).toBe("settlement_pending");
    expect((await s.settle()).json.errorReason).toBe("settlement_pending");
    await s.close();
    const line = log.lines.find((l) => String(l.msg).includes("outcome UNKNOWN"));
    expect(line).toMatchObject({ completionWait: { lastError: "This operation was aborted" } });
  });

  it.each(["enforce", "off"] as const)(
    "%s: with too little of the deadline left after the last read, the execute is not sent; 503 and the mark is dropped",
    async (mark) => {
      let moved = false;
      let posts = 0;
      const reader = new CantonClient({ participantUrl: "http://participant.test", token: "t", packageName: "canton-x402" });
      const client = {
        getLedgerEnd: async () => {
          if (!moved) {
            moved = true;
            vi.setSystemTime(Date.now() + 27_000);
          }
          return { offset: 10 };
        },
        interactiveSubmissionExecute: async () => {
          posts += 1;
          return {};
        },
        pollCompletionUpdateId: reader.pollCompletionUpdateId.bind(reader),
        findCompletion: reader.findCompletion.bind(reader),
        getTransactionById: async () => ({ events: [] }),
      };
      const transferFactory = new TransferFactoryService({
        client: client as never,
        scan: {} as never,
        facilitatorParty: FACILITATOR,
        userId: "relay-user",
      });
      const metrics = createMetrics({ collectDefault: false });
      const h = harness({ settleDispatchMark: mark, settleDeadlineMs: 31_000, metrics, transferFactory: transferFactory as never });
      const r = await settleOnce(h.svc);
      expect(r.status).toBe(503);
      expect(r.retryAfter).toBe("1");
      expect(r.json).toEqual({ error: "settle_deadline" });
      expect(posts).toBe(0);
      expect(await h.store.getRecord(HASH)).toBeNull();
      expect(await metrics.registry.metrics()).toContain(
        'x402_facilitator_settle_total{result="settle_deadline",instrument="Amulet"} 1'
      );
    }
  );
});

describe("the instrument label", () => {
  const USDXLR = "excellar-issuer::12203d1e";
  const registries = { [USDXLR]: "https://registry.test" };
  const of = (instrumentId: unknown) => ({ paymentRequirements: { extra: { instrumentId } } });

  it("is Amulet, a configured token's id, or other, never a value the caller chose", () => {
    expect(settleInstrumentLabel(of(META.instrumentId), registries)).toBe("Amulet");
    expect(settleInstrumentLabel(of({ admin: USDXLR, id: "anything" }), registries, { [USDXLR]: { id: "USDXLR" } })).toBe("USDXLR");
    expect(settleInstrumentLabel(of({ admin: USDXLR, id: "USDXLR" }), registries)).toBe("excellar-issuer");
    expect(settleInstrumentLabel(of({ admin: "someone::1220", id: "FREE_TEXT" }), registries)).toBe("other");
    expect(settleInstrumentLabel(of({ admin: "constructor", id: "x" }), registries)).toBe("other");
    expect(settleInstrumentLabel(of({ admin: USDXLR, id: "Amulet" }), registries, { [USDXLR]: { id: "USDXLR" } })).toBe("USDXLR");
    expect(settleInstrumentLabel(null)).toBe("other");
    expect(settleInstrumentLabel({ paymentRequirements: "junk" })).toBe("other");
  });

  it("labels each settle outcome; a sum by result counts the same as before", async () => {
    const metrics = createMetrics({ collectDefault: false });
    const h = harness({ metrics });
    expect((await settleOnce(h.svc)).json.success).toBe(true);
    const app = Fastify();
    await registerSettleRoute(app, h.svc);
    await app.inject({ method: "POST", url: "/settle", payload: { junk: true } });
    await app.close();
    const text = await metrics.registry.metrics();
    expect(text).toContain('x402_facilitator_settle_total{result="ok",instrument="Amulet"} 1');
    expect(text).toContain('x402_facilitator_settle_total{result="validation_failed",instrument="other"} 1');
  });

  it("does not leak between requests in flight together", async () => {
    const metrics = createMetrics({ collectDefault: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ metrics }, async () => {
      await gate;
      return settled;
    });
    const app = Fastify();
    await registerSettleRoute(app, h.svc);
    const slow = app.inject({ method: "POST", url: "/settle", payload: body() });
    await vi.waitFor(() => expect(h.executes()).toBe(1));
    await app.inject({ method: "POST", url: "/settle", payload: { junk: true } });
    release();
    expect((await slow).json()).toMatchObject({ success: true });
    await app.close();
    const text = await metrics.registry.metrics();
    expect(text).toContain('x402_facilitator_settle_total{result="ok",instrument="Amulet"} 1');
    expect(text).toContain('x402_facilitator_settle_total{result="validation_failed",instrument="other"} 1');
  });
});
