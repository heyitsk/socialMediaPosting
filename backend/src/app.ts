import { httpInstrumentationMiddleware } from "@hono/otel";
import { swaggerUI } from "@hono/swagger-ui";
import { OpenAPIHono } from "@hono/zod-openapi";
import { csrf } from "hono/csrf";
import { env } from "./lib/env";
import { requireAuth, requireStaff, requireWorkspace } from "./middleware/auth";
import { corsMiddleware } from "./middleware/cors";
import { errorHandler } from "./middleware/error-handler";
import { rateLimit } from "./middleware/rate-limit";
import { requestLog } from "./middleware/request-log";
import { adminRoute } from "./routes/admin";
import { facebookAuthRoute } from "./routes/auth/facebook";
import { instagramAuthRoute } from "./routes/auth/instagram";
import { linkedinAuthRoute } from "./routes/auth/linkedin";
import { linkedinPagesAuthRoute } from "./routes/auth/linkedin-pages";
import { threadsAuthRoute } from "./routes/auth/threads";
import { youtubeAuthRoute } from "./routes/auth/youtube";
import { capabilitiesRoute } from "./routes/capabilities";
import { healthRoute } from "./routes/health";
import { integrationsRoute } from "./routes/integrations";
import { invitesRoute } from "./routes/invites";
import { loginRoute } from "./routes/login";
import { mediaRoute } from "./routes/media";
import { membersRoute } from "./routes/members";
import { metaCallbacksRoute } from "./routes/meta-callbacks";
import { postGroupsRoute } from "./routes/post-groups";
import { postingLimitsRoute } from "./routes/posting-limits";
import { sessionRoute } from "./routes/session";
import { webhooksRoute } from "./routes/webhooks";
import { workspaceRoute, workspacesRoute } from "./routes/workspaces";

// The HTTP app on its own, without the server or the queue workers — so
// scripts/openapi.ts can print the API spec without starting anything.
export const app = new OpenAPIHono();

// First, so every later middleware (and its logs and queries) runs inside the
// request span. Continues an incoming traceparent — from the browser, or from
// n8n's callback. No request/response headers are captured: they carry the
// session cookie and x-callback-secret. websitePlan.md §14.3.
app.use(httpInstrumentationMiddleware());
app.use(requestLog);
app.use(corsMiddleware);
// Rejects cross-site form/text POSTs (the only kind that skip a CORS
// preflight) whose Origin isn't the frontend — covers logout and anything
// else that takes a session cookie. JSON requests are already preflighted.
const csrfCheck = csrf({ origin: env.FRONTEND_URL });
// Except Meta's deauthorize/data-deletion callbacks: server-to-server form
// POSTs with no Origin, authenticated by the HMAC on the request instead
// (routes/meta-callbacks.ts).
app.use("/api/*", (c, next) =>
  c.req.path.startsWith("/api/webhooks/meta/") ? next() : csrfCheck(c, next),
);
app.onError(errorHandler);

// Access rules (websitePlan.md §9.5):
// - public: /health, /api/login/* (rate-limited), /api/webhooks/* (n8n,
//   guarded by N8N_CALLBACK_SECRET; /api/webhooks/meta/* guarded by the
//   HMAC on Meta's signed request)
// - session only: /api/me, /api/logout-all (requireAuth inside sessionRoute),
//   /api/capabilities;
//   /api/auth/* connect flows check the session + membership themselves,
//   since they're browser navigations that must redirect, not 401
// - session + membership: everything under /api/workspaces/:workspaceId/*
//   and the bare /api/workspaces/:workspaceId (rename/delete) — Hono's
//   trailing /* also matches the path without it. Owner/admin checks are
//   per-route requireRole().
// - session only: POST /api/workspaces (create) checks it itself
// - session + platform staff: /api/admin/*. Managing staff and reading the
//   audit log also need requireAdmin, per route.
// "Session" always means a live one whose user isn't revoked
// (lib/signed-in-user.ts).
app.route("/health", healthRoute);
app.use("/api/login/*", rateLimit("login", 20, 60));
app.route("/api/login", loginRoute);
app.route("/api", sessionRoute);
app.route("/api/auth/facebook", facebookAuthRoute);
app.route("/api/auth/instagram", instagramAuthRoute);
app.route("/api/auth/threads", threadsAuthRoute);
app.route("/api/auth/linkedin", linkedinAuthRoute);
app.route("/api/auth/linkedin-pages", linkedinPagesAuthRoute);
app.route("/api/auth/youtube", youtubeAuthRoute);
app.use("/api/capabilities", requireAuth);
app.route("/api/capabilities", capabilitiesRoute);
app.route("/api/workspaces", workspacesRoute);
app.use("/api/workspaces/:workspaceId/*", requireAuth, requireWorkspace);
app.route("/api/workspaces/:workspaceId", workspaceRoute);
app.route("/api/workspaces/:workspaceId/members", membersRoute);
app.route("/api/workspaces/:workspaceId/invites", invitesRoute);
app.route("/api/workspaces/:workspaceId/integrations", integrationsRoute);
app.route("/api/workspaces/:workspaceId/post-groups", postGroupsRoute);
app.route("/api/workspaces/:workspaceId/posting-limits", postingLimitsRoute);
app.route("/api/workspaces/:workspaceId/media", mediaRoute);
app.use("/api/admin/*", requireAuth, requireStaff);
app.route("/api/admin", adminRoute);
app.route("/api/webhooks/meta", metaCallbacksRoute);
app.route("/api/webhooks", webhooksRoute);

// The full API map is no business of the public internet — dev only.
if (env.NODE_ENV !== "production") {
  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "smPosting API", version: "0.1.0" },
  });
  app.get("/docs", swaggerUI({ url: "/openapi.json" }));
}
