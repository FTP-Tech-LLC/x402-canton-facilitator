import { describe, it, expect } from "vitest";
import {
  createInMemoryInlineSettleStore,
  createPostgresInlineSettleStore,
  createInlineSettleStore,
} from "./inline-settle-store.js";

describe("inline settle store — in memory", () => {
  it("keeps the participant a dispatched submission went to", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordDispatched("bb", { submissionId: "sub", beginExclusive: 9, participant: "https://node1" });
    expect(await s.getRecord("bb")).toEqual({ state: "dispatched", submissionId: "sub", beginExclusive: 9, participant: "https://node1" });
  });

  it("records once and returns what it recorded", async () => {
    const s = createInMemoryInlineSettleStore();
    expect(await s.getRecord("aa")).toBeNull();
    expect(await s.recordSettled("aa", "update-1")).toBe(true);
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "update-1" });
  });

  it("reports the second writer as the loser, and keeps the FIRST answer", async () => {
    // Two concurrent settles of one payment: whoever recorded first is the
    // truth. Overwriting would hand the second caller an updateId for a relay
    // that may not have moved the funds it thinks it did.
    const s = createInMemoryInlineSettleStore();
    await s.recordSettled("aa", "update-1");
    expect(await s.recordSettled("aa", "update-2")).toBe(false);
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "update-1" });
  });

  it("bounds memory by dropping the oldest entries", async () => {
    const s = createInMemoryInlineSettleStore({ maxSize: 2 });
    await s.recordSettled("a", "1");
    await s.recordSettled("b", "2");
    await s.recordSettled("c", "3");
    expect(await s.getRecord("a")).toBeNull();
    expect(await s.getRecord("c")).toEqual({ state: "settled", updateId: "3" });
  });

  it("sweeps only what is older than the retention window", async () => {
    let now = 1_000_000;
    const s = createInMemoryInlineSettleStore({ now: () => now });
    await s.recordSettled("old", "1");
    now += 10_000;
    await s.recordSettled("new", "2");
    now += 1;
    expect(await s.sweep(5_000)).toBe(1);
    expect(await s.getRecord("old")).toBeNull();
    expect(await s.getRecord("new")).toEqual({ state: "settled", updateId: "2" });
  });
});

describe("inline settle store — postgres, and what it does when the DB is down", () => {
  function execThrows() {
    return {
      query: async () => {
        throw new Error("database unreachable");
      },
    };
  }

  it("an unreadable store rejects the read, never reads as 'never seen': a tombstone may be behind it", async () => {
    const s = createPostgresInlineSettleStore(execThrows());
    await expect(s.getRecord("aa")).rejects.toThrow("database unreachable");
  });

  it("FAILS OPEN on write: the funds already moved, so the response must not depend on it", async () => {
    const s = createPostgresInlineSettleStore(execThrows());
    expect(await s.recordSettled("aa", "u")).toBe(true);
  });

  it("reports a duplicate insert as not-newly-recorded", async () => {
    const calls: string[] = [];
    const s = createPostgresInlineSettleStore({
      query: async (sql: string) => {
        calls.push(sql.trim().split(/\s+/)[0]!);
        return { rows: [], rowCount: sql.includes("INSERT") ? 0 : 0 };
      },
    });
    expect(await s.recordSettled("aa", "u")).toBe(false);
    // The table is created lazily on first use, not at construction: a store
    // that is never touched must not talk to the database at all.
    expect(calls[0]).toBe("CREATE");
  });

  it("RECOVERS after a transient failure instead of latching off forever", async () => {
    // The defect this catches: the lazy CREATE TABLE promise is memoised. If it
    // is memoised while REJECTED and never cleared, every later read and write
    // awaits that same rejection, the fail-open catches swallow it, and the
    // store silently reports "never seen" for the whole process lifetime — so
    // every retry re-relays and burns traffic while the store looks healthy.
    // One restart or failover at the wrong moment is enough to trigger it.
    let failNext = true;
    const seen: string[] = [];
    const s = createPostgresInlineSettleStore({
      query: async (sql: string) => {
        if (sql.includes("CREATE") && failNext) {
          failNext = false;
          throw new Error("database restarting");
        }
        seen.push(sql.trim().split(/\s+/)[0]!);
        return { rows: [{ update_id: "u" }], rowCount: 1 };
      },
    });
    // First call meets the outage.
    await expect(s.getRecord("aa")).rejects.toThrow("database restarting");
    // The database is healthy again — so must the store be.
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "u" });
    expect(seen).toContain("SELECT");
  });

  it("falls back to memory when nothing is configured", async () => {
    const s = createInlineSettleStore();
    await s.recordSettled("aa", "u");
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "u" });
  });
});

