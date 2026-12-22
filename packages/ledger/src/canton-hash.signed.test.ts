import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  inspectPreparedTransaction,
  recomputeHash,
  MAX_HASHED_STEPS,
  PreparedTransactionBudgetError,
  PreparedTransactionGraphError,
} from "./canton-hash.js";
import { REAL_PREPARED_B64, addSpareNodes, mutated } from "./_graph-fixture.js";

const FIXTURES = fileURLToPath(new URL("../../agent-wallet/src/__fixtures__/", import.meta.url));
const ALL = readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".b64"))
  .map((f) => [f, readFileSync(FIXTURES + f, "utf8").trim()] as const);
const PAYMENT_BUDGET = 10_000;

const hex = (b64: string) => Buffer.from(b64, "base64").toString("hex");

describe("inspectPreparedTransaction", () => {
  it("hashes every MainNet fixture exactly as recomputeHash does", async () => {
    expect(ALL.length).toBeGreaterThan(20);
    for (const [, b64] of ALL) {
      expect(await inspectPreparedTransaction(b64).signedHashHex(MAX_HASHED_STEPS)).toBe(hex(await recomputeHash(b64)));
    }
  });

  it("names the roots", () => {
    expect(inspectPreparedTransaction(REAL_PREPARED_B64).roots).toEqual([
      {
        kind: "exercise",
        choiceId: "TransferFactory_Transfer",
        templateModule: "Splice.ExternalPartyAmuletRules",
        templateEntity: "ExternalPartyAmuletRules",
      },
    ]);
    const usdcx = ALL.find(([f]) => f === "mainnet-usdcx-self-preapproval-create.b64")![1];
    expect(inspectPreparedTransaction(usdcx).roots).toEqual([
      {
        kind: "create",
        templateModule: "Utility.Registry.App.V0.Model.TransferPreapproval",
        templateEntity: "TransferPreapproval",
      },
    ]);
  });

  it("gives padded unsigned parts the same key and the same budget", async () => {
    const original = hex(await recomputeHash(REAL_PREPARED_B64));
    const padded = mutated((p) => {
      p.metadata!.globalKeyMapping.push({
        key: { packageName: ".".repeat(20_000), hash: new Uint8Array() },
      } as never);
      for (const c of p.metadata!.inputContracts) c.eventBlob = new Uint8Array(4096).fill(7);
      addSpareNodes(p, 50);
      p.transaction!.nodeSeeds.push({ nodeId: 950, seed: new Uint8Array(32).fill(1) });
    });
    await expect(recomputeHash(padded, { maxSteps: PAYMENT_BUDGET })).rejects.toBeInstanceOf(PreparedTransactionBudgetError);
    expect(await inspectPreparedTransaction(padded).signedHashHex(PAYMENT_BUDGET)).toBe(original);
  });

  it("refuses a node id given twice, before anything reads the roots", () => {
    const twice = mutated((p) => {
      const first = p.transaction!.nodes[0]!;
      p.transaction!.nodes.push(structuredClone(first));
    });
    expect(() => inspectPreparedTransaction(twice)).toThrow(PreparedTransactionGraphError);
  });

  it("refuses a seed given twice for a hashed node", async () => {
    const twice = mutated((p) => {
      const seed = p.transaction!.nodeSeeds[0]!;
      p.transaction!.nodeSeeds.unshift({ nodeId: seed.nodeId, seed: new Uint8Array(32).fill(9) });
    });
    await expect(inspectPreparedTransaction(twice).signedHashHex(PAYMENT_BUDGET)).rejects.toBeInstanceOf(
      PreparedTransactionGraphError
    );
  });

  it("still refuses signed content over the budget", async () => {
    await expect(inspectPreparedTransaction(REAL_PREPARED_B64).signedHashHex(100)).rejects.toBeInstanceOf(
      PreparedTransactionBudgetError
    );
  });

  it("refuses a node id that is not a plain decimal, wherever it is named", () => {
    for (const id of ["03", "+3", " 3"]) {
      const aliased = mutated((p) => {
        const t = p.transaction!;
        t.nodes.find((n) => n.nodeId === "3")!.nodeId = id;
        for (const n of t.nodes) {
          const v = n.versionedNode;
          if (v.oneofKind === "v1" && v.v1.nodeType.oneofKind === "exercise") {
            v.v1.nodeType.exercise.children = v.v1.nodeType.exercise.children.map((c) => (c === "3" ? id : c));
          }
        }
      });
      expect(() => inspectPreparedTransaction(aliased)).toThrow(PreparedTransactionGraphError);
    }
  });

  it("reads the submitting parties as signed", () => {
    const { actAs } = inspectPreparedTransaction(REAL_PREPARED_B64);
    expect(actAs).toHaveLength(1);
    expect(actAs[0]).toMatch(/::1220[0-9a-f]{64}$/);
  });

  it("throws on bytes that do not decode", () => {
    expect(() => inspectPreparedTransaction("not-a-transaction")).toThrow();
  });
});
