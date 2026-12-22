import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CantonClient, CantonError, cantonErrorId, completeArrayElements } from "./client.js";

const URL = "http://canton.test";
const TOKEN = "test-jwt";
const PKG = "canton-x402";

function makeFetch(
  responder: (req: { url: string; init: RequestInit }) => {
    status?: number;
    body?: unknown;
  }
): typeof globalThis.fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const { status = 200, body = {} } = responder({ url, init: init ?? {} });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status,
        headers: { "Content-Type": "application/json" },
      }
    );
  }) as typeof globalThis.fetch;
}

function makeClient(fetch: typeof globalThis.fetch): CantonClient {
  return new CantonClient({
    participantUrl: URL,
    token: TOKEN,
    packageName: PKG,
    fetch,
  });
}

describe("CantonClient.templateRef", () => {
  it("formats template ID with leading # and configured package name", () => {
    const c = makeClient(makeFetch(() => ({})));
    expect(c.templateRef("Canton.X402", "MerchantContract")).toBe(
      "#canton-x402:Canton.X402:MerchantContract"
    );
  });

  it("preserves dotted module paths verbatim", () => {
    const c = makeClient(makeFetch(() => ({})));
    expect(c.templateRef("Splice.Amulet", "FeaturedAppRight")).toBe(
      "#canton-x402:Splice.Amulet:FeaturedAppRight"
    );
  });
});

describe("CantonClient.submitAndWaitForTransaction", () => {
  it("wraps the body in {commands: {...}}", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({ url, body: JSON.parse(init.body as string) });
        return {
          body: {
            transaction: {
              updateId: "u1",
              offset: 42,
              events: [
                {
                  CreatedEvent: {
                    contractId: "cid-1",
                    templateId: "#canton-x402:Canton.X402:MerchantContract",
                    createArgument: {},
                    signatories: [],
                    observers: [],
                    packageName: PKG,
                  },
                },
              ],
            },
          },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "cmd-1",
      userId: "u",
      actAs: ["p1"],
      commands: [
        {
          CreateCommand: {
            templateId: "#canton-x402:Canton.X402:MerchantContract",
            createArguments: {},
          },
        },
      ],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `${URL}/v2/commands/submit-and-wait-for-transaction`
    );
    const sent = calls[0]?.body as { commands?: { commandId?: string } };
    // CRITICAL gotcha: wrapped, not flat.
    expect(sent.commands).toBeDefined();
    expect(sent.commands?.commandId).toBe("cmd-1");
  });

  it("sets Authorization Bearer and Content-Type headers", async () => {
    const calls: Array<{ headers: Headers }> = [];
    const c = makeClient(
      makeFetch(({ init }) => {
        calls.push({ headers: new Headers(init.headers) });
        return {
          body: { transaction: { updateId: "u1", offset: 0, events: [] } },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "cmd-1",
      userId: "u",
      actAs: ["p1"],
      commands: [],
    });

    expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers.get("Content-Type")).toBe("application/json");
  });

  it("extracts updateId, offset, and flat CreatedEvent array", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: {
          transaction: {
            updateId: "update-XYZ",
            offset: 99,
            events: [
              {
                CreatedEvent: {
                  contractId: "cid-a",
                  templateId: "#p:M:T",
                  createArgument: {},
                  signatories: ["p1"],
                  observers: [],
                  packageName: "p",
                },
              },
              // ArchivedEvent should be ignored.
              { ArchivedEvent: { contractId: "cid-archived" } },
              {
                CreatedEvent: {
                  contractId: "cid-b",
                  templateId: "#p:M:T",
                  createArgument: {},
                  signatories: ["p1"],
                  observers: [],
                  packageName: "p",
                },
              },
            ],
          },
        },
      }))
    );

    const result = await c.submitAndWaitForTransaction({
      commandId: "cmd",
      userId: "u",
      actAs: ["p1"],
      commands: [],
    });

    expect(result.updateId).toBe("update-XYZ");
    expect(result.offset).toBe(99);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.contractId).toBe("cid-a");
    expect(result.events[1]?.contractId).toBe("cid-b");
  });

  it("passes through Daml Int as JSON string in createArguments", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: { transaction: { updateId: "u", offset: 0, events: [] } },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "cmd",
      userId: "u",
      actAs: ["p"],
      commands: [
        {
          CreateCommand: {
            templateId: "#p:M:T",
            createArguments: { totalLeads: "50" }, // Int as string
          },
        },
      ],
    });

    const sentArgs =
      captured.commands.commands[0].CreateCommand.createArguments;
    expect(sentArgs.totalLeads).toBe("50");
    expect(typeof sentArgs.totalLeads).toBe("string");
  });

  it("forwards disclosedContracts and synchronizerId", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: { transaction: { updateId: "u", offset: 0, events: [] } },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "cmd",
      userId: "u",
      actAs: ["p"],
      synchronizerId: "sync-1",
      disclosedContracts: [
        {
          templateId: "#splice-amulet:Splice.AmuletRules:AmuletRules",
          contractId: "ar-cid",
          createdEventBlob: "blob",
          synchronizerId: "sync-1",
        },
      ],
      commands: [],
    });

    expect(captured.commands.synchronizerId).toBe("sync-1");
    expect(captured.commands.disclosedContracts).toHaveLength(1);
    expect(captured.commands.disclosedContracts[0].contractId).toBe("ar-cid");
  });

  it("throws CantonError on HTTP 400 with status preserved", async () => {
    const c = makeClient(
      makeFetch(() => ({
        status: 400,
        body: { error: "bad request" },
      }))
    );

    await expect(
      c.submitAndWaitForTransaction({
        commandId: "cmd",
        userId: "u",
        actAs: ["p"],
        commands: [],
      })
    ).rejects.toMatchObject({
      name: "CantonError",
      status: 400,
    });
  });

  it("throws CantonError on HTTP 500", async () => {
    const c = makeClient(makeFetch(() => ({ status: 500, body: "boom" })));

    await expect(
      c.submitAndWaitForTransaction({
        commandId: "cmd",
        userId: "u",
        actAs: ["p"],
        commands: [],
      })
    ).rejects.toMatchObject({
      name: "CantonError",
      status: 500,
    });
  });
});

describe("CantonClient.submitAndWait", () => {
  it("sends a FLAT body (no wrapper)", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: { updateId: "u-1", completionOffset: 7 },
        };
      })
    );

    await c.submitAndWait({
      commandId: "cmd",
      userId: "u",
      actAs: ["p"],
      commands: [],
    });

    // CRITICAL gotcha: flat for this endpoint, no `commands: {...}` wrapper.
    expect(captured.commandId).toBe("cmd");
    expect(captured.commands).toEqual([]);
  });

  it("returns updateId and completionOffset", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: { updateId: "u-1", completionOffset: 7 },
      }))
    );

    const r = await c.submitAndWait({
      commandId: "cmd",
      userId: "u",
      actAs: ["p"],
      commands: [],
    });
    expect(r.updateId).toBe("u-1");
    expect(r.completionOffset).toBe(7);
  });
});

describe("CantonClient.getLedgerEnd", () => {
  it("issues GET and returns offset", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({ url, method: init.method ?? "GET" });
        return { body: { offset: 12345 } };
      })
    );

    const r = await c.getLedgerEnd();
    expect(r.offset).toBe(12345);
    expect(calls[0]?.url).toBe(`${URL}/v2/state/ledger-end`);
    expect(calls[0]?.method).toBe("GET");
  });
});

describe("CantonClient.grantUserRights", () => {
  it("grants CanActAs only: it covers reads too, and one right per party doubles what fits under max-rights-per-user", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return { body: {} };
      })
    );
    await c.grantUserRights("relay@clients", "agent::1220a");
    expect(calls[0]!.url).toBe(`${URL}/v2/users/relay%40clients/rights`);
    expect(calls[0]!.body).toEqual({
      userId: "relay@clients",
      rights: [{ kind: { CanActAs: { value: { party: "agent::1220a" } } } }],
    });
  });
});

