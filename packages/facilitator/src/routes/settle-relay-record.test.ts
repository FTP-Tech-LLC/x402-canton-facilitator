/**
 * /settle and the relay's /v1/wallet/submit/execute on the same signed bytes
 * and the same settle record, on real MainNet bytes: neither answers "nothing
 * moved" for bytes the other committed or is still submitting, and bytes
 * /settle declared dead are never submitted by the relay.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FacilitatorRequest } from "@ftptech/x402-canton-core";
import { encodeInlinePaymentPayload, decodePrepared } from "@ftptech/x402-canton-core";
import { CantonError, inspectPreparedTransaction, recomputeHash } from "@ftptech/x402-canton-ledger";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { registerSettleRoute, type SettleRouteServices } from "./settle.js";
import { registerWalletRoutes, type WalletRelayServices } from "./wallet.js";
import { createInMemoryInlineSettleStore, type InlineSettleStore } from "../db/inline-settle-store.js";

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
const SIGNATURE = Buffer.alloc(64, 7).toString("base64");
const TIMED_OUT =
  "MEDIATOR_SAYS_TX_TIMED_OUT(2,0): Rejected transaction as the mediator did not receive sufficient confirmations within the expected timeframe.";
let HASH = "";
let T0 = 0;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_DER = publicKey.export({ type: "spki", format: "der" });
const SIGNER = inspectPreparedTransaction(RAW.toString("base64")).actAs[0]!;

beforeAll(async () => {
  HASH = Buffer.from(await recomputeHash(RAW.toString("base64")), "base64").toString("hex");
  T0 = Number((decodePrepared(RAW.toString("base64")).preparationTime ?? 0n) / 1000n) + 1000;
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

function settleBody(): FacilitatorRequest {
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

const relayBody = () => ({
  preparedTransaction: RAW.toString("base64"),
  hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
  partySignatures: {
    signatures: [
      {
        party: SIGNER,
        signatures: [
          {
            format: "SIGNATURE_FORMAT_CONCAT",
            signature: cryptoSign(null, Buffer.from(HASH, "hex"), privateKey).toString("base64"),
            signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
            signedBy: "test-key",
          },
        ],
      },
    ],
  },
});

/** Both routes on one app, one record store, production modes (spec, enforce). */
async function facilitator(opts: {
  settleExecute?: () => Promise<unknown>;
  relayExecute?: () => Promise<unknown>;
}) {
  const store: InlineSettleStore = createInMemoryInlineSettleStore();
  let settleRelays = 0;
  const settleSvc = {
    network: "canton:mainnet",
    facilitatorParty: FACILITATOR,
    tfEnabled: true,
    settleDispatchMark: "enforce",
    settleAnswers: "spec",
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
      execute: async () => {
        settleRelays++;
        return (opts.settleExecute ?? (async () => ({ updateId: "u-settle", transferred: true, confirmInconclusive: false })))();
      },
    },
    inlineSettles: store,
  } as unknown as SettleRouteServices;
  const client = {
    interactiveSubmissionExecute: vi.fn(opts.relayExecute ?? (async () => ({ updateId: "u-relay" }))),
    getLedgerEnd: vi.fn().mockResolvedValue({ offset: 100 }),
    pollCompletionUpdateId: vi.fn().mockResolvedValue("u-polled"),
  };
  const walletSvc = {
    client,
    facilitatorParty: FACILITATOR,
    synchronizerId: "global-domain::12201",
    userId: "facilitator@clients",
    scanUrl: "http://scan.test",
    enableAgentWallet: true,
    walletSubmitChoices: ["TransferFactory_Transfer"],
    agentWalletApiKey: undefined,
    inlineSettles: store,
    settleDispatchMark: "enforce",
    signerKeys: async () => [PUBLIC_DER],
  } as unknown as WalletRelayServices;
  const app = Fastify();
  await registerSettleRoute(app, settleSvc);
  await registerWalletRoutes(app, walletSvc);
  return {
    store,
    client,
    settleRelays: () => settleRelays,
    settle: async () => {
      const r = await app.inject({ method: "POST", url: "/settle", payload: settleBody() });
      return { status: r.statusCode, json: r.json() as Record<string, unknown> };
    },
    relay: () => app.inject({ method: "POST", url: "/v1/wallet/submit/execute", payload: relayBody() }),
    close: () => app.close(),
  };
}

describe("/settle and the relay keep one record per signed transaction", () => {
  it("bytes the relay committed are answered by /settle with that commit, never relayed or called nothing moved", async () => {
    const f = await facilitator({});
    expect((await f.relay()).json()).toEqual({ updateId: "u-relay" });
    const s = await f.settle();
    expect(s.json).toMatchObject({
      success: false,
      errorReason: "invalid_exact_canton_payment_already_settled",
      transaction: "u-relay",
    });
    expect(f.settleRelays()).toBe(0);
    await f.close();
  });

  it("while the relay's copy is still in flight, /settle does not relay and does not say nothing moved", async () => {
    let finish: (v: unknown) => void = () => undefined;
    const f = await facilitator({ relayExecute: () => new Promise((r) => (finish = r)) });
    const inFlight = f.relay();
    for (let i = 0; i < 100 && (await f.store.getRecord(HASH))?.state !== "dispatched"; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect((await f.store.getRecord(HASH))?.state).toBe("dispatched");
    const s = await f.settle();
    expect(f.settleRelays()).toBe(0);
    expect(s.json.success).not.toBe(true);
    expect(s.json.errorReason).not.toBe("invalid_exact_canton_input_contention");
    expect(s.json.errorReason).not.toBe("invalid_exact_canton_insufficient_balance");
    finish({ updateId: "u-late" });
    expect((await inFlight).json()).toEqual({ updateId: "u-late" });
    expect((await f.settle()).json.transaction).toBe("u-late");
    expect(f.settleRelays()).toBe(0);
    await f.close();
  });

  it("bytes /settle declared dead after a mediator timeout are never submitted by the relay", async () => {
    const f = await facilitator({
      settleExecute: async () => {
        throw Object.defineProperty(
          new CantonError(`interactive submission rejected: ${TIMED_OUT}`, "SUBMISSION_FAILED"),
          "completionStatus",
          { value: { code: 10, message: TIMED_OUT } }
        );
      },
    });
    const s = await f.settle();
    expect(s.json).toMatchObject({ success: false, errorReason: "invalid_exact_canton_input_contention" });
    expect(await f.store.getRecord(HASH)).toEqual({
      state: "rejected",
      errorReason: "invalid_exact_canton_input_contention",
    });
    const r = await f.relay();
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("transaction_refused");
    expect(f.client.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await f.close();
  });

  it("while /settle's submission is in flight, the relay does not submit a copy", async () => {
    let finish: (v: unknown) => void = () => undefined;
    const f = await facilitator({ settleExecute: () => new Promise((r) => (finish = r)) });
    const settling = f.settle();
    for (let i = 0; i < 100 && (await f.store.getRecord(HASH))?.state !== "dispatched"; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect((await f.store.getRecord(HASH))?.state).toBe("dispatched");
    const r = await f.relay();
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("submission_outcome_unknown");
    expect(f.client.interactiveSubmissionExecute).not.toHaveBeenCalled();
    finish({ updateId: "u-settle", transferred: true, confirmInconclusive: false });
    expect((await settling).json).toMatchObject({ success: true, transaction: "u-settle" });
    expect((await f.relay()).json()).toEqual({ updateId: "u-settle" });
    expect(f.client.interactiveSubmissionExecute).not.toHaveBeenCalled();
    await f.close();
  });
});
