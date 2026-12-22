import { LogController, type FastifyReply, type FastifyRequest } from "fastify";

/** A Canton party id runs to 255 chars; find-my-way checks the decoded segment, so an encoded id fits too. */
export const MAX_PARAM_LENGTH = 255;

const isRead = (request: FastifyRequest): boolean => request.method === "GET" || request.method === "HEAD";

/** A GET or HEAD that ends below 400 logs its request lines at debug; every other request keeps Fastify's info lines. */
export class QuietReadsLogController extends LogController {
  override incomingRequest(request: FastifyRequest, reply: FastifyReply): void {
    // A read's arrival is logged when it ends, at the level its outcome picks.
    if (!isRead(request)) super.incomingRequest(request, reply);
  }

  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply): void {
    if (isRead(request) && !error && reply.statusCode < 400) {
      if (this.isLogDisabled(request)) return;
      request.log.debug({ req: request }, "incoming request");
      reply.log.debug({ res: reply, responseTime: reply.elapsedTime }, "request completed");
      return;
    }
    if (isRead(request)) super.incomingRequest(request, reply);
    super.requestCompleted(error, request, reply);
  }
}
