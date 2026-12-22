import { describe, it, expect, vi } from "vitest";
import type { TrafficStatusResponse } from "@ftptech/x402-canton-ledger";
import { pollTrafficOnce, startTrafficMonitor } from "./traffic-monitor.js";

function status(consumed: number, limit: number): TrafficStatusResponse {
  return {
    traffic_status: {
      actual: { total_consumed: consumed, total_limit: limit },
      target: { total_purchased: limit },
    },
  };
}

function fakeLog() {
  return {
    info: vi.fn<(obj: object, msg: string) => void>(),
    warn: vi.fn<(obj: object, msg: string) => void>(),
    error: vi.fn<(obj: object, msg: string) => void>(),
  };
}

describe("pollTrafficOnce", () => {
  // Prod shape: a large cumulative limit the validator tops up as it goes, so
  // consumed/limit sits at 99.9% while 10 MB is still left.
  const LIMIT = 10_000_000_000;

  it("logs at INFO while at least the floor is left, however close consumed is to the limit", async () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn().mockResolvedValue(status(LIMIT - 10_000_000, LIMIT)) };
    const r = await pollTrafficOnce({
      scan,
      synchronizerId: "global-domain::1220",
      memberId: "PAR::ftp-validator-1::1220abc",
      log,
    });
    expect(r).toEqual({ consumed: LIMIT - 10_000_000, limit: LIMIT, remaining: 10_000_000 });
    expect(scan.getTrafficStatus).toHaveBeenCalledWith(
      "global-domain::1220",
      "PAR::ftp-validator-1::1220abc"
    );
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    const [fields] = log.info.mock.calls[0]!;
    expect(fields).toMatchObject({ total_consumed: LIMIT - 10_000_000, total_limit: LIMIT, remaining: 10_000_000 });
  });

  it("WARNs when less than 0.5 MB is left (default floor); exactly 0.5 MB is still INFO", async () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn().mockResolvedValue(status(LIMIT - 420_000, LIMIT)) };
    expect((await pollTrafficOnce({ scan, synchronizerId: "s", memberId: "m", log }))?.remaining).toBe(420_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.info).not.toHaveBeenCalled();
    const [fields, msg] = log.warn.mock.calls[0]!;
    expect(fields).toMatchObject({ remaining: 420_000 });
    expect(msg).toBe("facilitator GS traffic low: 0.4 MB left (warns below 0.5 MB)");

    scan.getTrafficStatus.mockResolvedValue(status(LIMIT - 500_000, LIMIT));
    await pollTrafficOnce({ scan, synchronizerId: "s", memberId: "m", log });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it("honours a custom floor", async () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn().mockResolvedValue(status(LIMIT - 10_000_000, LIMIT)) };
    await pollTrafficOnce({
      scan,
      synchronizerId: "s",
      memberId: "m",
      log,
      warnRemainingBytes: 20_000_000,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("WARNs when no traffic was ever bought (total_limit 0)", async () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn().mockResolvedValue(status(0, 0)) };
    const r = await pollTrafficOnce({
      scan,
      synchronizerId: "s",
      memberId: "m",
      log,
    });
    expect(r).toEqual({ consumed: 0, limit: 0, remaining: 0 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.info).not.toHaveBeenCalled();
  });

  it("logInfo false drops the INFO line, never the WARN", async () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn().mockResolvedValue(status(LIMIT - 10_000_000, LIMIT)) };
    await pollTrafficOnce({ scan, synchronizerId: "s", memberId: "m", log }, { logInfo: false });
    expect(log.info).not.toHaveBeenCalled();
    scan.getTrafficStatus.mockResolvedValue(status(LIMIT - 100_000, LIMIT));
    await pollTrafficOnce({ scan, synchronizerId: "s", memberId: "m", log }, { logInfo: false });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("swallows a Scan error (logs WARN, returns null) so the interval survives", async () => {
    const log = fakeLog();
    const scan = {
      getTrafficStatus: vi.fn().mockRejectedValue(new Error("scan 500")),
    };
    const r = await pollTrafficOnce({
      scan,
      synchronizerId: "s",
      memberId: "m",
      log,
    });
    expect(r).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0]!;
    expect(msg).toContain("traffic-status poll failed");
    expect(fields).toHaveProperty("err");
  });
});

describe("startTrafficMonitor — inert-safe gating", () => {
  it("returns null and logs once when memberId is undefined (CANTON_FACILITATOR_MEMBER_ID unset)", () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn() };
    const timer = startTrafficMonitor({
      scan,
      synchronizerId: "s",
      memberId: undefined,
      log,
    });
    expect(timer).toBeNull();
    expect(scan.getTrafficStatus).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]![1]).toContain("CANTON_FACILITATOR_MEMBER_ID");
  });

  it("returns null when memberId is empty string (inert-safe)", () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn() };
    const timer = startTrafficMonitor({
      scan,
      synchronizerId: "s",
      memberId: "",
      log,
    });
    expect(timer).toBeNull();
    expect(scan.getTrafficStatus).not.toHaveBeenCalled();
  });

  it("returns null when intervalMs <= 0", () => {
    const log = fakeLog();
    const scan = { getTrafficStatus: vi.fn() };
    const timer = startTrafficMonitor(
      { scan, synchronizerId: "s", memberId: "m", log },
      { intervalMs: 0 }
    );
    expect(timer).toBeNull();
  });

  it("starts a timer and fires an immediate first poll when memberId is set", async () => {
    const log = fakeLog();
    const scan = {
      getTrafficStatus: vi.fn().mockResolvedValue(status(10, 100)),
    };
    const timer = startTrafficMonitor(
      { scan, synchronizerId: "s", memberId: "PAR::m::1220", log },
      { intervalMs: 60_000 }
    );
    expect(timer).not.toBeNull();
    // The immediate boot poll is fire-and-forget; let the microtask settle.
    await vi.waitFor(() =>
      expect(scan.getTrafficStatus).toHaveBeenCalledTimes(1)
    );
    if (timer) clearInterval(timer);
  });

  it("the returned timer is unref'd (does not keep the event loop alive)", () => {
    const log = fakeLog();
    const scan = {
      getTrafficStatus: vi.fn().mockResolvedValue(status(1, 100)),
    };
    const timer = startTrafficMonitor(
      { scan, synchronizerId: "s", memberId: "m", log },
      { intervalMs: 60_000 }
    );
    // hasRef() is false after unref(); guards against a regression that would
    // hang the process on shutdown.
    expect(timer && timer.hasRef()).toBe(false);
    if (timer) clearInterval(timer);
  });

  it("logs INFO on the first poll and every 10th after it, and WARNs on every low poll", async () => {
    vi.useFakeTimers();
    try {
      const log = fakeLog();
      const limit = 10_000_000_000;
      const getTrafficStatus = vi.fn().mockResolvedValue(status(limit - 10_000_000, limit));
      const timer = startTrafficMonitor(
        { scan: { getTrafficStatus }, synchronizerId: "s", memberId: "m", log },
        { intervalMs: 1_000 }
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getTrafficStatus).toHaveBeenCalledTimes(11);
      expect(log.info).toHaveBeenCalledTimes(2);
      getTrafficStatus.mockResolvedValue(status(limit - 100_000, limit));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(log.warn).toHaveBeenCalledTimes(3);
      expect(log.info).toHaveBeenCalledTimes(2);
      if (timer) clearInterval(timer);
    } finally {
      vi.useRealTimers();
    }
  });
});
