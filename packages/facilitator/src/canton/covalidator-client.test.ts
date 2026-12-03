import { describe, it, expect, vi } from "vitest";
import { CovalidatorClient, COVALIDATOR_MAX_BODY_BYTES } from "./covalidator-client.js";

const body = {
  synchronizer: "global-domain::1220",
  identityProviderId: "ftp",
  onboardingTransactions: [{ transaction: "tx" }],
  multiHashSignatures: [],
};

const streamOf = (chunks: string[], neverEnd = false): ReadableStream<Uint8Array> => {
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(new TextEncoder().encode(chunks[i++]));
      else if (!neverEnd) c.close();
      else return new Promise(() => {});
    },
  });
};

const client = (fetchFn: typeof fetch, token: string | (() => Promise<string>) = "tok") =>
  new CovalidatorClient({ baseUrl: "https://co.example", token, fetchFn });

describe("CovalidatorClient", () => {
  it("posts the allocation with the token and answers the party id", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ partyId: "p::1220" }), { status: 200 }));
    const r = await client(f as never, async () => "from-provider").allocateExternalParty(body, { timeoutMs: 1000 });
    expect(r).toEqual({ partyId: "p::1220" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://co.example/v2/parties/external/allocate");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer from-provider");
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it("R7: reads at most 8 KB of an answer: a bigger one is refused and its stream is cancelled", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(new TextEncoder().encode("x".repeat(1024)));
      },
    });
    const f = vi.fn(async () => new Response(big, { status: 200 }));
    await expect(client(f as never).allocateExternalParty(body, { timeoutMs: 1000 })).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    expect(pulled * 1024).toBeLessThanOrEqual(COVALIDATOR_MAX_BODY_BYTES + 4096);
  });

  it("an error body is kept only truncated, for the log", async () => {
    const f = vi.fn(async () => new Response("E".repeat(50_000), { status: 403 }));
    const err = await client(f as never).allocateExternalParty(body, { timeoutMs: 1000 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "HTTP_ERROR", status: 403 });
    expect((err as { responseBody: string }).responseBody.length).toBeLessThanOrEqual(512);
  });

  it("an answer without a party id is an error, not a success", async () => {
    for (const text of ["{}", "not json", '{"partyId":""}', '{"partyId":5}']) {
      const f = vi.fn(async () => new Response(text, { status: 200 }));
      await expect(client(f as never).allocateExternalParty(body, { timeoutMs: 1000 })).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    }
  });

  it("R7: the call is really aborted at its timeout", async () => {
    let signal: AbortSignal | undefined;
    const f = vi.fn((_u: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise<Response>((_res, rej) => {
        signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    });
    const t0 = Date.now();
    await expect(client(f as never).allocateExternalParty(body, { timeoutMs: 30 })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(signal!.aborted).toBe(true);
  });

  it("a body that stalls after the headers is cut at the timeout too", async () => {
    const f = vi.fn(async () => new Response(streamOf(['{"partyId":'], true), { status: 200 }));
    await expect(client(f as never).allocateExternalParty(body, { timeoutMs: 30 })).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("a network failure is a transport error", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(client(f as never).allocateExternalParty(body, { timeoutMs: 1000 })).rejects.toMatchObject({ code: "TRANSPORT_ERROR" });
  });
});