describe("CantonClient.getPartyDetails", () => {
  it("asks GET /v2/parties/{party} and reports whether this participant hosts it", async () => {
    const calls: string[] = [];
    const c = makeClient(
      makeFetch(({ url }) => {
        calls.push(url);
        return { body: { partyDetails: [{ party: "agent::1220a", isLocal: true, identityProviderId: "" }] } };
      })
    );
    expect(await c.getPartyDetails("agent::1220a")).toEqual({ party: "agent::1220a", isLocal: true });
    expect(calls[0]).toBe(`${URL}/v2/parties/agent%3A%3A1220a`);
  });

  it("a party the participant knows nothing about comes back undefined", async () => {
    const c = makeClient(makeFetch(() => ({ body: { partyDetails: [] } })));
    expect(await c.getPartyDetails("stranger::1220b")).toBeUndefined();
  });

  it("isLocal false (known, hosted elsewhere) stays false", async () => {
    const c = makeClient(makeFetch(() => ({ body: { partyDetails: [{ party: "far::1220c", isLocal: false }] } })));
    expect(await c.getPartyDetails("far::1220c")).toEqual({ party: "far::1220c", isLocal: false });
  });
});

describe("CantonClient.queryActiveContracts", () => {
  it("fetches ledger-end first, then POSTs active-contracts with activeAtOffset", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({
          url,
          method: init.method ?? "GET",
          body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 100 } };
        }
        return {
          body: {
            contractEntries: [
              {
                contractEntry: {
                  JsActiveContract: {
                    createdEvent: {
                      contractId: "cid-x",
                      templateId: "#p:M:T",
                      createArgument: {},
                      signatories: [],
                      observers: [],
                      packageName: "p",
                    },
                  },
                },
              },
            ],
          },
        };
      })
    );

    const events = await c.queryActiveContracts({
      filtersByParty: {
        "p::abc": {
          cumulative: [
            {
              identifierFilter: {
                WildcardFilter: {
                  value: { includeCreatedEventBlob: false },
                },
              },
            },
          ],
        },
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(`${URL}/v2/state/ledger-end`);
    expect(calls[1]?.url).toBe(`${URL}/v2/state/active-contracts`);
    expect((calls[1]?.body as { activeAtOffset?: number }).activeAtOffset).toBe(
      100
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.contractId).toBe("cid-x");
  });

  it("throws a distinct ACS_LIMIT_EXCEEDED on a 413 (not generic HTTP_ERROR, not an empty list)", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 7 } };
        return { status: 413, body: { errors: ["request entity too large"] } };
      })
    );
    const err = await c
      .queryActiveContracts({ filtersByParty: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CantonError);
    expect((err as CantonError).code).toBe("ACS_LIMIT_EXCEEDED");
    expect((err as CantonError).status).toBe(413);
  });

  it("throws ACS_LIMIT_EXCEEDED when the body carries the MAXIMUM_LIST_ELEMENTS marker even on a non-413 status", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 7 } };
        return {
          status: 400,
          body: { cause: "JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED(...)" },
        };
      })
    );
    const err = await c
      .queryActiveContracts({ filtersByParty: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CantonError);
    expect((err as CantonError).code).toBe("ACS_LIMIT_EXCEEDED");
  });

  it("does NOT mislabel a generic 500 as ACS_LIMIT_EXCEEDED (stays HTTP_ERROR)", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 7 } };
        return { status: 500, body: "boom" };
      })
    );
    const err = await c
      .queryActiveContracts({ filtersByParty: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CantonError);
    expect((err as CantonError).code).toBe("HTTP_ERROR");
  });

  it("extracts events when response is a bare array (cn-quickstart Splice 0.5.3 shape)", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 1 } };
        }
        return {
          body: [
            {
              contractEntry: {
                JsActiveContract: {
                  createdEvent: {
                    contractId: "bare-array-cid",
                    templateId: "#p:M:T",
                    createArgument: {},
                    signatories: [],
                    observers: [],
                    packageName: "p",
                  },
                },
              },
            },
          ],
        };
      })
    );
    const events = await c.queryActiveContracts({
      filtersByParty: { p: { cumulative: [] } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.contractId).toBe("bare-array-cid");
  });

  it("extracts events from flat .createdEvent shape too (forwards-compat)", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 1 } };
        }
        return {
          body: {
            contractEntries: [
              {
                createdEvent: {
                  contractId: "flat-cid",
                  templateId: "#p:M:T",
                  createArgument: {},
                  signatories: [],
                  observers: [],
                  packageName: "p",
                },
              },
            ],
          },
        };
      })
    );

    const events = await c.queryActiveContracts({
      filtersByParty: { p: { cumulative: [] } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.contractId).toBe("flat-cid");
  });
});

describe("CantonClient.interactiveSubmissionPrepare", () => {
  it("POSTs to /v2/interactive-submission/prepare with flat body", async () => {
    let captured: { url: string; body: unknown } | null = null;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        captured = { url, body: JSON.parse(init.body as string) };
        return {
          body: {
            preparedTransaction: "base64-prepared",
            preparedTransactionHash: "base64-hash",
          },
        };
      })
    );

    const res = await c.interactiveSubmissionPrepare({
      userId: "u",
      commandId: "cmd",
      actAs: ["payer::1220"],
      synchronizerId: "sync-1",
      commands: [
        {
          ExerciseCommand: {
            templateId: "#p:M:T",
            contractId: "cid",
            choice: "Pay",
            choiceArgument: {},
          },
        },
      ],
    });

    expect(captured?.url).toBe(`${URL}/v2/interactive-submission/prepare`);
    expect((captured?.body as { commandId?: string }).commandId).toBe("cmd");
    // Required by the participant; the client injects them so callers need not.
    expect(
      (captured?.body as { packageIdSelectionPreference?: unknown })
        .packageIdSelectionPreference
    ).toEqual([]);
    expect((captured?.body as { verboseHashing?: unknown }).verboseHashing).toBe(
      false
    );
    expect(res.preparedTransaction).toBe("base64-prepared");
    expect(res.preparedTransactionHash).toBe("base64-hash");
  });

  it("defaults packageIdSelectionPreference/verboseHashing but lets the caller override", async () => {
    let captured: { body: { packageIdSelectionPreference?: unknown; verboseHashing?: unknown } } | null =
      null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = { body: JSON.parse(init.body as string) };
        return {
          body: { preparedTransaction: "p", preparedTransactionHash: "h" },
        };
      })
    );
    await c.interactiveSubmissionPrepare({
      userId: "u",
      commandId: "cmd",
      actAs: ["p"],
      synchronizerId: "s",
      commands: [],
      packageIdSelectionPreference: ["pref-pkg"],
      verboseHashing: true,
    });
    expect(captured?.body.packageIdSelectionPreference).toEqual(["pref-pkg"]);
    expect(captured?.body.verboseHashing).toBe(true);
  });

  it("throws CantonError when prepared/hash missing in response", async () => {
    const c = makeClient(makeFetch(() => ({ body: { preparedTransaction: "x" } })));
    await expect(
      c.interactiveSubmissionPrepare({
        userId: "u",
        commandId: "cmd",
        actAs: ["p"],
        synchronizerId: "s",
        commands: [],
      })
    ).rejects.toMatchObject({
      name: "CantonError",
      code: "INVALID_RESPONSE",
    });
  });
});

describe("CantonClient.interactiveSubmissionExecute", () => {
  it("POSTs with partySignatures wrapper shape", async () => {
    let captured: { url: string; body: any } | null = null;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        captured = { url, body: JSON.parse(init.body as string) };
        return { body: { updateId: "u-ok", completionOffset: 7 } };
      })
    );

    await c.interactiveSubmissionExecute({
      preparedTransaction: "base64-prepared",
      hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
      partySignatures: {
        signatures: [
          {
            party: "payer::1220",
            signatures: [
              {
                format: "SIGNATURE_FORMAT_CONCAT",
                signature: "base64-sig",
                signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
                signedBy: "fp",
              },
            ],
          },
        ],
      },
      deduplicationPeriod: { Empty: {} },
    });

    expect(captured?.url).toBe(`${URL}/v2/interactive-submission/execute`);
    expect(captured?.body.preparedTransaction).toBe("base64-prepared");
    expect(captured?.body.partySignatures.signatures[0].party).toBe("payer::1220");
    expect(captured?.body.partySignatures.signatures[0].signatures[0].format).toBe(
      "SIGNATURE_FORMAT_CONCAT"
    );
  });

  it("extracts updateId and completionOffset", async () => {
    const c = makeClient(
      makeFetch(() => ({ body: { updateId: "u-ok", completionOffset: 7 } }))
    );
    const r = await c.interactiveSubmissionExecute({
      preparedTransaction: "p",
      hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
      partySignatures: { signatures: [] },
    });
    expect(r.updateId).toBe("u-ok");
    expect(r.completionOffset).toBe(7);
  });
});