/**
 * THE MIDDLE STATE. Everything here is about the one thing the store could not
 * previously say: "we dispatched this and never saw the answer."
 */
describe("the dispatch marker — in memory", () => {
  it("a dispatched-but-unresolved transaction reads as dispatched, not as unseen", async () => {
    const s = createInMemoryInlineSettleStore();
    expect(await s.recordDispatched("aa")).toBe(true);
    expect(await s.getRecord("aa")).toEqual({ state: "dispatched" });
  });

  it("carries the submissionId and offset a later resolve needs", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordDispatched("aa", { submissionId: "sub-1", beginExclusive: 7 });
    expect(await s.getRecord("aa")).toEqual({
      state: "dispatched",
      submissionId: "sub-1",
      beginExclusive: 7,
    });
  });

  it("recordSettled promotes our own marker", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordDispatched("aa");
    expect(await s.recordSettled("aa", "u1")).toBe(true);
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "u1" });
  });

  it("a second dispatch of the same transaction is refused", async () => {
    // This is the interlock: whoever wrote the marker owns the submission, and
    // everyone else must read the record rather than relay again.
    const s = createInMemoryInlineSettleStore();
    expect(await s.recordDispatched("aa")).toBe(true);
    expect(await s.recordDispatched("aa")).toBe(false);
  });

  it("a marker never overwrites a settled record", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordSettled("aa", "u1");
    expect(await s.recordDispatched("aa")).toBe(false);
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "u1" });
  });

  it("a settled record is not overwritten by a LATER, different updateId", async () => {
    // Unchanged contract, restated because recordSettled now upserts. The
    // ON CONFLICT ... WHERE update_id IS NULL clause is what preserves it; drop
    // the WHERE and this is the test that notices.
    const s = createInMemoryInlineSettleStore();
    await s.recordSettled("aa", "u1");
    expect(await s.recordSettled("aa", "u2")).toBe(false);
    expect(await s.getRecord("aa")).toEqual({ state: "settled", updateId: "u1" });
  });
});

