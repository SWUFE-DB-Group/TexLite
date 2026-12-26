import type { FastifyInstance, FastifyRequest } from "fastify";
import { notificationChannels, notificationPaths } from "../../shared/commentNotifications.js";
import { requireUser } from "../auth.js";
import { browserOriginAllowed } from "../browserOrigin.js";
import type { DatabaseConnection } from "../db.js";
import type { CommentNotifications } from "../commentNotifications.js";
import { httpError } from "../http.js";

function requireSameOrigin(request: FastifyRequest): void {
  if (request.headers["sec-fetch-site"] === "cross-site" ||
    (request.headers.origin !== undefined && !browserOriginAllowed(request))) throw httpError(403, "REQUEST_INVALID");
}

export function registerNotificationRoutes(app: FastifyInstance, db: DatabaseConnection, notifications: CommentNotifications): void {
  for (const channel of notificationChannels) {
    const endpoint = notificationPaths[channel];
    app.get(endpoint, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = requireUser(request, reply, db);
      if (user) return notifications.settings(user.id, channel);
    });
    app.put(endpoint, { bodyLimit: 20_000 }, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = requireUser(request, reply, db);
      if (!user) return;
      requireSameOrigin(request);
      notifications.checkRevision(user.id, channel, request.headers["if-match"]);
      const defaultOrigin = browserOriginAllowed(request) ? request.headers.origin : undefined;
      return notifications.save(user.id, request.body, channel, defaultOrigin);
    });
    app.delete(endpoint, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = requireUser(request, reply, db);
      if (!user) return;
      requireSameOrigin(request);
      notifications.checkRevision(user.id, channel, request.headers["if-match"]);
      notifications.remove(user.id, channel);
      return notifications.settings(user.id, channel);
    });
    app.post(endpoint + "/test", { bodyLimit: 256 }, (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = requireUser(request, reply, db);
      if (!user) return;
      requireSameOrigin(request);
      notifications.checkRevision(user.id, channel, request.headers["if-match"]);
      return notifications.test(user.id, channel);
    });
  }
}
