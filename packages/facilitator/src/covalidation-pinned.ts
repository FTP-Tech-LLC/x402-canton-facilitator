import { createHash } from "node:crypto";

/**
 * The three participants an agent wallet accepts for co-validated hosting:
 * our own (node 2) and the two co-hosts. A copy of COVALIDATED_HOSTING_MAINNET
 * in packages/agent-wallet/src/covalidators.ts; covalidation-pinned.test.ts
 * fails when the two differ. The relay refuses to start with any other set, so
 * it never builds a topology the wallet would refuse.
 */
export const COVALIDATED_HOSTING_UIDS: readonly string[] = [
  "FTP-validator-2::1220da867ceb28e1531ebfbea9ca9b25f75be06755999f48f0ec4b96f4174e3cd133",
  "nodejumper-main-1::122013e01068556122b6878a6ca33508f36127fbb59ca0b8d1706f7d5ddab6f1ca04",
  "qasara-validator-1::1220632cdae7977b01e0024d6310a32003bb67a6215cbdfffc6bbc8791be2382f0e0",
];

/** Number of confirmations the pinned hosting needs. */
export const COVALIDATION_THRESHOLD = 2;

/**
 * What a wallet and a relay compare before co-validated hosting is offered:
 * `covalidation-v1:` + the first 16 hex of sha256(sorted uids, one per line,
 * then `threshold=<n>`). A wallet that pins another set, or a relay that is
 * configured with another, sees a different string and the relay answers the
 * normal single-host topology. Kept identical in agent-wallet (covalidators.ts).
 */
export function covalidationCapability(uids: readonly string[], threshold: number): string {
  const text = `${[...uids].sort().join("\n")}\nthreshold=${threshold}`;
  return `covalidation-v1:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}