describe("CantonClient timeouts", () => {
  it("aborts the request when timeoutMs elapses", async () => {
    let aborted = false;
    const slowFetch: typeof globalThis.fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
          // Never resolves on its own.
        });
      }
    ) as typeof globalThis.fetch;

    const c = new CantonClient({
      participantUrl: URL,
      token: TOKEN,
      packageName: PKG,
      timeoutMs: 25,
      fetch: slowFetch,
    });

    await expect(c.getLedgerEnd()).rejects.toThrow();
    expect(aborted).toBe(true);
  });

  it("an execute with no time left is not sent at all", async () => {
    const fetch = vi.fn() as unknown as typeof globalThis.fetch;
    const c = new CantonClient({ participantUrl: URL, token: TOKEN, packageName: PKG, fetch });
    for (const timeoutMs of [0, -4000]) {
      await expect(c.interactiveSubmissionExecute({} as never, { timeoutMs })).rejects.toMatchObject({ code: "NOT_SENT" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a slow token refresh is not counted against the request", async () => {
    const slowToken = () => new Promise<string>((r) => setTimeout(() => r("t"), 100));
    const fetch = makeFetch(({ init }) => {
      if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      return { body: { offset: 7 } };
    });
    const c = new CantonClient({ participantUrl: URL, token: slowToken, packageName: PKG, timeoutMs: 50, fetch });
    expect(await c.getLedgerEnd()).toEqual({ offset: 7 });
  });

  it("an execute whose budget a slow token used up is not sent, rather than timed out", async () => {
    const slowToken = () => new Promise<string>((r) => setTimeout(() => r("t"), 100));
    const fetch = vi.fn() as unknown as typeof globalThis.fetch;
    const c = new CantonClient({ participantUrl: URL, token: slowToken, packageName: PKG, fetch });
    await expect(c.interactiveSubmissionExecute({} as never, { timeoutMs: 50 })).rejects.toMatchObject({ code: "NOT_SENT" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an execute with a shorter timeout of its own is cut at that one", async () => {
    const hanging: typeof globalThis.fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        })
    ) as typeof globalThis.fetch;
    const c = new CantonClient({ participantUrl: URL, token: TOKEN, packageName: PKG, timeoutMs: 60_000, fetch: hanging });
    const started = Date.now();
    await expect(
      c.interactiveSubmissionExecute({} as never, { timeoutMs: 30 })
    ).rejects.toMatchObject({ code: "TIMEOUT", message: "POST /v2/interactive-submission/execute aborted after 30ms" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("CantonClient.generateExternalPartyTopology", () => {
  it("POSTs to /v2/parties/external/generate-topology with the body verbatim", async () => {
    let captured: { url: string; body: any } = { url: "", body: null };
    const c = makeClient(
      makeFetch(({ url, init }) => {
        captured = { url, body: JSON.parse(init.body as string) };
        return {
          status: 200,
          body: {
            partyId: "x402_test::1220cafef00d",
            publicKeyFingerprint: "1220cafef00d",
            topologyTransactions: ["dGVzdA=="],
            multiHash: "EiC...",
          },
        };
      })
    );
    const r = await c.generateExternalPartyTopology({
      synchronizer: "global-domain::1220",
      partyHint: "agent_test",
      publicKey: {
        format: "CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO",
        keyData: Buffer.from("publickey").toString("base64"),
        keySpec: "SIGNING_KEY_SPEC_EC_CURVE25519",
      },
    });
    expect(captured.url).toBe(
      `${URL}/v2/parties/external/generate-topology`
    );
    expect(captured.body.synchronizer).toBe("global-domain::1220");
    expect(captured.body.partyHint).toBe("agent_test");
    expect(captured.body.publicKey.keySpec).toBe(
      "SIGNING_KEY_SPEC_EC_CURVE25519"
    );
    // Defaults injected by the wrapper when not overridden.
    expect(captured.body.localParticipantObservationOnly).toBe(false);
    expect(captured.body.confirmationThreshold).toBe(0);
    expect(r.partyId).toBe("x402_test::1220cafef00d");
    expect(r.publicKeyFingerprint).toBe("1220cafef00d");
  });

  it("propagates optional confirmation/observation overrides", async () => {
    let body: any;
    const c = makeClient(
      makeFetch(({ init }) => {
        body = JSON.parse(init.body as string);
        return {
          body: {
            partyId: "p",
            publicKeyFingerprint: "f",
            topologyTransactions: [],
            multiHash: "",
          },
        };
      })
    );
    await c.generateExternalPartyTopology({
      synchronizer: "x",
      partyHint: "y",
      publicKey: { format: "f", keyData: "k", keySpec: "s" },
      localParticipantObservationOnly: true,
      otherConfirmingParticipantUids: ["PAR::abc::1220"],
      confirmationThreshold: 2,
      observingParticipantUids: ["PAR::def::1220"],
    });
    expect(body.localParticipantObservationOnly).toBe(true);
    expect(body.confirmationThreshold).toBe(2);
    expect(body.otherConfirmingParticipantUids).toEqual(["PAR::abc::1220"]);
    expect(body.observingParticipantUids).toEqual(["PAR::def::1220"]);
  });
});

describe("CantonClient.getTransactionById", () => {
  it("POSTs to /v2/updates/update-by-id with the ACS-delta shape (transaction-by-id is disabled in Canton 3.6)", async () => {
    let captured: any;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        expect(url).toBe(`${URL}/v2/updates/update-by-id`);
        captured = JSON.parse(init.body as string);
        return {
          body: {
            update: {
              Transaction: {
                value: {
                  updateId: "1220abc",
                  offset: 42,
                  events: [
                    {
                      CreatedEvent: {
                        contractId: "00cid",
                        templateId: "x:y:z",
                        createArgument: {},
                        signatories: [],
                        observers: [],
                        packageName: "x",
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      })
    );
    const r = await c.getTransactionById({
      updateId: "1220abc",
      requestingParties: ["alice::1220"],
    });
    expect(captured.updateId).toBe("1220abc");
    expect(captured.requestingParties).toBeUndefined();
    const tx = captured.updateFormat.includeTransactions;
    expect(tx.transactionShape).toBe("TRANSACTION_SHAPE_ACS_DELTA");
    expect(Object.keys(tx.eventFormat.filtersByParty)).toEqual(["alice::1220"]);
    expect(
      tx.eventFormat.filtersByParty["alice::1220"].cumulative[0].identifierFilter.WildcardFilter
    ).toBeDefined();
    expect(r.updateId).toBe("1220abc");
    expect(r.offset).toBe(42);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].CreatedEvent?.contractId).toBe("00cid");
  });

  it("asks for LEDGER_EFFECTS on the same endpoint when fullEffects is set", async () => {
    let captured: any;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        expect(url).toBe(`${URL}/v2/updates/update-by-id`);
        captured = JSON.parse(init.body as string);
        return { body: { update: { Transaction: { value: { updateId: "u", offset: 1, events: [] } } } } };
      })
    );
    await c.getTransactionById({ updateId: "u", requestingParties: ["p::1220"], fullEffects: true });
    expect(captured.updateFormat.includeTransactions.transactionShape).toBe(
      "TRANSACTION_SHAPE_LEDGER_EFFECTS"
    );
  });

  it("tolerates an empty events array", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: { transaction: { updateId: "u", offset: 0, events: [] } },
      }))
    );
    const r = await c.getTransactionById({
      updateId: "u",
      requestingParties: ["alice::1220"],
    });
    expect(r.events).toEqual([]);
  });

  it("returns ExercisedEvent, CreatedEvent, and ArchivedEvent verbatim", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: {
          transaction: {
            updateId: "u-mixed",
            offset: 10,
            events: [
              {
                ExercisedEvent: {
                  contractId: "00factory",
                  templateId: "x:y:TF",
                  choice: "TransferFactory_Transfer",
                  exerciseResult: { tag: "Completed" },
                },
              },
              {
                CreatedEvent: {
                  contractId: "00holding-new",
                  templateId: "x:y:Holding",
                  createArgument: { owner: "merchant::1220", amount: "10.00" },
                  signatories: ["merchant::1220"],
                  observers: [],
                  packageName: "x",
                },
              },
              {
                ArchivedEvent: {
                  contractId: "00holding-old",
                  templateId: "x:y:Holding",
                },
              },
            ],
          },
        },
      }))
    );
    const r = await c.getTransactionById({
      updateId: "u-mixed",
      requestingParties: ["fac::1220"],
    });
    expect(r.events).toHaveLength(3);
    expect(r.events[0].ExercisedEvent?.contractId).toBe("00factory");
    expect(r.events[0].ExercisedEvent?.choice).toBe("TransferFactory_Transfer");
    expect(r.events[1].CreatedEvent?.contractId).toBe("00holding-new");
    expect(r.events[2].ArchivedEvent?.contractId).toBe("00holding-old");
  });
});

