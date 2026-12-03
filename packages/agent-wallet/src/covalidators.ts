import { createHash } from "node:crypto";

/**
 * The one co-validated hosting a new wallet accepts: its party hosted on these
 * three participants, every one only CONFIRMING, any two enough to confirm
 * (threshold 2). Pinned in the wallet, not read from the relay: a relay that
 * could name the hosts could name its own.
 *
 * Replacing a host (a new co-validator in place of one of the two) needs a new
 * wallet release: older wallets refuse the new set.
 */
export const COVALIDATED_HOSTING_MAINNET = {
  threshold: 2,
  hosts: [
    // The relay's own participant (node 2).
    "FTP-validator-2::1220da867ceb28e1531ebfbea9ca9b25f75be06755999f48f0ec4b96f4174e3cd133",
    "nodejumper-main-1::122013e01068556122b6878a6ca33508f36127fbb59ca0b8d1706f7d5ddab6f1ca04",
    "qasara-validator-1::1220632cdae7977b01e0024d6310a32003bb67a6215cbdfffc6bbc8791be2382f0e0",
  ],
} as const;

/**
 * `covalidation-v1:` + the first 16 hex of sha256(sorted uids, one per line,
 * then `threshold=<n>`). The relay offers the co-validated form only to a
 * wallet whose string equals the one for the set it is configured with, so a
 * wallet and a relay that pin different hosts never meet on a topology the
 * wallet would refuse. Kept identical to the relay's (facilitator
 * covalidation-pinned.ts).
 */
export function covalidationCapability(uids: readonly string[], threshold: number): string {
  const text = `${[...uids].sort().join("\n")}\nthreshold=${threshold}`;
  return `covalidation-v1:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/** Sent in onboard/prepare: this wallet can check the co-validated form for exactly this set. */
export const COVALIDATION_CAPABILITY = covalidationCapability(
  COVALIDATED_HOSTING_MAINNET.hosts,
  COVALIDATED_HOSTING_MAINNET.threshold
);

/** The literal that string must equal today; the test pins it against the relay's copy.
 *  covalidation-v1:bfd4b44bac42770b */

/**
 * The only single-host hosting a MainNet wallet accepts: threshold 1, this one
 * participant (the relay's own), permission CONFIRMATION, no onboarding flag,
 * no other field. That is what the relay's onboard/prepare produces today.
 */
export const MAINNET_SINGLE_HOST = {
  uid: COVALIDATED_HOSTING_MAINNET.hosts[0],
  threshold: 1,
} as const;

/** The participants a MainNet single-host wallet may be hosted on: node 2 (the
 *  relay's own today) and node 1, so the relay can fail over between them
 *  without a wallet release. Same permission and fields on either. */
export const MAINNET_SINGLE_HOST_UIDS: readonly string[] = [
  MAINNET_SINGLE_HOST.uid,
  "FTP-validator-1::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9",
];
