import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import { createMetrics } from "./metrics.js";
import { registerMetricsRoute } from "./routes/metrics.js";
import { classifySettleFailure } from "./routes/settle.js";

describe("createMetrics", () => {
  it("exposes the four required metric names and they render in the registry", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordSettle("ok");
    m.breakerOpenTotal.inc();
    m.recordRateLimited("verify");
    m.settleDuration.observe(0.42);

    const text = await m.registry.metrics();
    expect(text).toContain("x402_facilitator_settle_total");
    expect(text).toContain("x402_facilitator_breaker_open_total");
    expect(text).toContain("x402_facilitator_ratelimit_rejected_total");
    expect(text).toContain("x402_facilitator_settle_duration_seconds");
  });

  it("counts prevented doomed Sends (GS-traffic burns avoided) by outcome", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordSendOutcome("skipped_nonce_consumed");
    m.recordSendOutcome("skipped_nonce_consumed");
    m.recordSendOutcome("retry_aborted_nonce");
    const text = await m.registry.getSingleMetricAsString(
      "x402_facilitator_send_outcome_total"
    );
    expect(text).toMatch(/outcome="skipped_nonce_consumed"\} 2/);
    expect(text).toMatch(/outcome="retry_aborted_nonce"\} 1/);
  });

  it("counts committed-but-zero-funds burns (GS gas spent moving nothing) as its own outcome", async () => {
    // The gas-burn DoS signal: a TransferCommand_Send that COMMITTED (billed GS
    // traffic) but moved no CC. Distinct from the avoided-burn outcomes so an
    // operator can alert on an attacker burning facilitator gas indefinitely.
    const m = createMetrics({ collectDefault: false });
    m.recordSendOutcome("committed_zero_funds_burn");
    m.recordSendOutcome("committed_zero_funds_burn");
    const text = await m.registry.getSingleMetricAsString(
      "x402_facilitator_send_outcome_total"
    );
    expect(text).toMatch(/outcome="committed_zero_funds_burn"\} 2/);
  });

  it("labels settle_total by result and instrument, so a sum by result still counts every outcome", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordSettle("ok", "Amulet");
    m.recordSettle("ok", "USDXLR");
    m.recordSettle("validation_failed");
    const text = await m.registry.getSingleMetricAsString("x402_facilitator_settle_total");
    expect(text).toMatch(/result="ok",instrument="Amulet"\} 1/);
    expect(text).toMatch(/result="ok",instrument="USDXLR"\} 1/);
    expect(text).toMatch(/result="validation_failed",instrument="other"\} 1/);
    const ok = (await m.settleTotal.get()).values
      .filter((v) => v.labels.result === "ok")
      .reduce((n, v) => n + v.value, 0);
    expect(ok).toBe(2);
  });

  it("sets the open dispatch marks gauge and when it was refreshed, which stays 0 until it is", async () => {
    const m = createMetrics({ collectDefault: false });
    expect(await m.registry.metrics()).toContain("x402_facilitator_open_dispatch_marks_refreshed_seconds 0");
    const before = Date.now() / 1000;
    m.setOpenDispatchMarks(3);
    const text = await m.registry.metrics();
    expect(text).toContain("x402_facilitator_open_dispatch_marks 3");
    const at = Number(/^x402_facilitator_open_dispatch_marks_refreshed_seconds (\S+)$/m.exec(text)?.[1]);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now() / 1000);
  });

  it("labels ratelimit_rejected_total by scope", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordRateLimited("verify");
    m.recordRateLimited("settle");
    m.recordRateLimited("settle");
    const s = await m.registry.getSingleMetricAsString(
      "x402_facilitator_ratelimit_rejected_total"
    );
    expect(s).toMatch(/scope="verify"\} 1/);
    expect(s).toMatch(/scope="settle"\} 2/);
  });

  it("labels relay_error_total by route and kind (the pay/prepare blind spot)", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordRelayError("pay/prepare", "server");
    m.recordRelayError("pay/prepare", "server");
    m.recordRelayError("preapproval/self/prepare", "server");
    m.recordRelayError("pay/prepare", "client");
    const s = await m.registry.getSingleMetricAsString(
      "x402_facilitator_relay_error_total"
    );
    expect(s).toMatch(/route="pay\/prepare",kind="server"\} 2/);
    expect(s).toMatch(/route="preapproval\/self\/prepare",kind="server"\} 1/);
    expect(s).toMatch(/route="pay\/prepare",kind="client"\} 1/);
  });

  it("labels inline_hash_recompute_failed_total by kind", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordInlineHashRecomputeFailed("graph");
    m.recordInlineHashRecomputeFailed("graph");
    m.recordInlineHashRecomputeFailed("budget");
    m.recordInlineHashRecomputeFailed("error");
    const s = await m.registry.getSingleMetricAsString(
      "x402_facilitator_inline_hash_recompute_failed_total"
    );
    expect(s).toMatch(/kind="graph"\} 2/);
    expect(s).toMatch(/kind="budget"\} 1/);
    expect(s).toMatch(/kind="error"\} 1/);
  });

  it("two instances have independent registries (test isolation)", async () => {
    const a = createMetrics({ collectDefault: false });
    const b = createMetrics({ collectDefault: false });
    a.recordSettle("ok");
    const sa = await a.registry.getSingleMetricAsString(
      "x402_facilitator_settle_total"
    );
    const sb = await b.registry.getSingleMetricAsString(
      "x402_facilitator_settle_total"
    );
    expect(sa).toMatch(/result="ok",instrument="other"\} 1/);
    // b never recorded — no ok sample.
    expect(sb).not.toMatch(/result="ok"/);
  });
});

describe("GET /metrics route", () => {
  it("returns 200 with the prometheus content-type and body", async () => {
    const m = createMetrics({ collectDefault: false });
    m.recordSettle("ok");
    const app = Fastify();
    await registerMetricsRoute(app, m);
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toContain("x402_facilitator_settle_total");
    await app.close();
  });
});

describe("classifySettleFailure", () => {
  it("maps counter_not_ready", () => {
    expect(
      classifySettleFailure("invalid_exact_canton_counter_not_ready")
    ).toBe("counter_not_ready");
  });
  it("maps already_settled", () => {
    expect(
      classifySettleFailure("invalid_exact_canton_payment_already_settled")
    ).toBe("already_settled");
  });
  it("maps unexpected_canton_ledger_error → ledger_error", () => {
    expect(classifySettleFailure("unexpected_canton_ledger_error")).toBe(
      "ledger_error"
    );
  });
  it("maps every other reason → validation_failed", () => {
    expect(
      classifySettleFailure("invalid_exact_canton_amount_mismatch")
    ).toBe("validation_failed");
    expect(
      classifySettleFailure("invalid_exact_canton_merchant_not_registered")
    ).toBe("validation_failed");
  });
});