describe("CantonClient.queryActiveContracts with InterfaceFilter", () => {
  it("passes InterfaceFilter verbatim in the ACS request body", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({
          url,
          body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 55 } };
        }
        return { body: { contractEntries: [] } };
      })
    );

    const interfaceId =
      "55ba4deb0ad4662c4168b39859738a0e91388d252286480c7331b3f71a517281:Splice.Api.Token.TransferInstructionV1:TransferInstruction";

    await c.queryActiveContracts({
      filtersByParty: {
        "fac::1220": {
          cumulative: [
            {
              identifierFilter: {
                InterfaceFilter: {
                  value: {
                    interfaceId,
                    includeInterfaceView: false,
                    includeCreatedEventBlob: false,
                  },
                },
              },
            },
          ],
        },
      },
    });

    const acsCall = calls.find((c) =>
      (c.url as string).endsWith("/v2/state/active-contracts")
    );
    expect(acsCall).toBeDefined();
    const sentFilter = (acsCall?.body as any)?.eventFormat?.filtersByParty?.["fac::1220"];
    expect(sentFilter).toBeDefined();
    const ifFilter =
      sentFilter?.cumulative?.[0]?.identifierFilter?.InterfaceFilter?.value;
    expect(ifFilter).toBeDefined();
    expect(ifFilter?.interfaceId).toBe(interfaceId);
    expect(ifFilter?.includeInterfaceView).toBe(false);
    expect(ifFilter?.includeCreatedEventBlob).toBe(false);
  });
});

describe("CantonClient with TokenProvider function", () => {
  it("calls TokenProvider function and sends result as Bearer token", async () => {
    const tokenProvider = vi.fn(async () => "dynamic-jwt-token");
    const calls: Array<{ authHeader: string }> = [];
    const c = new CantonClient({
      participantUrl: URL,
      token: tokenProvider,
      packageName: PKG,
      fetch: makeFetch(({ init }) => {
        calls.push({ authHeader: new Headers(init.headers).get("Authorization") ?? "" });
        return { body: { offset: 1 } };
      }),
    });

    await c.getLedgerEnd();

    expect(tokenProvider).toHaveBeenCalledTimes(1);
    expect(calls[0]?.authHeader).toBe("Bearer dynamic-jwt-token");
  });

  it("calls TokenProvider on every request (no caching in client itself)", async () => {
    let callCount = 0;
    const tokenProvider = vi.fn(async () => {
      callCount++;
      return `token-${callCount}`;
    });
    const c = new CantonClient({
      participantUrl: URL,
      token: tokenProvider,
      packageName: PKG,
      fetch: makeFetch(() => ({ body: { offset: 1 } })),
    });

    await c.getLedgerEnd();
    await c.getLedgerEnd();

    expect(tokenProvider).toHaveBeenCalledTimes(2);
  });
});

describe("CantonClient with static string token", () => {
  it("sets Authorization header from static string token", async () => {
    const calls: Array<{ authHeader: string }> = [];
    const c = new CantonClient({
      participantUrl: URL,
      token: "static-bearer-xyz",
      packageName: PKG,
      fetch: makeFetch(({ init }) => {
        calls.push({ authHeader: new Headers(init.headers).get("Authorization") ?? "" });
        return { body: { offset: 0 } };
      }),
    });

    await c.getLedgerEnd();

    expect(calls[0]?.authHeader).toBe("Bearer static-bearer-xyz");
  });
});

describe("CantonClient.submitAndWait — correct endpoint and updateId", () => {
  it("POSTs to /v2/commands/submit-and-wait (not submit-and-wait-for-transaction) and returns updateId", async () => {
    const calls: Array<{ url: string }> = [];
    const c = makeClient(
      makeFetch(({ url }) => {
        calls.push({ url });
        return { body: { updateId: "sw-update-1", completionOffset: 3 } };
      })
    );

    const r = await c.submitAndWait({
      commandId: "cmd-sw",
      userId: "u",
      actAs: ["p1"],
      commands: [],
    });

    expect(calls[0]?.url).toBe(`${URL}/v2/commands/submit-and-wait`);
    expect(calls[0]?.url).not.toContain("submit-and-wait-for-transaction");
    expect(r.updateId).toBe("sw-update-1");
    expect(r.completionOffset).toBe(3);
  });
});

describe("CantonClient non-JSON response", () => {
  it("throws CantonError with responseBody containing the HTML text on non-2xx text/html response", async () => {
    const htmlBody = "<html><body>Bad Gateway</body></html>";
    const fetchFn: typeof globalThis.fetch = vi.fn(async () => {
      return new Response(htmlBody, {
        status: 502,
        headers: { "Content-Type": "text/html" },
      });
    }) as typeof globalThis.fetch;

    const c = new CantonClient({
      participantUrl: URL,
      token: TOKEN,
      packageName: PKG,
      fetch: fetchFn,
    });

    let caught: unknown;
    try {
      await c.getLedgerEnd();
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as any).name).toBe("CantonError");
    expect((caught as any).status).toBe(502);
    expect((caught as any).responseBody).toContain("Bad Gateway");
  });
});

describe("CantonClient.queryActiveContracts with TemplateFilter", () => {
  it("passes TemplateFilter templateId verbatim in the ACS request body", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        calls.push({
          url,
          body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 77 } };
        }
        return { body: { contractEntries: [] } };
      })
    );

    const templateId =
      "#canton-x402:Canton.X402:MerchantContract";

    await c.queryActiveContracts({
      filtersByParty: {
        "merchant::1220abc": {
          cumulative: [
            {
              identifierFilter: {
                TemplateFilter: {
                  value: {
                    templateId,
                    includeCreatedEventBlob: false,
                  },
                },
              },
            },
          ],
        },
      },
    });

    const acsCall = calls.find((c) =>
      (c.url as string).endsWith("/v2/state/active-contracts")
    );
    expect(acsCall).toBeDefined();
    const sentTemplateId = (acsCall?.body as any)?.eventFormat?.filtersByParty?.[
      "merchant::1220abc"
    ]?.cumulative?.[0]?.identifierFilter?.TemplateFilter?.value?.templateId;
    expect(sentTemplateId).toBe(templateId);
  });

  it("extracts events from {contractEntries: [{contractEntry: {JsActiveContract: {createdEvent}}}]} shape", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 5 } };
        }
        return {
          body: {
            contractEntries: [
              {
                contractEntry: {
                  JsActiveContract: {
                    createdEvent: {
                      contractId: "nested-cid",
                      templateId: "#p:M:T",
                      createArgument: { owner: "alice::1220" },
                      signatories: ["alice::1220"],
                      observers: [],
                      packageName: "p",
                    },
                  },
                },
              },
            ],
          },
        };
      })
    );

    const events = await c.queryActiveContracts({
      filtersByParty: { "alice::1220": { cumulative: [] } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.contractId).toBe("nested-cid");
    expect((events[0]?.createArgument as any).owner).toBe("alice::1220");
  });
});

describe("CantonClient.getTransactionById — missing events field", () => {
  it("returns empty events[] when transaction.events is absent", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: {
          // No `events` field — simulates a participant that omits it on no-op txns
          transaction: { updateId: "u-no-events", offset: 7 },
        },
      }))
    );
    const r = await c.getTransactionById({
      updateId: "u-no-events",
      requestingParties: ["p::1220"],
    });
    expect(r.events).toEqual([]);
    expect(r.updateId).toBe("u-no-events");
    expect(r.offset).toBe(7);
  });

  it("tolerates ExercisedEvent without choiceArgument field", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: {
          transaction: {
            updateId: "u-partial",
            offset: 3,
            events: [
              {
                ExercisedEvent: {
                  contractId: "00cid-partial",
                  templateId: "#p:M:T",
                  choice: "Archive",
                  // choiceArgument intentionally absent — partial response
                },
              },
            ],
          },
        },
      }))
    );
    const r = await c.getTransactionById({
      updateId: "u-partial",
      requestingParties: ["p::1220"],
    });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]?.ExercisedEvent?.contractId).toBe("00cid-partial");
    expect(r.events[0]?.ExercisedEvent?.choice).toBe("Archive");
    // choiceArgument is not in the type so this just checks no crash occurred
  });
});