describe("the dispatch marker — Postgres SQL shape", () => {
  /** Records the SQL so the promote/refuse clauses are pinned, not assumed. */
  function spy(rows: Array<Record<string, unknown>> = [], rowCount = 1) {
    const sql: string[] = [];
    const params: unknown[][] = [];
    return {
      sql,
      params,
      exec: {
        async query(q: string, p?: unknown[]) {
          sql.push(q.replace(/\s+/g, " ").trim());
          params.push(p ?? []);
          return { rows, rowCount };
        },
      },
    };
  }

  it("boots by dropping the legacy NOT NULL on update_id", async () => {
    // The LIVE table was created with update_id NOT NULL and CREATE TABLE IF NOT
    // EXISTS never alters it, so without this every marker write would fail and
    // fail-open would silently restore the old behaviour.
    const { sql, exec } = spy();
    const s = createPostgresInlineSettleStore(exec);
    await s.recordDispatched("aa");
    expect(sql.some((q) => /ALTER COLUMN update_id DROP NOT NULL/.test(q))).toBe(true);
  });

  it("writes the marker with a NULL update_id and does not clobber on conflict", async () => {
    const { sql, params, exec } = spy();
    const s = createPostgresInlineSettleStore(exec);
    await s.recordDispatched("aa");
    const insert = sql.find((q) => q.startsWith("INSERT INTO inline_settles"))!;
    expect(insert).toMatch(/VALUES \(\$1, NULL, \$2, \$3, \$4\)/);
    expect(insert).toMatch(/ON CONFLICT \(tx_hash\) DO NOTHING/);
    expect(params.at(-1)).toEqual(["aa", null, null, null]);
  });

  it("stores the submissionId and offset a later resolve needs", async () => {
    const { params, exec } = spy();
    const s = createPostgresInlineSettleStore(exec);
    await s.recordDispatched("aa", { submissionId: "x402-inline-k", beginExclusive: 42 });
    expect(params.at(-1)).toEqual(["aa", "x402-inline-k", 42, null]);
  });

  it("stores which participant the submission went to (its offset means nothing elsewhere)", async () => {
    const { sql, params, exec } = spy();
    const s = createPostgresInlineSettleStore(exec);
    await s.recordDispatched("aa", { submissionId: "x402-inline-k", beginExclusive: 42, participant: "https://node1" });
    expect(sql.some((q) => /ADD COLUMN IF NOT EXISTS participant text/.test(q))).toBe(true);
    expect(params.at(-1)).toEqual(["aa", "x402-inline-k", 42, "https://node1"]);
  });

  it("reads them back, coercing the bigint pg hands over as a string", async () => {
    const s = createPostgresInlineSettleStore(
      spy([{ update_id: null, submission_id: "x402-inline-k", begin_exclusive: "42" }]).exec
    );
    expect(await s.getRecord("aa")).toEqual({
      state: "dispatched",
      submissionId: "x402-inline-k",
      beginExclusive: 42,
    });
  });

  it("an old row with no offset is still 'dispatched' — just not auto-resolvable", async () => {
    // Rows written before these columns existed. Refusing to relay is still
    // correct; only the automatic resolve is unavailable.
    const s = createPostgresInlineSettleStore(
      spy([{ update_id: null, submission_id: null, begin_exclusive: null }]).exec
    );
    expect(await s.getRecord("aa")).toEqual({ state: "dispatched" });
  });

  it("recordSettled promotes ONLY a row whose update_id is still NULL", async () => {
    const { sql, exec } = spy();
    const s = createPostgresInlineSettleStore(exec);
    await s.recordSettled("aa", "u1");
    const upsert = sql.find((q) => /DO UPDATE/.test(q))!;
    expect(upsert).toMatch(/WHERE inline_settles\.update_id IS NULL/);
  });

  it("reads a NULL update_id as dispatched, a present one as settled", async () => {
    const dispatched = createPostgresInlineSettleStore(
      spy([{ update_id: null }]).exec
    );
    expect(await dispatched.getRecord("aa")).toEqual({ state: "dispatched" });
    const settled = createPostgresInlineSettleStore(spy([{ update_id: "u1" }]).exec);
    expect(await settled.getRecord("aa")).toEqual({ state: "settled", updateId: "u1" });
    const missing = createPostgresInlineSettleStore(spy([], 0).exec);
    expect(await missing.getRecord("aa")).toBeNull();
  });

  it("a write error still fails OPEN — a DB blip must not refuse honest payments", async () => {
    // Deliberate and worth stating: the marker is a protection, not a
    // precondition. Refusing to dispatch because we could not write a row would
    // turn a database blip into a payment outage, which is a bigger failure
    // than the one being guarded against.
    const s = createPostgresInlineSettleStore({
      async query() {
        throw new Error("db down");
      },
    });
    // Truthy, so the caller dispatches; and distinct, so it knows no mark
    // guards a retry of this submission.
    expect(await s.recordDispatched("aa")).toBe("unrecorded");
    await expect(s.getRecord("aa")).rejects.toThrow("db down");
  });
});

describe("open dispatch marks, for the open_dispatch_marks gauge", () => {
  it("in memory: counts dispatched rows older than the age, never settled, tombstoned or newer ones", async () => {
    let now = 1_000_000;
    const s = createInMemoryInlineSettleStore({ now: () => now });
    await s.recordDispatched("old", { submissionId: "s-old" });
    await s.recordDispatched("old-settled");
    await s.recordSettled("old-settled", "u1");
    await s.recordDispatched("old-rejected", { submissionId: "s-rej" });
    await s.recordRejected("old-rejected", "s-rej", "invalid_exact_canton_input_contention");
    now += 150_000;
    await s.recordDispatched("new", { submissionId: "s-new" });
    now += 1_000;
    expect(await s.countOpenDispatched(120_000)).toBe(1);
    await s.clearDispatched("old", "s-old");
    expect(await s.countOpenDispatched(120_000)).toBe(0);
  });

  it("postgres: counts rows with no update_id and no tombstone older than the age, and rejects when it cannot read", async () => {
    const seen: Array<{ q: string; p: unknown[] }> = [];
    const s = createPostgresInlineSettleStore({
      async query(q: string, p?: unknown[]) {
        seen.push({ q: q.replace(/\s+/g, " ").trim(), p: p ?? [] });
        return { rows: [{ open: 3 }], rowCount: 1 };
      },
    });
    expect(await s.countOpenDispatched(120_000)).toBe(3);
    const count = seen.find((x) => x.q.startsWith("SELECT count(*)"))!;
    expect(count.q).toMatch(
      /WHERE update_id IS NULL AND rejected IS NULL AND settled_at < now\(\) - \(\$1::bigint \* interval '1 millisecond'\)/
    );
    expect(count.p).toEqual(["120000"]);

    const down = createPostgresInlineSettleStore({
      async query() {
        throw new Error("db down");
      },
    });
    await expect(down.countOpenDispatched(120_000)).rejects.toThrow("db down");
  });
});

