import { CantonError, inspectPreparedTransaction, MAX_HASHED_STEPS } from "@ftptech/x402-canton-ledger";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { registerWalletRoutes, relaySettleKey, type WalletRelayServices } from "./wallet.js";
import { createInMemoryInlineSettleStore, type InlineSettleStore } from "../db/inline-settle-store.js";
import { mutated } from "../../../ledger/src/_graph-fixture.js";

const FIXTURES = fileURLToPath(new URL("../../../agent-wallet/src/__fixtures__/", import.meta.url));
const B64 = readFileSync(FIXTURES + "mainnet-transfer-preapproval-0.1.21.b64", "utf8").trim();
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_DER = publicKey.export({ type: "spki", format: "der" });
/** One signature by `party` over the hash the relay computes for `b64`. */
async function signed(b64: string, party?: string) {
  const inspection = inspectPreparedTransaction(b64);
  const hash = await inspection.signedHashHex(MAX_HASHED_STEPS);
  const signer = party ?? inspection.actAs[0]!;
  return {
    signatures: [
      {
        party: signer,
        signatures: [
          {
            format: "SIGNATURE_FORMAT_CONCAT",
            signature: cryptoSign(null, Buffer.from(hash, "hex"), privateKey).toString("base64"),
            signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
            signedBy: "test-key",
          },
        ],
      },
    ],
  };
}
const PARTY = inspectPreparedTransaction(B64).actAs[0]!;
const EXECUTE = {
  preparedTransaction: B64,
  hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
  partySignatures: await signed(B64),
};

function client(over: Record<string, unknown> = {}) {
  return {
    interactiveSubmissionExecute: vi.fn().mockResolvedValue({ updateId: "u1" }),
    getLedgerEnd: vi.fn().mockResolvedValue({ offset: 100 }),
    pollCompletionUpdateId: vi.fn().mockResolvedValue("u-polled"),
    ...over,
  };
}

async function relay(
  store: InlineSettleStore,
  mode: "off" | "observe" | "enforce",
  c = client(),
  extra: Partial<WalletRelayServices> = {}
) {
  const s = {
    client: c,
    facilitatorParty: "facilitator::1220fac",
    synchronizerId: "global-domain::12201",
    userId: "facilitator@clients",
    scanUrl: "http://scan.test",
    enableAgentWallet: true,
    walletSubmitChoices: ["TransferFactory_Transfer"],
    agentWalletApiKey: undefined,
    inlineSettles: store,
    settleDispatchMark: mode,
    signerKeys: async () => [PUBLIC_DER],
    ...extra,
  } as unknown as WalletRelayServices;
  const app = Fastify();
  await registerWalletRoutes(app, s);
  const post = (payload: unknown = EXECUTE) =>
    app.inject({ method: "POST", url: "/v1/wallet/submit/execute", payload: payload as object });
  return { app, c, post };
}

async function key(): Promise<string> {
  const k = await relaySettleKey(B64);
  if (k.kind !== "key") throw new Error("fixture must hash within the payment budget");
  return k.key;
}
const SELF_PREAPPROVAL = readFileSync(FIXTURES + "mainnet-self-preapproval-create.b64", "utf8").trim();