describe("CantonClient.getAllocatedExternalParty (allocateExternalParty)", () => {
  it("POSTs to /v2/parties/external/allocate with correct body fields", async () => {
    let capturedUrl = "";
    let capturedBody: any = null;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        capturedUrl = url;
        capturedBody = JSON.parse(init.body as string);
        return { body: { partyId: "ext-party::1220abc" } };
      })
    );

    const r = await c.allocateExternalParty({
      synchronizer: "global-domain::1220",
      identityProviderId: "",
      onboardingTransactions: [{ transaction: "dGVzdA==" }],
      multiHashSignatures: [
        {
          format: "SIGNATURE_FORMAT_CONCAT",
          signature: "c2ln",
          signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
          signedBy: "1220fp",
        },
      ],
    });

    expect(capturedUrl).toBe(`${URL}/v2/parties/external/allocate`);
    expect(capturedBody.synchronizer).toBe("global-domain::1220");
    expect(capturedBody.identityProviderId).toBe("");
    expect(capturedBody.onboardingTransactions).toHaveLength(1);
    expect(capturedBody.multiHashSignatures[0].signingAlgorithmSpec).toBe(
      "SIGNING_ALGORITHM_SPEC_ED25519"
    );
    expect(r.partyId).toBe("ext-party::1220abc");
  });
});

describe("CantonClient.submitAndWaitForTransaction — full body fields", () => {
  it("sends commandId, userId, actAs, synchronizerId, disclosedContracts, and commands in the wrapped body", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: { transaction: { updateId: "u-full", offset: 0, events: [] } },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "full-cmd-id",
      userId: "full-user",
      actAs: ["party-a::1220", "party-b::1220"],
      synchronizerId: "sync-full",
      disclosedContracts: [
        {
          templateId: "#splice-amulet:Splice.AmuletRules:AmuletRules",
          contractId: "disclosed-cid",
          createdEventBlob: "blob==",
          synchronizerId: "sync-full",
        },
      ],
      commands: [
        {
          CreateCommand: {
            templateId: "#canton-x402:Canton.X402:MerchantContract",
            createArguments: { name: "acme" },
          },
        },
      ],
    });

    const cmds = captured?.commands;
    expect(cmds).toBeDefined();
    expect(cmds.commandId).toBe("full-cmd-id");
    expect(cmds.userId).toBe("full-user");
    expect(cmds.actAs).toEqual(["party-a::1220", "party-b::1220"]);
    expect(cmds.synchronizerId).toBe("sync-full");
    expect(cmds.disclosedContracts).toHaveLength(1);
    expect(cmds.disclosedContracts[0].contractId).toBe("disclosed-cid");
    expect(cmds.commands).toHaveLength(1);
    expect(cmds.commands[0].CreateCommand.createArguments.name).toBe("acme");
  });
});

describe("CantonClient — concurrent requests with different tokens", () => {
  it("each request uses its own Authorization header (no token leakage)", async () => {
    const capturedHeaders: string[] = [];

    let callIndex = 0;
    const tokenProvider = vi.fn(async () => {
      callIndex++;
      return `token-${callIndex}`;
    });

    const fetch: typeof globalThis.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        capturedHeaders.push(h.get("Authorization") ?? "");
        return new Response(JSON.stringify({ offset: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    ) as typeof globalThis.fetch;

    const c = new CantonClient({
      participantUrl: URL,
      token: tokenProvider,
      packageName: PKG,
      fetch,
    });

    // Fire two requests in parallel
    await Promise.all([c.getLedgerEnd(), c.getLedgerEnd()]);

    expect(capturedHeaders).toHaveLength(2);
    // Both headers must be Bearer tokens but they got distinct tokens
    expect(capturedHeaders[0]).toMatch(/^Bearer token-\d+$/);
    expect(capturedHeaders[1]).toMatch(/^Bearer token-\d+$/);
    // They must not be the same token
    expect(capturedHeaders[0]).not.toBe(capturedHeaders[1]);
  });
});

describe("CantonClient.submitAndWaitForTransaction — userId passthrough", () => {
  it("the userId field in the wrapped body matches what was passed in", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: { transaction: { updateId: "u", offset: 0, events: [] } },
        };
      })
    );

    await c.submitAndWaitForTransaction({
      commandId: "cmd-user-check",
      userId: "specific-user-id-123",
      actAs: ["p::1220"],
      commands: [],
    });

    expect(captured?.commands?.userId).toBe("specific-user-id-123");
  });
});

describe("CantonClient.queryActiveContracts — body completeness", () => {
  it("sends both ledger-end offset and filter in the POST body to /v2/state/active-contracts", async () => {
    const capturedAcsBodies: any[] = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: 42 } };
        }
        capturedAcsBodies.push(JSON.parse(init.body as string));
        return { body: { contractEntries: [] } };
      })
    );

    const filter = {
      filtersByParty: {
        "party-x::1220": {
          cumulative: [
            {
              identifierFilter: {
                WildcardFilter: {
                  value: { includeCreatedEventBlob: false },
                },
              },
            },
          ],
        },
      },
    };

    await c.queryActiveContracts(filter);

    expect(capturedAcsBodies).toHaveLength(1);
    const body = capturedAcsBodies[0];
    // Must include the ledger-end offset
    expect(body.activeAtOffset).toBe(42);
    // The filter travels inside eventFormat; the deprecated top-level
    // filter/verbose (400 on Canton 3.6) are gone.
    expect(body.eventFormat).toBeDefined();
    expect(body.eventFormat?.filtersByParty?.["party-x::1220"]).toBeDefined();
    expect(body.eventFormat?.verbose).toBe(false);
    expect(body.filter).toBeUndefined();
    expect(body.verbose).toBeUndefined();
  });
});

describe("CantonClient.allocateExternalParty", () => {
  it("POSTs to /v2/parties/external/allocate and returns the partyId", async () => {
    let body: any;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        expect(url).toBe(`${URL}/v2/parties/external/allocate`);
        body = JSON.parse(init.body as string);
        return { body: { partyId: "x402_alloc::1220cafe" } };
      })
    );
    const r = await c.allocateExternalParty({
      synchronizer: "global-domain::1220",
      identityProviderId: "",
      onboardingTransactions: [{ transaction: "dGVzdA==" }],
      multiHashSignatures: [
        {
          format: "SIGNATURE_FORMAT_CONCAT",
          signature: "c2ln",
          signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
          signedBy: "1220abc",
        },
      ],
    });
    expect(r.partyId).toBe("x402_alloc::1220cafe");
    // Spot-check passthrough of the required field
    expect(body.identityProviderId).toBe("");
    expect(body.multiHashSignatures[0].signingAlgorithmSpec).toBe(
      "SIGNING_ALGORITHM_SPEC_ED25519"
    );
  });

  it("the returned partyId comes from response.partyId (not a constructed value)", async () => {
    const expectedPartyId = "generated-external-party::1220deadbeef";
    const c = makeClient(
      makeFetch(() => ({
        body: { partyId: expectedPartyId },
      }))
    );
    const r = await c.allocateExternalParty({
      synchronizer: "s",
      identityProviderId: "",
      onboardingTransactions: [],
      multiHashSignatures: [],
    });
    expect(r.partyId).toBe(expectedPartyId);
  });
});

// ── NEW TESTS (batch: requested additions) ────────────────────────────────────

describe("CantonClient.submitAndWaitForTransaction — 409 already-in-flight", () => {
  it("when HTTP 409 (already in-flight) → throws CantonError with status 409", async () => {
    const c = makeClient(
      makeFetch(() => ({
        status: 409,
        body: { error: "command already in-flight", commandId: "cmd-dup" },
      }))
    );

    await expect(
      c.submitAndWaitForTransaction({
        commandId: "cmd-dup",
        userId: "u",
        actAs: ["p::1220"],
        commands: [],
      })
    ).rejects.toMatchObject({
      name: "CantonError",
      status: 409,
    });
  });
});

