/**
 * The one call we make to a co-validating partner's proxy:
 * POST /v2/parties/external/allocate. A partner is a third party, so the client
 * is deliberately narrower than CantonClient: the response is read through a
 * byte cap (a hostile or broken proxy cannot make us buffer it), every call is
 * really aborted at its timeout, and what the partner said is kept only as
 * truncated text for OUR logs (`responseBody`), never meant for a caller.
 */
import { CantonError, type TokenProvider } from "@ftptech/x402-canton-ledger";

/** Most bytes of a partner answer we read. An allocate answer is `{partyId}`. */
export const COVALIDATOR_MAX_BODY_BYTES = 8 * 1024;
/** Most of an error body kept for logs. */
const LOG_TEXT_CHARS = 512;

export interface CovalidatorAllocateBody {
  synchronizer: string;
  identityProviderId: string;
  onboardingTransactions: Array<{ transaction: string }>;
  multiHashSignatures?: unknown[];
}

export interface CovalidatorClientOptions {
  baseUrl: string;
  token: string | TokenProvider;
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
}

/** Read at most `max` bytes; false in `truncated` when the body was longer. */
async function readCapped(res: Response, max: number, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  // A body that stalls after the headers is cut at the call timeout too.
  const stop = (): void => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      chunks.push(value.subarray(0, value.length - (total - max)));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
  }
  signal.removeEventListener("abort", stop);
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

export class CovalidatorClient {
  private readonly fetchFn: typeof fetch;
  constructor(private readonly opts: CovalidatorClientOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  /** Throws CantonError: HTTP_ERROR (status set), TIMEOUT or TRANSPORT_ERROR. */
  async allocateExternalParty(
    body: CovalidatorAllocateBody,
    callOpts: { timeoutMs: number }
  ): Promise<{ partyId: string }> {
    const path = "/v2/parties/external/allocate";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), callOpts.timeoutMs);
    try {
      const tok = typeof this.opts.token === "string" ? this.opts.token : await this.opts.token();
      const res = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const { text, truncated } = await readCapped(res, COVALIDATOR_MAX_BODY_BYTES, controller.signal);
      if (controller.signal.aborted) throw new Error("aborted");
      if (!res.ok) {
        throw new CantonError(`POST ${path} returned HTTP ${res.status}`, "HTTP_ERROR", res.status, text.slice(0, LOG_TEXT_CHARS));
      }
      let partyId: unknown;
      try {
        partyId = truncated ? undefined : (JSON.parse(text) as { partyId?: unknown }).partyId;
      } catch {
        partyId = undefined;
      }
      if (typeof partyId !== "string" || partyId === "") {
        throw new CantonError(`POST ${path} answered without a partyId`, "BAD_RESPONSE", res.status);
      }
      return { partyId };
    } catch (err) {
      if (err instanceof CantonError) throw err;
      if (controller.signal.aborted) {
        throw new CantonError(`POST ${path} aborted after ${callOpts.timeoutMs}ms`, "TIMEOUT");
      }
      throw new CantonError(
        `POST ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
        "TRANSPORT_ERROR"
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