describe("the tombstone and the clear scoped to one relay", () => {
  it("in memory: a mediator timeout turns our own mark into a tombstone that nothing clears or replaces", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordDispatched("aa", { submissionId: "s1", beginExclusive: 5 });
    expect(await s.recordRejected("aa", "s2", "invalid_exact_canton_input_contention")).toBe(false);
    expect(await s.recordRejected("aa", "s1", "invalid_exact_canton_input_contention")).toBe(true);
    expect(await s.recordRejected("aa", "s1", "invalid_exact_canton_input_contention")).toBe(true);
    expect(await s.getRecord("aa")).toEqual({ state: "rejected", errorReason: "invalid_exact_canton_input_contention" });
    await s.clearDispatched("aa", "s1");
    expect(await s.recordDispatched("aa", { submissionId: "s3" })).toBe(false);
    expect(await s.getRecord("aa")).toEqual({ state: "rejected", errorReason: "invalid_exact_canton_input_contention" });
    expect(await s.recordRejected("none", "s1", "invalid_exact_canton_input_contention")).toBe(false);
  });

  it("in memory: a clear drops only the mark of its own relay", async () => {
    const s = createInMemoryInlineSettleStore();
    await s.recordDispatched("aa", { submissionId: "newer" });
    await s.clearDispatched("aa", "older");
    expect(await s.getRecord("aa")).toEqual({ state: "dispatched", submissionId: "newer" });
    await s.clearDispatched("aa", "newer");
    expect(await s.getRecord("aa")).toBeNull();
  });

  it("postgres: the clear, the tombstone and the read name the relay and the tombstone column", async () => {
    const seen: Array<{ q: string; p: unknown[] }> = [];
    let rowCount = 1;
    const s = createPostgresInlineSettleStore({
      async query(q: string, p?: unknown[]) {
        seen.push({ q: q.replace(/\s+/g, " ").trim(), p: p ?? [] });
        return { rows: [{ update_id: null, rejected: "invalid_exact_canton_input_contention" }], rowCount };
      },
    });
    await s.clearDispatched("aa", "s1");
    expect(seen.at(-1)).toEqual({
      q: "DELETE FROM inline_settles WHERE tx_hash = $1 AND update_id IS NULL AND rejected IS NULL AND submission_id = $2",
      p: ["aa", "s1"],
    });
    expect(await s.recordRejected("aa", "s1", "invalid_exact_canton_input_contention")).toBe(true);
    expect(seen.at(-1)).toEqual({
      q: "UPDATE inline_settles SET rejected = $3 WHERE tx_hash = $1 AND update_id IS NULL AND submission_id = $2",
      p: ["aa", "s1", "invalid_exact_canton_input_contention"],
    });
    rowCount = 0;
    expect(await s.recordRejected("aa", "s9", "invalid_exact_canton_input_contention")).toBe(false);
    expect(await s.getRecord("aa")).toEqual({ state: "rejected", errorReason: "invalid_exact_canton_input_contention" });
    expect(seen.some((x) => x.q === "ALTER TABLE inline_settles ADD COLUMN IF NOT EXISTS rejected text")).toBe(true);
  });

  it("postgres: a tombstone that cannot be written says so", async () => {
    const errors: string[] = [];
    const s = createPostgresInlineSettleStore(
      {
        async query() {
          throw new Error("db down");
        },
      },
      (op) => errors.push(op)
    );
    expect(await s.recordRejected("aa", "s1", "invalid_exact_canton_input_contention")).toBe(false);
    expect(errors).toEqual(["recordRejected"]);
  });
});