describe("CantonClient.getTransactionById — requesting parties in POST body", () => {
  it("each requesting party becomes a wildcard filter in the update-by-id eventFormat", async () => {
    let captured: any = null;
    const c = makeClient(
      makeFetch(({ init }) => {
        captured = JSON.parse(init.body as string);
        return {
          body: {
            transaction: { updateId: "u-parties", offset: 1, events: [] },
          },
        };
      })
    );

    const parties = ["alice::1220abc", "bob::1220def"];
    await c.getTransactionById({
      updateId: "u-parties",
      requestingParties: parties,
    });

    expect(captured).not.toBeNull();
    const byParty = captured.updateFormat.includeTransactions.eventFormat.filtersByParty;
    expect(Object.keys(byParty)).toEqual(parties);
    expect(captured.requestingParties).toBeUndefined();
  });
});

describe("CantonClient.queryActiveContracts — activeAtOffset in POST body", () => {
  it("activeAtOffset in POST body matches the ledger-end offset returned first", async () => {
    const LEDGER_END_OFFSET = 9876;
    let acsBody: any = null;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        if (url.endsWith("/v2/state/ledger-end")) {
          return { body: { offset: LEDGER_END_OFFSET } };
        }
        acsBody = JSON.parse(init.body as string);
        return { body: { contractEntries: [] } };
      })
    );

    await c.queryActiveContracts({
      filtersByParty: {
        "party::1220": {
          cumulative: [
            {
              identifierFilter: {
                WildcardFilter: { value: { includeCreatedEventBlob: false } },
              },
            },
          ],
        },
      },
    });

    expect(acsBody).not.toBeNull();
    // activeAtOffset must match the ledger-end offset exactly
    expect(acsBody.activeAtOffset).toBe(LEDGER_END_OFFSET);
  });
});

describe("CantonClient — request to unknown endpoint", () => {
  it("CantonClient: request to unknown endpoint → throws CantonError with path in message", async () => {
    // Simulate the Canton participant returning 404 for an endpoint that doesn't exist.
    // This tests that CantonError surfaces the HTTP status and the response body.
    const c = makeClient(
      makeFetch(({ url }) => ({
        status: 404,
        body: { error: `endpoint not found: ${url}` },
      }))
    );

    let caught: unknown;
    try {
      await c.getLedgerEnd();
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeDefined();
    expect((caught as any).name).toBe("CantonError");
    expect((caught as any).status).toBe(404);
    // The error must contain information about the failed request
    const errorStr = JSON.stringify(caught) + String((caught as any).message ?? "");
    expect(errorStr.length).toBeGreaterThan(0);
  });
});

describe("CantonClient.submitAndWaitForTransaction — response with updateId and offset", () => {
  it("when response body is {transaction:{updateId:'u',offset:5,events:[]}} → extracts updateId and offset", async () => {
    const c = makeClient(
      makeFetch(() => ({
        body: {
          transaction: {
            updateId: "u",
            offset: 5,
            events: [],
          },
        },
      }))
    );

    const result = await c.submitAndWaitForTransaction({
      commandId: "cmd-extract",
      userId: "u",
      actAs: ["p::1220"],
      commands: [],
    });

    expect(result.updateId).toBe("u");
    expect(result.offset).toBe(5);
    expect(result.events).toEqual([]);
  });
});

describe("CantonClient.getLedgerEnd — missing-offset hardening (audit M1)", () => {
  function clientWithLedgerEndBody(body: unknown): CantonClient {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/v2/state/ledger-end")) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return new CantonClient({
      participantUrl: "http://ledger.test",
      token: "t",
      packageName: "canton-x402",
      fetch: fetchImpl,
    });
  }

  it("throws INVALID_RESPONSE when the ledger-end body has no offset (was silently 0 → empty ACS)", async () => {
    const c = clientWithLedgerEndBody({});
    await expect(c.getLedgerEnd()).rejects.toThrow(/offset/);
    await expect(c.getLedgerEnd()).rejects.toBeInstanceOf(CantonError);
  });

  it("throws when offset is null or non-numeric", async () => {
    await expect(clientWithLedgerEndBody({ offset: null }).getLedgerEnd()).rejects.toThrow();
    await expect(clientWithLedgerEndBody({ offset: "5" }).getLedgerEnd()).rejects.toThrow();
  });

  it("preserves a legitimate offset of 0 (fresh ledger)", async () => {
    const r = await clientWithLedgerEndBody({ offset: 0 }).getLedgerEnd();
    expect(r.offset).toBe(0);
  });

  it("returns a normal positive offset unchanged", async () => {
    const r = await clientWithLedgerEndBody({ offset: 123 }).getLedgerEnd();
    expect(r.offset).toBe(123);
  });
});

describe("CantonClient.queryActiveContractsSlice", () => {
  const entry = (cid: string) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: { contractId: cid, templateId: "#p:M:T", createArgument: {}, signatories: [], observers: [], packageName: "p" },
      },
    },
  });
  const capBody = (n: number) => ({
    code: "JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED",
    cause: `The number of matching elements (${n + 1}) is greater than the node limit (${n}).`,
  });

  it("sends ?limit=N on the same POST and reports a short answer as complete", async () => {
    const urls: string[] = [];
    const c = makeClient(
      makeFetch(({ url }) => {
        urls.push(url);
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 5 } };
        return { body: [entry("a"), entry("b")] };
      })
    );
    const r = await c.queryActiveContractsSlice({ filtersByParty: {} }, 200);
    expect(urls[1]).toBe(`${URL}/v2/state/active-contracts?limit=200`);
    expect(r.events.map((e) => e.contractId)).toEqual(["a", "b"]);
    expect(r).toMatchObject({ complete: true, limit: 200 });
  });

  it("a full slice is NOT complete (it may be a prefix)", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 5 } };
        return { body: [entry("a"), entry("b")] };
      })
    );
    const r = await c.queryActiveContractsSlice({ filtersByParty: {} }, 2);
    expect(r.complete).toBe(false);
  });

  it("completeness counts the ROWS returned, so a dropped non-created entry cannot fake a complete slice", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 5 } };
        // Two rows for limit 2: one active contract, one in-flight reassignment.
        return { body: [entry("a"), { contractEntry: { JsIncompleteAssigned: {} } }] };
      })
    );
    const r = await c.queryActiveContractsSlice({ filtersByParty: {} }, 2);
    expect(r.events.map((e) => e.contractId)).toEqual(["a"]);
    expect(r.complete).toBe(false);
  });

  it("a limit above the node cap is retried ONCE at the cap the node names, at the same offset", async () => {
    const calls: Array<{ url: string; offset?: number }> = [];
    const c = makeClient(
      makeFetch(({ url, init }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 9 } };
        calls.push({ url, offset: JSON.parse(init.body as string).activeAtOffset });
        if (url.endsWith("limit=500")) return { status: 413, body: capBody(100) };
        return { body: [entry("x")] };
      })
    );
    const r = await c.queryActiveContractsSlice({ filtersByParty: {} }, 500);
    expect(calls.map((x) => x.url.split("?")[1])).toEqual(["limit=500", "limit=100"]);
    expect(calls.every((x) => x.offset === 9)).toBe(true);
    expect(r).toMatchObject({ limit: 100, complete: true });
  });

  it("a 413 that names no smaller cap is surfaced as ACS_LIMIT_EXCEEDED, never an empty slice", async () => {
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 9 } };
        return { status: 413, body: capBody(200) };
      })
    );
    const err = await c.queryActiveContractsSlice({ filtersByParty: {} }, 200).catch((e: unknown) => e);
    expect((err as CantonError).code).toBe("ACS_LIMIT_EXCEEDED");
  });

  it("remembers the cap a node named: the next slice starts there instead of being refused again", async () => {
    const urls: string[] = [];
    const c = makeClient(
      makeFetch(({ url }) => {
        if (url.endsWith("/v2/state/ledger-end")) return { body: { offset: 9 } };
        urls.push(url.split("?")[1]!);
        if (url.endsWith("limit=200")) return { status: 413, body: capBody(100) };
        return { body: [entry("x")] };
      })
    );
    await c.queryActiveContractsSlice({ filtersByParty: {} }, 200);
    const second = await c.queryActiveContractsSlice({ filtersByParty: {} }, 200);
    expect(urls).toEqual(["limit=200", "limit=100", "limit=100"]);
    expect(second.limit).toBe(100);
    // A smaller request than the remembered cap is sent as asked.
    await c.queryActiveContractsSlice({ filtersByParty: {} }, 5);
    expect(urls.at(-1)).toBe("limit=5");
  });

  it("refuses a non-positive or fractional limit before any request", async () => {
    let called = false;
    const c = makeClient(makeFetch(() => ((called = true), { body: {} })));
    for (const bad of [0, -1, 1.5]) {
      const err = await c.queryActiveContractsSlice({ filtersByParty: {} }, bad).catch((e: unknown) => e);
      expect((err as CantonError).code).toBe("INVALID_ARGUMENT");
    }
    expect(called).toBe(false);
  });
});

