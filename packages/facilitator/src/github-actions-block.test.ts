import { describe, it, expect, vi } from "vitest";
import { blockListFrom, inBlockList, createGithubActionsBlock } from "./github-actions-block.js";

const meta = (actions: unknown): typeof globalThis.fetch =>
  (async () => new Response(JSON.stringify({ actions }), { status: 200 })) as unknown as typeof globalThis.fetch;

describe("blockListFrom / inBlockList", () => {
  const { list, count } = blockListFrom(["4.148.0.0/16", "2a01:111:f100::/48", "not-a-cidr", "1.2.3.4/33", "10.0.0.0"]);
  it("loads IPv4 and IPv6 ranges and skips malformed ones", () => {
    expect(count).toBe(2);
  });
  it("matches IPv4, IPv4-mapped IPv6 and IPv6 inside the ranges only", () => {
    expect(inBlockList(list, "4.148.12.34")).toBe(true);
    expect(inBlockList(list, "::ffff:4.148.12.34")).toBe(true);
    expect(inBlockList(list, "2a01:111:f100:1::5")).toBe(true);
    expect(inBlockList(list, "2a01:111:f100:1::5%eth0")).toBe(true);
    expect(inBlockList(list, "4.149.0.1")).toBe(false);
    expect(inBlockList(list, "203.0.113.5")).toBe(false);
    expect(inBlockList(list, "unknown")).toBe(false);
  });
});

describe("createGithubActionsBlock", () => {
  it("loads the actions and actions_macos ranges from the meta answer", async () => {
    const f = (async () =>
      new Response(JSON.stringify({ actions: ["20.0.0.0/8"], actions_macos: ["13.105.49.0/24"], hooks: ["1.0.0.0/8"] }), { status: 200 })) as unknown as typeof globalThis.fetch;
    const b = createGithubActionsBlock({ fetchImpl: f });
    await b.ready;
    expect(b.size()).toBe(2);
    expect(b.has("20.1.2.3")).toBe(true);
    expect(b.has("13.105.49.7")).toBe(true);
    expect(b.has("1.2.3.4")).toBe(false);
    expect(b.has("21.1.2.3")).toBe(false);
    b.stop();
  });

  it("with no list loaded yet, retries after 30 s and doubles, up to the hourly retry", async () => {
    vi.useFakeTimers();
    let n = 0;
    const f = (async () => {
      n++;
      if (n < 4) throw new Error("ENOTFOUND api.github.com");
      return new Response(JSON.stringify({ actions: ["20.0.0.0/8"] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const b = createGithubActionsBlock({ fetchImpl: f });
    await b.ready; // boot load failed
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(n).toBe(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(n).toBe(4);
    expect(b.has("20.1.2.3")).toBe(true);
    b.stop();
    vi.useRealTimers();
  });

  it("blocks no one when GitHub cannot be read (fail-open), and says so", async () => {
    const warn = vi.fn();
    const down = (async () => new Response("rate limited", { status: 403 })) as unknown as typeof globalThis.fetch;
    const b = createGithubActionsBlock({ fetchImpl: down, log: { info: vi.fn(), warn } });
    await b.ready;
    expect(b.size()).toBe(0);
    expect(b.has("20.1.2.3")).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: "HTTP 403", kept: 0 }), expect.any(String));
    b.stop();
  });

  it("keeps the last list when a reload fails, and replaces it when a reload succeeds", async () => {
    vi.useFakeTimers();
    let n = 0;
    const f = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ actions: ["20.0.0.0/8"] }), { status: 200 });
      if (n === 2) throw new Error("ECONNRESET");
      return new Response(JSON.stringify({ actions: ["40.0.0.0/8"] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const b = createGithubActionsBlock({ fetchImpl: f, refreshMs: 1000, retryMs: 500 });
    await b.ready;
    expect(b.has("20.1.2.3")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000); // reload fails: the old list stays
    expect(n).toBe(2);
    expect(b.has("20.1.2.3")).toBe(true);
    await vi.advanceTimersByTimeAsync(500); // retry succeeds: the new list replaces it
    expect(n).toBe(3);
    expect(b.has("20.1.2.3")).toBe(false);
    expect(b.has("40.1.2.3")).toBe(true);
    b.stop();
    vi.useRealTimers();
  });

  it("an answer without actions ranges does not replace a loaded list, even with actions_macos in it", async () => {
    vi.useFakeTimers();
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(
        JSON.stringify(n === 1 ? { actions: ["20.0.0.0/8"] } : { hooks: [], actions_macos: ["13.105.49.0/24"] }),
        { status: 200 }
      );
    }) as unknown as typeof globalThis.fetch;
    const b = createGithubActionsBlock({ fetchImpl: f, refreshMs: 1000, retryMs: 500 });
    await b.ready;
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.size()).toBe(1);
    expect(b.has("20.1.2.3")).toBe(true);
    b.stop();
    vi.useRealTimers();
  });
});
