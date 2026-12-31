import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { prisma } from "../db/client";
import { env } from "../lib/env";
import { createReadiness } from "../lib/readiness";
import { redis } from "../lib/redis";
import { tracedFetch } from "../lib/tracing";

const healthResponseSchema = z
  .object({
    status: z.literal("ok"),
    timestamp: z.iso.datetime(),
  })
  .openapi("HealthResponse");

const serviceStatusSchema = z.enum(["up", "down"]);

const readinessResponseSchema = z
  .object({
    ready: z.boolean(),
    services: z.object({
      postgres: serviceStatusSchema,
      redis: serviceStatusSchema,
      n8n: serviceStatusSchema,
    }),
  })
  .openapi("ReadinessResponse");

const getHealth = createRoute({
  method: "get",
  path: "/",
  tags: ["Health"],
  summary: "Liveness check",
  responses: {
    200: {
      description: "Backend is up",
      content: { "application/json": { schema: healthResponseSchema } },
    },
  },
});

const getReadiness = createRoute({
  method: "get",
  path: "/ready",
  tags: ["Health"],
  summary: "Checks Postgres, Redis and n8n",
  responses: {
    200: {
      description: "Every service answered",
      content: { "application/json": { schema: readinessResponseSchema } },
    },
    503: {
      description: "At least one service is down",
      content: { "application/json": { schema: readinessResponseSchema } },
    },
  },
});

const readiness = createReadiness({
  postgres: () => prisma.$queryRaw`SELECT 1`,
  redis: () => redis.ping(),
  // /healthz/readiness also covers n8n's own database connection.
  n8n: async () => {
    const response = await tracedFetch(`${env.N8N_BASE_URL}/healthz/readiness`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`n8n answered ${response.status}`);
  },
});

// "/" stays a plain liveness check: the container healthcheck and the uptime
// monitor use it, and restarting the backend wouldn't fix a dead Postgres.
export const healthRoute = new OpenAPIHono()
  .openapi(getHealth, (c) => {
    return c.json({ status: "ok" as const, timestamp: new Date().toISOString() }, 200);
  })
  .openapi(getReadiness, async (c) => {
    const { ready, services } = await readiness();
    const body = { ready, services: readinessResponseSchema.shape.services.parse(services) };
    return c.json(body, ready ? 200 : 503);
  });