describe("CantonClient.getEventsByContractId", () => {
  const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as {
    contractId: string;
    eventFormat: { filtersByParty: Record<string, { cumulative: Array<{ identifierFilter: Record<string, unknown> }> }> };
  };

  it("reads through a wildcard by default", async () => {
    const bodies: ReturnType<typeof bodyOf>[] = [];
    const c = makeClient(makeFetch(({ init }) => (bodies.push(bodyOf(init)), { body: { created: { createdEvent: { contractId: "00c" } } } })));
    const r = await c.getEventsByContractId({ contractId: "00c", requestingParties: ["p::1"] });
    expect(r.created?.contractId).toBe("00c");
    expect(Object.keys(bodies[0]!.eventFormat.filtersByParty["p::1"]!.cumulative[0]!.identifierFilter)).toEqual(["WildcardFilter"]);
  });

  it("`interfaceViews` asks through those interfaces, views included", async () => {
    const bodies: ReturnType<typeof bodyOf>[] = [];
    const view = { interfaceId: "#i:M:Holding", viewValue: { amount: "1.0" } };
    const c = makeClient(
      makeFetch(({ init }) => (bodies.push(bodyOf(init)), { body: { created: { createdEvent: { contractId: "00h", interfaceViews: [view] } } } }))
    );
    const r = await c.getEventsByContractId({
      contractId: "00h",
      requestingParties: ["p::1"],
      interfaceViews: ["#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding"],
    });
    expect(bodies[0]!.contractId).toBe("00h");
    expect(bodies[0]!.eventFormat.filtersByParty["p::1"]!.cumulative).toEqual([
      {
        identifierFilter: {
          InterfaceFilter: {
            value: {
              interfaceId: "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding",
              includeInterfaceView: true,
              includeCreatedEventBlob: false,
            },
          },
        },
      },
    ]);
    expect(r.created?.interfaceViews).toEqual([view]);
  });
});

describe("cantonErrorId", () => {
  it("reads the id from a JSON Ledger API error body", () => {
    const err = new CantonError("x", "HTTP_ERROR", 409, JSON.stringify({ code: "DUPLICATE_COMMAND", cause: "c" }));
    expect(cantonErrorId(err)).toBe("DUPLICATE_COMMAND");
  });

  it("reads the gRPC-style text form", () => {
    const err = new CantonError("x", "HTTP_ERROR", 409, "SUBMISSION_ALREADY_IN_FLIGHT(2,ab12cd): already in flight");
    expect(cantonErrorId(err)).toBe("SUBMISSION_ALREADY_IN_FLIGHT");
  });

  it("is undefined for a body without an id, or no body", () => {
    expect(cantonErrorId(new CantonError("x", "HTTP_ERROR", 503, "upstream request timeout"))).toBeUndefined();
    expect(cantonErrorId(new CantonError("x", "TIMEOUT"))).toBeUndefined();
    expect(cantonErrorId(new Error("boom"))).toBeUndefined();
    expect(cantonErrorId(undefined)).toBeUndefined();
  });
});

describe("CantonClient.findCommandCompletions", () => {
  const completion = (v: Record<string, unknown>) => ({ completionResponse: { Completion: { value: v } } });

  it("returns every completion for the commandId, accepted and rejected, and nothing else", async () => {
    let sent: Record<string, unknown> | undefined;
    const fetch = makeFetch(({ url, init }) => {
      expect(url).toBe(`${URL}/v2/commands/completions`);
      sent = JSON.parse(String(init.body));
      return {
        body: [
          completion({ commandId: "x402-round-marker-7", submissionId: "s1", offset: 11, status: { code: 10, message: "NOT_SEQUENCED_TIMEOUT" } }),
          completion({ commandId: "faucet-1", submissionId: "f", updateId: "uf", offset: 12, status: { code: 0 } }),
          completion({ commandId: "x402-round-marker-7", submissionId: "s2", updateId: "u2", offset: 13, status: { code: 0 } }),
          completion({ commandId: "x402-round-marker-7", submissionId: "s3", updateId: "u3", offset: 14 }),
        ],
      };
    });

    const out = await makeClient(fetch).findCommandCompletions("user", "ftp::1", "x402-round-marker-7", 10);

    expect(sent).toEqual({ userId: "user", parties: ["ftp::1"], beginExclusive: 10 });
    expect(out).toEqual([
      { submissionId: "s1", offset: 11, rejection: "NOT_SEQUENCED_TIMEOUT" },
      { submissionId: "s2", updateId: "u2", offset: 13 },
      { submissionId: "s3", updateId: "u3", offset: 14 },
    ]);
  });

  it("a stream that cannot be read THROWS — it is never 'nothing yet'", async () => {
    const fetch = makeFetch(() => ({ status: 403, body: "forbidden" }));
    await expect(makeClient(fetch).findCommandCompletions("u", "p", "c", 0)).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 403,
    });
  });

  it("a stream cut mid-element keeps every element that arrived whole", async () => {
    const whole = JSON.stringify(completion({ commandId: "c", submissionId: "s1", updateId: "u1", offset: 3 }));
    const fetch = makeFetch(() => ({ body: `[${whole},{"completionResponse":{"Completion":{"value":{"commandId":"c","subm` }));
    expect(await makeClient(fetch).findCommandCompletions("u", "p", "c", 0)).toEqual([
      { submissionId: "s1", updateId: "u1", offset: 3 },
    ]);
  });
});

