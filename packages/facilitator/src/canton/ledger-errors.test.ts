import { describe, it, expect } from "vitest";
import { completionWaitOf, isFinalRejection, isInputContentionError, isMediatorTimeoutError, unresponsiveParties } from "./ledger-errors.js";

describe("isMediatorTimeoutError", () => {
  const completion =
    "interactive submission rejected: MEDIATOR_SAYS_TX_TIMED_OUT(2,0): Rejected transaction as the mediator did not receive sufficient confirmations within the expected timeframe.";

  it("names the rejection in a completion status and in a ledger error body", () => {
    expect(isMediatorTimeoutError(new Error(completion))).toBe(true);
    expect(
      isMediatorTimeoutError(
        Object.assign(new Error("POST /v2/commands/submit-and-wait returned HTTP 409"), {
          responseBody: '{"code":"MEDIATOR_SAYS_TX_TIMED_OUT","errorCategory":2}',
        })
      )
    ).toBe(true);
  });

  it("is not a contended input, and other rejections are not it", () => {
    expect(isInputContentionError(new Error(completion))).toBe(false);
    for (const other of [
      "interactive submission rejected: LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction",
      "interactive submission rejected: NOT_SEQUENCED_TIMEOUT(2,0): not sequenced",
      "no completion for submissionId within timeout",
    ]) {
      expect(isMediatorTimeoutError(new Error(other))).toBe(false);
    }
    expect(isMediatorTimeoutError(null)).toBe(false);
  });
});

describe("unresponsiveParties", () => {
  const errorInfo = (metadata: Record<string, string>) => ({
    typeUrl: "type.googleapis.com/google.rpc.ErrorInfo",
    value: "CgpTT01F",
    valueDecoded: { reason: "MEDIATOR_SAYS_TX_TIMED_OUT", domain: "", metadata, unknownFields: { fields: {} } },
    unknownFields: { fields: {} },
  });

  it("reads the parties from the decoded ErrorInfo of a status detail", () => {
    const retry = { typeUrl: "type.googleapis.com/google.rpc.RetryInfo", value: "CgIIAQ==", valueDecoded: { retryDelay: { seconds: 1 } } };
    expect(
      unresponsiveParties({ code: 10, details: [retry, errorInfo({ unresponsiveParties: "a::1220,b::1220", category: "2" })] })
    ).toBe("a::1220,b::1220");
    const asText = { ...errorInfo({}), valueDecoded: JSON.stringify({ metadata: { unresponsiveParties: "a::1220" } }) };
    expect(unresponsiveParties({ details: [asText] })).toBe("a::1220");
  });

  it("is undefined when nothing carries it decoded, rather than a guess", () => {
    for (const status of [
      undefined,
      null,
      "status",
      { code: 10 },
      { details: "not a list" },
      { details: [{ typeUrl: "type.googleapis.com/google.rpc.ErrorInfo", value: "CgZ...", unknownFields: { fields: {} } }] },
      { details: [{ metadata: { unresponsiveParties: "a::1220" } }] },
      { details: [{ valueDecoded: "Unknown type for decoding" }, errorInfo({ category: "2" })] },
      { details: [null, 7, { valueDecoded: { metadata: { unresponsiveParties: 3 } } }] },
    ]) {
      expect(unresponsiveParties(status)).toBeUndefined();
    }
  });
});

describe("isFinalRejection", () => {
  const failed = (message: string) => Object.assign(new Error(`interactive submission rejected: ${message}`), { code: "SUBMISSION_FAILED" });
  const http = (status: number, responseBody: string) =>
    Object.assign(new Error(`POST /v2/interactive-submission/execute returned HTTP ${status}`), { code: "HTTP_ERROR", status, responseBody });

  it("is a rejected completion, or a 4xx that proves nothing committed", () => {
    expect(isFinalRejection(failed("MEDIATOR_SAYS_TX_TIMED_OUT(2,0): Rejected transaction"))).toBe(true);
    expect(isFinalRejection(failed("NOT_SEQUENCED_TIMEOUT(2,0): not sequenced"))).toBe(true);
    expect(isFinalRejection("LOCAL_VERDICT_LOCKED_CONTRACTS(2,93f9541f): Rejected transaction")).toBe(true);
    expect(isFinalRejection(http(400, '{"code":"INVALID_ARGUMENT"}'))).toBe(true);
  });

  it("is not a duplicate, an in-flight submission, or an answer that never arrived", () => {
    expect(isFinalRejection(failed("DUPLICATE_COMMAND(10,0): already processed"))).toBe(false);
    expect(isFinalRejection("DUPLICATE_COMMAND(10,0): already processed")).toBe(false);
    expect(isFinalRejection(http(409, '{"code":"DUPLICATE_COMMAND"}'))).toBe(false);
    expect(isFinalRejection(http(409, '{"code":"SUBMISSION_ALREADY_IN_FLIGHT"}'))).toBe(false);
    expect(isFinalRejection(http(429, "slow down"))).toBe(false);
    expect(isFinalRejection(http(502, "bad gateway"))).toBe(false);
    expect(isFinalRejection(Object.assign(new Error("aborted"), { code: "TIMEOUT" }))).toBe(false);
    expect(isFinalRejection(new Error("no completion"))).toBe(false);
  });
});

describe("completionWaitOf", () => {
  it("reads the non-enumerable wait report from the error or from its cause", () => {
    const wait = { waitedMs: 40_000, reads: 67, failedReads: 67, lastError: "This operation was aborted" };
    const poll = Object.defineProperty(new Error("no completion for s: 67 reads, 67 failed"), "completionWait", { value: wait });
    expect(completionWaitOf(poll)).toBe(wait);
    expect(completionWaitOf(Object.assign(new Error("outcome unknown"), { cause: poll }))).toBe(wait);
    expect(completionWaitOf(new Error("other"))).toBeUndefined();
    expect(completionWaitOf(null)).toBeUndefined();
  });
});
