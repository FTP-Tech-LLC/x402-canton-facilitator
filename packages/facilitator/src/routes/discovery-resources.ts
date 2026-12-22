import type { FastifyInstance } from "fastify";
import type { DiscoveryResource, FacilitatorConfig } from "../config.js";

type SearchQuery = {
  query?: string;
  type?: string;
  payTo?: string;
  scheme?: string;
  network?: string;
  extensions?: string;
  limit?: number;
};

function pageLimit(raw: unknown): number {
  const n = Number(raw ?? 20);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 100) : 20;
}

function passesFilters(r: DiscoveryResource, q: SearchQuery): boolean {
  if (q.type && r.type !== q.type) return false;
  // Catalogue entries carry no extensions, so an extensions filter matches none of them.
  if (q.extensions) return false;
  if (!q.payTo && !q.scheme && !q.network) return true;
  return r.accepts.some((entry) => {
    const a = (entry ?? {}) as { payTo?: unknown; scheme?: unknown; network?: unknown };
    return (
      (!q.payTo || a.payTo === q.payTo) &&
      (!q.scheme || a.scheme === q.scheme) &&
      (!q.network || a.network === q.network)
    );
  });
}

function searchText(r: DiscoveryResource): string {
  const m = r.metadata ?? {};
  return [r.resource, m.title, m.description, ...(Array.isArray(m.tags) ? m.tags : [])]
    .filter((s): s is string => typeof s === "string")
    .join(" ")
    .toLowerCase();
}

/**
 * GET /discovery/resources — the x402 "Bazaar" listing of payable resources and
 * their `accepts[]` payment schema. A discovery-driven agent asks the
 * facilitator what it can buy and gets back each resource URL plus the exact
 * payment-requirements to pay for it.
 *
 * Populated from `config.discoveryResources` (operator env
 * `CANTON_X402_DISCOVERY_RESOURCES`). An empty registry returns `items: []`,
 * which is a valid Bazaar and satisfies the conformance contract.
 *
 * Query params: `type` filters by resource transport type; `limit` (clamped to
 * 1..100, default 20) and `offset` paginate.
 *
 * GET /discovery/search — keyword search over the same catalogue: entries are
 * ranked by how many query terms their URL, title, description and tags contain.
 */
export async function registerDiscoveryResourcesRoute(
  app: FastifyInstance,
  config: FacilitatorConfig
): Promise<void> {
  app.get<{ Querystring: { type?: string; limit?: number; offset?: number } }>(
    "/discovery/resources",
    async (req) => {
      const all = req.query.type
        ? config.discoveryResources.filter((r) => r.type === req.query.type)
        : config.discoveryResources;

      const limit = pageLimit(req.query.limit);
      const rawOffset = Number(req.query.offset ?? 0);
      const offset =
        Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;

      return {
        x402Version: 2,
        items: all.slice(offset, offset + limit),
        pagination: { limit, offset, total: all.length },
      };
    }
  );

  app.get<{ Querystring: SearchQuery }>("/discovery/search", async (req, reply) => {
    const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
    if (query === "") {
      return reply.code(400).send({ error: "query parameter is required" });
    }
    const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
    const limit = pageLimit(req.query.limit);
    const matches = config.discoveryResources
      .filter((r) => passesFilters(r, req.query))
      .map((r) => {
        const text = searchText(r);
        return { r, score: terms.filter((t) => text.includes(t)).length };
      })
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score);

    return {
      x402Version: 2,
      resources: matches.slice(0, limit).map((m) => m.r),
      partialResults: matches.length > limit,
      pagination: { limit, cursor: null },
    };
  });
}