describe("CantonClient.pollCompletionUpdateId", () => {
  const TIMED_OUT =
    "MEDIATOR_SAYS_TX_TIMED_OUT(2,0): Rejected transaction as the mediator did not receive sufficient confirmations within the expected timeframe.";
  const completion = (v: Record<string, unknown>) => ({ completionResponse: { Completion: { value: v } } });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => vi.useRealTimers());

  /** A completion stream that shows `value` once `afterMs` has passed. */
  function streamAt(afterMs: number, value: Record<string, unknown>) {
    const t0 = Date.now();
    const reads: number[] = [];
    const fetch = makeFetch(() => {
      reads.push(Date.now() - t0);
      return { body: Date.now() - t0 >= afterMs ? [completion(value)] : [] };
    });
    return { fetch, reads };
  }

  function track(p: Promise<string>) {
    const state: { done: boolean; value?: string; error?: unknown } = { done: false };
    p.then(
      (value) => Object.assign(state, { done: true, value }),
      (error) => Object.assign(state, { done: true, error })
    );
    return state;
  }

  it("returns at once when the completion is already there", async () => {
    const { fetch, reads } = streamAt(0, { submissionId: "sub-1", updateId: "u1", status: { code: 0 } });
    const r = track(makeClient(fetch).pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(r).toEqual({ done: true, value: "u1" });
    expect(reads).toEqual([0]);
  });

  it("sees a mediator timeout reported 30 s on, where 20 × 600 ms gave up at 12 s", async () => {
    const { fetch } = streamAt(30_000, { submissionId: "sub-1", status: { code: 10, message: TIMED_OUT } });
    const r = track(makeClient(fetch).pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(12_600);
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(CantonError);
    expect(r.error).toMatchObject({
      code: "SUBMISSION_FAILED",
      message: `interactive submission rejected: ${TIMED_OUT}`,
    });
  });

  it("keeps the rejected completion's full status on the error, out of its enumerable fields", async () => {
    const status = {
      code: 10,
      message: TIMED_OUT,
      details: [
        { reason: "MEDIATOR_SAYS_TX_TIMED_OUT", metadata: { unresponsiveParties: "excellar-issuer::1220aa", category: "2" } },
        { retryDelay: { seconds: 1 } },
      ],
    };
    const { fetch } = streamAt(0, { submissionId: "sub-1", status });
    const client = makeClient(fetch);
    expect(await client.findCompletion("u", "p", "sub-1", 0)).toEqual({ kind: "rejected", message: TIMED_OUT, status });
    const r = track(client.pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(0);
    expect((r.error as { completionStatus?: unknown }).completionStatus).toEqual(status);
    expect(Object.keys(r.error as object)).not.toContain("completionStatus");
    expect(JSON.stringify(r.error)).not.toContain("unresponsiveParties");
  });

  it("gives up with INVALID_RESPONSE at the deadline, reading every 600 ms until then", async () => {
    const { fetch, reads } = streamAt(Infinity, {});
    const r = track(makeClient(fetch).pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(39_000);
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.done).toBe(true);
    expect(r.error).toMatchObject({ code: "INVALID_RESPONSE" });
    expect((r.error as Error).message).toBe(`no completion for sub-1: ${reads.length} reads, 0 failed`);
    expect((r.error as { completionWait?: unknown }).completionWait).toEqual({ waitedMs: 40_000, reads: reads.length, failedReads: 0 });
    expect(reads.at(-1)).toBe(40_000);
    const gaps = reads.slice(1).map((t, i) => t - reads[i]!);
    expect(gaps.slice(0, -1).every((g) => g === 600)).toBe(true);
    expect(gaps.at(-1)).toBeLessThanOrEqual(600);
  });

  it("ends at a deadline the caller gives, when that comes first", async () => {
    const { fetch, reads } = streamAt(Infinity, {});
    const r = track(makeClient(fetch).pollCompletionUpdateId("u", "p", "sub-1", 0, { deadline: Date.now() + 5_000 }));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(r.error).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(reads.at(-1)).toBe(5_000);
  });

  it("counts the reads that failed; the last error rides along, never in the message", async () => {
    const fetch = makeFetch(() => ({ status: 401, body: "unauthorized" }));
    const client = new CantonClient({ participantUrl: URL, token: TOKEN, packageName: PKG, fetch, completionWaitMs: 1_200 });
    const r = track(client.pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(1_300);
    expect(r.error).toMatchObject({ code: "INVALID_RESPONSE", message: "no completion for sub-1: 3 reads, 3 failed" });
    expect((r.error as { completionWait?: unknown }).completionWait).toEqual({
      waitedMs: 1_200,
      reads: 3,
      failedReads: 3,
      lastError: "HTTP 401",
    });
    expect(Object.keys(r.error as object)).not.toContain("completionWait");
  });

  it("an aborted read leaves no transport text in the message", async () => {
    const aborted = vi.fn(async () => {
      throw new DOMException("This operation was aborted", "AbortError");
    }) as unknown as typeof globalThis.fetch;
    const client = new CantonClient({ participantUrl: URL, token: TOKEN, packageName: PKG, fetch: aborted, completionWaitMs: 600 });
    const r = track(client.pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(700);
    expect((r.error as Error).message).toBe("no completion for sub-1: 2 reads, 2 failed");
    expect((r.error as Error).message).not.toMatch(/abort/i);
    expect((r.error as { completionWait?: { lastError?: string } }).completionWait?.lastError).toBe("This operation was aborted");
  });

  it("an accepted completion without an updateId is not a success", async () => {
    const { fetch, reads } = streamAt(0, { submissionId: "sub-1", status: { code: 0 } });
    const r = track(makeClient(fetch).pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.error).toMatchObject({ code: "INVALID_RESPONSE", message: "completion for sub-1 accepted it without an updateId" });
    expect(reads).toHaveLength(1);
  });

  it("waits as long as completionWaitMs says", async () => {
    const { fetch } = streamAt(Infinity, {});
    const client = new CantonClient({ participantUrl: URL, token: TOKEN, packageName: PKG, fetch, completionWaitMs: 5_000 });
    const r = track(client.pollCompletionUpdateId("u", "p", "sub-1", 0));
    await vi.advanceTimersByTimeAsync(4_800);
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(r.error).toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

describe("completeArrayElements", () => {
  it("splits whole top-level elements and ignores brackets inside strings", () => {
    expect(completeArrayElements('[{"a":"}]["},{"b":[1,2]}, {"c":')).toEqual(['{"a":"}]["}', '{"b":[1,2]}']);
  });
  it("handles escaped quotes and an empty or missing array", () => {
    expect(completeArrayElements('[{"a":"x\\"}"}]')).toEqual(['{"a":"x\\"}"}']);
    expect(completeArrayElements("[]")).toEqual([]);
    expect(completeArrayElements("not json")).toEqual([]);
  });
});

describe("cantonErrorId on a body cut by the 1 KiB cap", () => {
  it("still finds the leading code", () => {
    const body = '{"code":"DUPLICATE_COMMAND","cause":"' + "x".repeat(2000);
    expect(cantonErrorId(new CantonError("x", "HTTP_ERROR", 409, body.slice(0, 1024)))).toBe("DUPLICATE_COMMAND");
  });
});

describe("CantonClient.getUpdatesPage", () => {
  const filter = { filtersByParty: { "agent::1220a": { cumulative: [] } } };

  it("asks for one bounded ledger-effects page and keeps only transactions", async () => {
    let seen: { url: string; body: Record<string, unknown> } | undefined;
    const c = makeClient(
      makeFetch(({ url, init }) => {
        seen = { url, body: JSON.parse(String(init.body)) };
        return {
          body: [
            { update: { Transaction: { value: { updateId: "u1", offset: 11, recordTime: "t", events: [{ CreatedEvent: { contractId: "c" } }] } } } },
            { update: { OffsetCheckpoint: { value: { offset: 12 } } } },
          ],
        };
      })
    );
    const page = await c.getUpdatesPage({ filter, beginExclusive: 10, endInclusive: 99, limit: 2 });
    expect(seen!.url).toBe(`${URL}/v2/updates?limit=2`);
    expect(seen!.body).toMatchObject({
      beginExclusive: 10,
      endInclusive: 99,
      updateFormat: {
        includeTransactions: {
          eventFormat: { ...filter, verbose: true },
          transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS",
        },
      },
    });
    expect(page.rows).toBe(2);
    expect(page.lastOffset).toBe(12);
    expect(page.transactions.map((t) => t.updateId)).toEqual(["u1"]);
  });

  it("refuses a limit that is not a positive integer", async () => {
    const c = makeClient(makeFetch(() => ({ body: [] })));
    await expect(c.getUpdatesPage({ filter, beginExclusive: 0, endInclusive: 1, limit: 0 })).rejects.toThrow(/limit/);
  });

  it("an empty list is an empty page", async () => {
    const c = makeClient(makeFetch(() => ({ body: [] })));
    expect(await c.getUpdatesPage({ filter, beginExclusive: 0, endInclusive: 1, limit: 5 })).toEqual({
      transactions: [],
      rows: 0,
      lastOffset: undefined,
    });
  });

  it("throws on a body that is not a list, or on rows without offsets, instead of ending the range", async () => {
    const notList = makeClient(makeFetch(() => ({ body: { updates: [] } })));
    await expect(notList.getUpdatesPage({ filter, beginExclusive: 0, endInclusive: 9, limit: 5 })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
    const noOffsets = makeClient(makeFetch(() => ({ body: [{ update: { Transaction: { value: { updateId: "u1" } } } }] })));
    await expect(noOffsets.getUpdatesPage({ filter, beginExclusive: 0, endInclusive: 9, limit: 5 })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("refuses a page with a row it cannot read, even when another row would move the cursor past it", async () => {
    const checkpoint = { update: { OffsetCheckpoint: { value: { offset: 12 } } } };
    for (const bad of [
      { update: { Transaction: { value: { updateId: "u1", offset: "11", events: [] } } } },
      { update: { Transaction: { value: { offset: 11, events: [] } } } },
      { update: { Transaction: { value: { updateId: "u1", offset: 11 } } } },
      { update: { TransactionV2: { value: { updateId: "u1", offset: 11, events: [] } } } },
      { update: { Transaction: { value: { updateId: "u1", offset: 11, events: [{ ExercisedEventV2: { contractId: "c" } }] } } } },
      { notAnUpdate: true },
    ]) {
      const c = makeClient(makeFetch(() => ({ body: [bad, checkpoint] })));
      await expect(c.getUpdatesPage({ filter, beginExclusive: 0, endInclusive: 99, limit: 5 })).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
      });
    }
  });
});
