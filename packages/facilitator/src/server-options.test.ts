import { describe, it, expect } from "vitest";
import Fastify, { LogController } from "fastify";
import { QuietReadsLogController } from "./server-options.js";

type Line = Record<string, unknown>;

/** The log lines one request writes, without the fields that change from run to run. */
async function requestLines(
  controller: LogController,
  level: "debug" | "info",
  method: "GET" | "HEAD" | "POST",
  url: string
): Promise<Line[]> {
  const lines: Line[] = [];
  const app = Fastify({
    logger: {
      level,
      stream: {
        write: (l: string) => {
          const { time: _t, pid: _p, hostname: _h, ...line } = JSON.parse(l) as Line;
          lines.push("responseTime" in line ? { ...line, responseTime: typeof line.responseTime } : line);
        },
      },
    },
    logController: controller,
  });
  app.get("/ok", async () => ({ ok: true }));
  app.get("/down", async (_req, reply) => reply.code(503).send({ error: "down" }));
  app.post("/ok", async () => ({ ok: true }));
  await app.inject({ method, url });
  await app.close();
  return lines;
}

describe("QuietReadsLogController", () => {
  it.each(["GET", "HEAD"] as const)("a %s that ends below 400 writes nothing at info", async (method) => {
    expect(await requestLines(new QuietReadsLogController(), "info", method, "/ok")).toEqual([]);
  });

  it("a successful read writes Fastify's two lines at debug, with reqId and responseTime", async () => {
    expect(await requestLines(new QuietReadsLogController(), "debug", "GET", "/ok")).toEqual([
      { level: 20, reqId: "req-1", req: expect.objectContaining({ method: "GET", url: "/ok" }), msg: "incoming request" },
      { level: 20, reqId: "req-1", res: { statusCode: 200 }, responseTime: "number", msg: "request completed" },
    ]);
  });

  it.each([
    ["GET", "/down"],
    ["GET", "/missing"],
    ["POST", "/ok"],
  ] as const)("%s %s keeps Fastify's info lines with the same fields", async (method, url) => {
    const ours = await requestLines(new QuietReadsLogController(), "info", method, url);
    const stock = await requestLines(new LogController(), "info", method, url);
    // A failed read's arrival line is written when it ends, so on a 404 it comes after "Route ... not found".
    const byMsg = (lines: Line[]) => [...lines].sort((a, b) => String(a.msg).localeCompare(String(b.msg)));
    expect(byMsg(ours)).toEqual(byMsg(stock));
    expect(ours.map((l) => l.msg)).toEqual(expect.arrayContaining(["incoming request", "request completed"]));
    expect(ours.every((l) => l.level === 30 && l.reqId === "req-1")).toBe(true);
  });
});