describe("submit/execute shares the settle record with /settle", () => {
  it("keys a transfer by the hash of its signed content, and nothing else", async () => {
    expect(await key()).toMatch(/^[0-9a-f]{64}$/);
    expect(await relaySettleKey(SELF_PREAPPROVAL)).toEqual({ kind: "none" });
    expect(await relaySettleKey("pt")).toEqual({ kind: "unreadable" });
  });

  for (const mode of ["off", "observe", "enforce"] as const) {
    it(`refuses bytes /settle refused for good, and submits nothing (${mode})`, async () => {
      const store = createInMemoryInlineSettleStore();
      const k = await key();
      await store.recordDispatched(k, { submissionId: "s-settle" });
      expect(await store.recordRejected(k, "s-settle", "invalid_exact_canton_input_contention")).toBe(true);
      const { app, c, post } = await relay(store, mode);
      const ends = c.getLedgerEnd.mock.calls.length;
      const r = await post();
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe("transaction_refused");
      expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
      expect(c.getLedgerEnd.mock.calls.length).toBe(ends);
      expect(await store.getRecord(k)).toEqual({ state: "rejected", errorReason: "invalid_exact_canton_input_contention" });
      await app.close();
    });
  }

  it("answers bytes that already settled with their updateId", async () => {
    const store = createInMemoryInlineSettleStore();
    await store.recordSettled(await key(), "u-recorded");
    const { app, c, post } = await relay(store, "enforce");
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ updateId: "u-recorded" });
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("under enforce, does not submit bytes already in flight, and does not expose their submission", async () => {
    const store = createInMemoryInlineSettleStore();
    const k = await key();
    await store.recordDispatched(k, { submissionId: "s-settle-secret", beginExclusive: 7 });
    const { app, c, post } = await relay(store, "enforce");
    const r = await post();
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("submission_outcome_unknown");
    expect(r.body).not.toContain("s-settle-secret");
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    expect(await store.getRecord(k)).toEqual({ state: "dispatched", submissionId: "s-settle-secret", beginExclusive: 7 });
    await app.close();
  });

  it("under observe, submits bytes already in flight as before", async () => {
    const store = createInMemoryInlineSettleStore();
    await store.recordDispatched(await key(), { submissionId: "s-other" });
    const { app, c, post } = await relay(store, "observe");
    const r = await post();
    expect(r.statusCode).toBe(200);
    expect(c.interactiveSubmissionExecute).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("an unreadable record refuses under enforce and submits under off", async () => {
    const broken = createInMemoryInlineSettleStore();
    broken.getRecord = vi.fn().mockRejectedValue(new Error("db down"));
    const enforced = await relay(broken, "enforce");
    const r = await enforced.post();
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toBe("settle_store_unavailable");
    expect(enforced.c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await enforced.app.close();

    const off = await relay(broken, "off");
    expect((await off.post()).statusCode).toBe(200);
    expect(off.c.interactiveSubmissionExecute).toHaveBeenCalledTimes(1);
    await off.app.close();
  });

  it("marks before submitting, with the offset and participant /settle needs to resolve it, then records the commit", async () => {
    const store = createInMemoryInlineSettleStore();
    const k = await key();
    const mark = vi.spyOn(store, "recordDispatched");
    const c = client();
    const router = {
      forParty: vi.fn().mockResolvedValue({ client: c, userId: "facilitator@clients", id: "https://p2.test" }),
      hosts: vi.fn().mockResolvedValue(true),
    };
    const { app, post } = await relay(store, "enforce", c, { router } as Partial<WalletRelayServices>);
    const r = await post({ ...EXECUTE, submissionId: "s-relay" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ updateId: "u1" });
    expect(mark).toHaveBeenCalledWith(k, {
      submissionId: expect.stringMatching(/^relay-[0-9a-f-]{36}$/),
      beginExclusive: 100,
      participant: "https://p2.test",
    });
    const sent = c.interactiveSubmissionExecute.mock.calls[0]![0] as { submissionId: string };
    expect(sent.submissionId).not.toBe("s-relay");
    expect(sent.submissionId).toBe(mark.mock.calls[0]![1]!.submissionId);
    expect(mark.mock.invocationCallOrder[0]).toBeLessThan(c.interactiveSubmissionExecute.mock.invocationCallOrder[0]!);
    expect(await store.getRecord(k)).toEqual({ state: "settled", updateId: "u1" });
    await app.close();
  });

  it("records a polled commit too", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({ interactiveSubmissionExecute: vi.fn().mockResolvedValue({}) });
    const { app, post } = await relay(store, "enforce", c);
    const r = await post();
    expect(r.json()).toEqual({ updateId: "u-polled" });
    expect(await store.getRecord(await key())).toEqual({ state: "settled", updateId: "u-polled" });
    await app.close();
  });

  it("drops its mark when the participant refuses the submission", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({
      interactiveSubmissionExecute: vi.fn().mockRejectedValue(new CantonError("bad signature", "HTTP_ERROR", 400, "{}")),
    });
    const { app, post } = await relay(store, "enforce", c);
    await post();
    expect(await store.getRecord(await key())).toBeNull();
    await app.close();
  });

  it("drops its mark when nothing was sent", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({
      interactiveSubmissionExecute: vi.fn().mockRejectedValue(new CantonError("not sent", "NOT_SENT")),
    });
    const { app, post } = await relay(store, "enforce", c);
    await post();
    expect(await store.getRecord(await key())).toBeNull();
    await app.close();
  });

  it("keeps its mark when the participant says the submission is already in flight", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({
      interactiveSubmissionExecute: vi
        .fn()
        .mockRejectedValue(new CantonError("conflict", "HTTP_ERROR", 409, "SUBMISSION_ALREADY_IN_FLIGHT")),
    });
    const { app, post } = await relay(store, "enforce", c);
    await post({ ...EXECUTE, submissionId: "s-relay" });
    expect(await store.getRecord(await key())).toEqual({
      state: "dispatched",
      submissionId: expect.stringMatching(/^relay-/),
      beginExclusive: 100,
    });
    await app.close();
  });

  it("drops its mark when the completion says the submission failed", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({
      interactiveSubmissionExecute: vi.fn().mockResolvedValue({}),
      pollCompletionUpdateId: vi.fn().mockRejectedValue(new CantonError("rejected", "SUBMISSION_FAILED")),
    });
    const { app, post } = await relay(store, "enforce", c);
    await post();
    expect(await store.getRecord(await key())).toBeNull();
    await app.close();
  });

  it("keeps its mark when the outcome is unknown, so /settle resolves it instead of relaying", async () => {
    const store = createInMemoryInlineSettleStore();
    const c = client({
      interactiveSubmissionExecute: vi.fn().mockResolvedValue({}),
      pollCompletionUpdateId: vi.fn().mockRejectedValue(new CantonError("no completion", "INVALID_RESPONSE")),
    });
    const { app, post } = await relay(store, "enforce", c);
    const r = await post({ ...EXECUTE, submissionId: "s-relay" });
    expect(r.statusCode).toBe(503);
    expect(await store.getRecord(await key())).toEqual({
      state: "dispatched",
      submissionId: expect.stringMatching(/^relay-/),
      beginExclusive: 100,
    });
    await app.close();
  });

  it("refuses under enforce when its mark cannot be written, and submits nothing", async () => {
    const store = createInMemoryInlineSettleStore();
    store.recordDispatched = vi.fn().mockResolvedValue("unrecorded");
    const { app, c, post } = await relay(store, "enforce");
    const r = await post();
    expect(r.statusCode).toBe(429);
    expect(r.json().error).toBe("settle_store_unavailable");
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses under enforce when a concurrent submitter marked the bytes first", async () => {
    const store = createInMemoryInlineSettleStore();
    store.recordDispatched = vi.fn().mockResolvedValue(false);
    const { app, c, post } = await relay(store, "enforce");
    const r = await post();
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("submission_outcome_unknown");
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("writes no mark when off, and leaves bytes it cannot hash alone", async () => {
    const store = createInMemoryInlineSettleStore();
    const mark = vi.spyOn(store, "recordDispatched");
    const read = vi.spyOn(store, "getRecord");
    const off = await relay(store, "off");
    expect((await off.post()).statusCode).toBe(200);
    expect(mark).not.toHaveBeenCalled();
    await off.app.close();

    read.mockClear();
    const enforced = await relay(store, "enforce");
    const r = await enforced.post({ preparedTransaction: "pt", partySignatures: {} });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("transaction_unreadable");
    expect(enforced.c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await enforced.app.close();

    const off2 = await relay(store, "off");
    expect((await off2.post({ preparedTransaction: "pt", partySignatures: {} })).statusCode).toBe(200);
    expect(read).not.toHaveBeenCalled();
    await off2.app.close();
  });

  it("keeps non-transfers off the record: no read, no mark, even under enforce", async () => {
    const store = createInMemoryInlineSettleStore();
    const read = vi.spyOn(store, "getRecord");
    const mark = vi.spyOn(store, "recordDispatched");
    const { app, c, post } = await relay(store, "enforce");
    const r = await post({ ...EXECUTE, preparedTransaction: SELF_PREAPPROVAL });
    expect(r.statusCode).toBe(200);
    expect(c.interactiveSubmissionExecute).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    await app.close();
  });

  async function tombstoned() {
    const store = createInMemoryInlineSettleStore();
    const k = await key();
    await store.recordDispatched(k, { submissionId: "s-settle" });
    await store.recordRejected(k, "s-settle", "invalid_exact_canton_input_contention");
    return store;
  }

  it("finds the tombstone through URL-safe base64", async () => {
    const { app, c, post } = await relay(await tombstoned(), "enforce");
    const urlSafe = B64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(urlSafe).not.toBe(B64);
    const r = await post({ ...EXECUTE, preparedTransaction: urlSafe });
    expect(r.statusCode).toBe(409);
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("finds the tombstone through unsigned padding", async () => {
    const { app, c, post } = await relay(await tombstoned(), "enforce");
    const padded = mutated((p) => {
      p.metadata!.globalKeyMapping.push({ key: { packageName: ".".repeat(20_000), hash: new Uint8Array() } } as never);
    });
    const r = await post({ ...EXECUTE, preparedTransaction: padded });
    expect(r.statusCode).toBe(409);
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses non-base64 and sends the participant only known fields, in standard base64", async () => {
    const store = createInMemoryInlineSettleStore();
    const { app, c, post } = await relay(store, "enforce");
    expect((await post({ ...EXECUTE, preparedTransaction: "not base64!" })).statusCode).toBe(400);
    const urlSafe = B64.replace(/\+/g, "-").replace(/\//g, "_");
    await post({ ...EXECUTE, preparedTransaction: urlSafe, userId: "someone-else", prepared_transaction: "x", submissionId: "s1" });
    const sent = c.interactiveSubmissionExecute.mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["hashingSchemeVersion", "partySignatures", "preparedTransaction", "submissionId"]);
    expect(sent.preparedTransaction).toBe(B64);
    await app.close();
  });

  it("under enforce, refuses a transfer whose signer it cannot name", async () => {
    const store = createInMemoryInlineSettleStore();
    const { app, c, post } = await relay(store, "enforce");
    const r = await post({ ...EXECUTE, partySignatures: { signatures: [{ party: "not a party", signatures: [] }] } });
    expect(r.statusCode).toBe(400);
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps its mark on a duplicate, from the execute or from the completion", async () => {
    for (const c of [
      client({
        interactiveSubmissionExecute: vi
          .fn()
          .mockRejectedValue(new CantonError("conflict", "HTTP_ERROR", 409, "DUPLICATE_COMMAND(10,0): already processed")),
      }),
      client({
        interactiveSubmissionExecute: vi.fn().mockResolvedValue({}),
        pollCompletionUpdateId: vi
          .fn()
          .mockRejectedValue(new CantonError("interactive submission rejected: DUPLICATE_COMMAND(10,0)", "SUBMISSION_FAILED")),
      }),
    ]) {
      const store = createInMemoryInlineSettleStore();
      const { app, post } = await relay(store, "enforce", c);
      await post({ ...EXECUTE, submissionId: "s-relay" });
      expect((await store.getRecord(await key()))?.state).toBe("dispatched");
      await app.close();
    }
  });
});

describe("preapproval/self/commit commits a self-preapproval only", () => {
  const USDCX_SELF_PREAPPROVAL = readFileSync(FIXTURES + "mainnet-usdcx-self-preapproval-create.b64", "utf8").trim();
  async function commit(preparedTransaction: string, sigs?: unknown) {
    const executeSelfPreapproval = vi.fn().mockResolvedValue({ updateId: "u-pre" });
    const { app } = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
      selfPreapproval: { executeSelfPreapproval } as never,
    });
    const party = inspectPreparedTransaction(preparedTransaction.replace(/-/g, "+").replace(/_/g, "/")).actAs[0] ?? PARTY;
    const r = await app.inject({
      method: "POST",
      url: "/v1/wallet/preapproval/self/commit",
      payload: {
        party,
        preparedTransaction,
        partySignatures: sigs ?? (await signed(preparedTransaction.replace(/-/g, "+").replace(/_/g, "/"), party)),
      },
    });
    await app.close();
    return { r, executeSelfPreapproval };
  }

  it("refuses a payment's bytes, and submits nothing", async () => {
    const { r, executeSelfPreapproval } = await commit(B64);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("not_a_self_preapproval");
    expect(executeSelfPreapproval).not.toHaveBeenCalled();
  });

  it("commits the Amulet and the registry self-preapproval, in standard base64", async () => {
    for (const fixture of [SELF_PREAPPROVAL, USDCX_SELF_PREAPPROVAL]) {
      const { r, executeSelfPreapproval } = await commit(fixture.replace(/\+/g, "-").replace(/\//g, "_"));
      expect(r.statusCode).toBe(200);
      expect(executeSelfPreapproval).toHaveBeenCalledWith(expect.objectContaining({ preparedTransaction: fixture }));
    }
  });
});


describe("the relay binds the record to the payer's signature", () => {
  async function tombstoned() {
    const store = createInMemoryInlineSettleStore();
    const k = await key();
    await store.recordDispatched(k, { submissionId: "s-settle" });
    await store.recordRejected(k, "s-settle", "invalid_exact_canton_input_contention");
    return store;
  }

  it("refuses re-encodings it reads as another transaction: reordered inputs, an upper-case uuid", async () => {
    const variants = [
      mutated((p) => p.metadata!.inputContracts.reverse()),
      mutated((p) => {
        p.metadata!.transactionUuid = p.metadata!.transactionUuid.toUpperCase();
      }),
    ];
    for (const preparedTransaction of variants) {
      expect(preparedTransaction).not.toBe(B64);
      const { app, c, post } = await relay(await tombstoned(), "enforce");
      const r = await post({ ...EXECUTE, preparedTransaction });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("signature_mismatch");
      expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
      await app.close();
    }
  });

  it("refuses a node id that is not a plain decimal", async () => {
    const aliased = mutated((p) => {
      const t = p.transaction!;
      const node = t.nodes.find((n) => n.nodeId === "3")!;
      node.nodeId = "03";
      for (const n of t.nodes) {
        const v = n.versionedNode;
        if (v.oneofKind === "v1" && v.v1.nodeType.oneofKind === "exercise") {
          v.v1.nodeType.exercise.children = v.v1.nodeType.exercise.children.map((c) => (c === "3" ? "03" : c));
        }
      }
    });
    const { app, c, post } = await relay(createInMemoryInlineSettleStore(), "enforce");
    const r = await post({ ...EXECUTE, preparedTransaction: aliased });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("transaction_unreadable");
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a signature over another hash, a second signature, another scheme; submits under off", async () => {
    const other = await signed(SELF_PREAPPROVAL, PARTY);
    const twice = { signatures: [...EXECUTE.partySignatures.signatures, ...EXECUTE.partySignatures.signatures] };
    for (const body of [
      { ...EXECUTE, partySignatures: other },
      { ...EXECUTE, partySignatures: twice },
      { ...EXECUTE, hashingSchemeVersion: "HASHING_SCHEME_VERSION_V1" },
    ]) {
      const { app, c, post } = await relay(createInMemoryInlineSettleStore(), "enforce");
      const r = await post(body);
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("signature_mismatch");
      expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
      await app.close();
    }
    const off = await relay(createInMemoryInlineSettleStore(), "off");
    expect((await off.post({ ...EXECUTE, partySignatures: other })).statusCode).toBe(200);
    await off.app.close();
  });

  it("answers 429 when the reader is out, 400 when the party has no key, and submits nothing", async () => {
    for (const [reason, status] of [["unavailable", 429], ["no_key", 400], ["reader_error", 400]] as const) {
      const { app, c, post } = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
        signerKeys: async () => {
          throw Object.assign(new Error("lookup failed"), { reason });
        },
      });
      const r = await post();
      expect(r.statusCode).toBe(status);
      expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
      await app.close();
    }
  });

  it("remembers the keys that verified, for a reader outage", async () => {
    const remember = vi.fn();
    const { app, post } = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
      rememberSignerKeys: remember,
    });
    expect((await post()).statusCode).toBe(200);
    expect(remember).toHaveBeenCalledWith(PARTY, [PUBLIC_DER]);
    await app.close();
  });

  it("gives an unknown outcome of a recorded transfer without its submission id", async () => {
    const c = client({
      interactiveSubmissionExecute: vi.fn().mockResolvedValue({}),
      pollCompletionUpdateId: vi.fn().mockRejectedValue(new CantonError("no completion", "INVALID_RESPONSE")),
    });
    const { app, post } = await relay(createInMemoryInlineSettleStore(), "enforce", c);
    const r = await post({ ...EXECUTE, submissionId: "s-mine" });
    expect(r.statusCode).toBe(503);
    expect(r.json().submissionId).toBeUndefined();
    expect(r.body).not.toContain("relay-");
    await app.close();
  });

  it("keeps the caller's submission id for bytes it does not record", async () => {
    const { app, c, post } = await relay(createInMemoryInlineSettleStore(), "enforce");
    await post({ ...EXECUTE, preparedTransaction: SELF_PREAPPROVAL, submissionId: "s-mine" });
    expect((c.interactiveSubmissionExecute.mock.calls[0]![0] as { submissionId: string }).submissionId).toBe("s-mine");
    await app.close();
  });

  it("a refusal that cost a decode and a hash keeps its submission slot; an outage gives it back", async () => {
    const other = await signed(SELF_PREAPPROVAL, PARTY);
    // A global of 4 leaves one network one submission a minute.
    const spent = await relay(createInMemoryInlineSettleStore(), "enforce", client(), { submitRateMaxGlobal: 4 } as never);
    expect((await spent.post({ ...EXECUTE, partySignatures: other })).statusCode).toBe(400);
    expect((await spent.post()).statusCode).toBe(429);
    expect(spent.c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await spent.app.close();

    let down = true;
    const back = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
      submitRateMaxGlobal: 4,
      signerKeys: async () => {
        if (down) throw Object.assign(new Error("reader down"), { reason: "unavailable" });
        return [PUBLIC_DER];
      },
    } as never);
    expect((await back.post()).statusCode).toBe(429);
    down = false;
    expect((await back.post()).statusCode).toBe(200);
    await back.app.close();
  });

  it("a refusal keeps the caller's own slot but gives the shared minute back", async () => {
    // Production shares: a global of 150, 15 for callers without a key, 5 per network.
    const executeSelfPreapproval = vi.fn().mockResolvedValue({ updateId: "u-pre" });
    const { app, c } = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
      submitRateMaxGlobal: 150,
      submitRateMaxAnonymous: 15,
      selfPreapproval: { executeSelfPreapproval } as never,
    } as never);
    const other = await signed(SELF_PREAPPROVAL, PARTY);
    const send = (url: string, remoteAddress: string, payload: unknown) =>
      app.inject({ method: "POST", url, remoteAddress, payload: payload as object });
    const exec = (remoteAddress: string, payload: unknown = EXECUTE) =>
      send("/v1/wallet/submit/execute", remoteAddress, payload);
    for (let i = 0; i < 5; i++) {
      const mismatch = await exec("198.51.100.1", { ...EXECUTE, partySignatures: other });
      expect(mismatch.json().error).toBe("signature_mismatch");
      const unreadable = await exec("198.51.100.2", { ...EXECUTE, preparedTransaction: "AAAA" });
      expect(unreadable.json().error).toBe("transaction_unreadable");
      const notSelf = await send("/v1/wallet/preapproval/self/commit", "198.51.100.3", {
        party: PARTY,
        preparedTransaction: B64,
        partySignatures: EXECUTE.partySignatures,
      });
      expect(notSelf.json().error).toBe("not_a_self_preapproval");
    }
    // Each network paid its own share for its refusals...
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      expect((await exec(ip)).statusCode).toBe(429);
    }
    // ...and the minute every caller without a key shares is still there.
    expect((await exec("198.51.100.4")).statusCode).toBe(200);
    expect(c.interactiveSubmissionExecute).toHaveBeenCalledTimes(1);
    expect(executeSelfPreapproval).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a body over the route's limit", async () => {
    const { app, c, post } = await relay(createInMemoryInlineSettleStore(), "enforce");
    const r = await post({ ...EXECUTE, preparedTransaction: "A".repeat(4 * 1024 * 1024 + 8) });
    expect(r.statusCode).toBe(413);
    expect(c.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await app.close();
  });

  it("self/commit refuses a self-preapproval signed over another hash", async () => {
    const executeSelfPreapproval = vi.fn().mockResolvedValue({ updateId: "u-pre" });
    const party = inspectPreparedTransaction(SELF_PREAPPROVAL).actAs[0]!;
    const { app } = await relay(createInMemoryInlineSettleStore(), "enforce", client(), {
      selfPreapproval: { executeSelfPreapproval } as never,
    });
    const r = await app.inject({
      method: "POST",
      url: "/v1/wallet/preapproval/self/commit",
      payload: { party, preparedTransaction: SELF_PREAPPROVAL, partySignatures: await signed(B64, party) },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("signature_mismatch");
    expect(executeSelfPreapproval).not.toHaveBeenCalled();
    await app.close();
  });
});
