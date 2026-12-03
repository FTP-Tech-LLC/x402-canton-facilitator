import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { COVALIDATED_HOSTING_UIDS, covalidationCapability } from "./covalidation-pinned.js";

const WALLET_COPY = join(dirname(fileURLToPath(import.meta.url)), "../../agent-wallet/src/covalidators.ts");

describe("the relay's pinned hosting is the wallet's", () => {
  it("lists exactly the uids of COVALIDATED_HOSTING_MAINNET", () => {
    const src = readFileSync(WALLET_COPY, "utf8");
    // Only the co-validated block: the file also lists the single-host uids.
    const block = /COVALIDATED_HOSTING_MAINNET = \{[\s\S]*?\} as const/.exec(src)![0];
    const walletUids = [...block.matchAll(/"([^"\s:]+::1220[0-9a-f]{64})"/g)].map((m) => m[1]!);
    expect(walletUids).toHaveLength(3);
    expect([...COVALIDATED_HOSTING_UIDS].sort()).toEqual([...walletUids].sort());
  });

  it("the capability string for that set is the literal the wallet pins", () => {
    expect(covalidationCapability(COVALIDATED_HOSTING_UIDS, 2)).toBe("covalidation-v1:bfd4b44bac42770b");
    expect(readFileSync(WALLET_COPY, "utf8")).toContain("covalidation-v1:bfd4b44bac42770b");
  });

  it("another set or threshold gives another capability, in any order of the same set", () => {
    const base = covalidationCapability(COVALIDATED_HOSTING_UIDS, 2);
    expect(covalidationCapability([...COVALIDATED_HOSTING_UIDS].reverse(), 2)).toBe(base);
    expect(covalidationCapability(COVALIDATED_HOSTING_UIDS, 3)).not.toBe(base);
    expect(covalidationCapability(COVALIDATED_HOSTING_UIDS.slice(0, 2), 2)).not.toBe(base);
  });
});
