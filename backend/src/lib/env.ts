import { z } from "zod";

const envSchema = z.object({
  // "test" is what `bun test` sets.
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.url(),
  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6380),
  // Must match the server's --requirepass (both compose files set it).
  REDIS_PASSWORD: z.string().min(1),
  TOKEN_ENCRYPTION_KEY_V1: z
    .string()
    .min(1, "TOKEN_ENCRYPTION_KEY_V1 is required (32 random bytes, base64)"),
  FRONTEND_URL: z.url().default("http://localhost:5173"),

  PUBLIC_BACKEND_URL: z.url(),
  META_APP_ID: z.string().min(1),
  META_APP_SECRET: z.string().min(1),
  META_GRAPH_VERSION: z.string().default("v21.0"),

  // Separate from META_APP_ID/SECRET — issued when the "Instagram API setup
  // with Instagram Login" product is added to the Meta App, used for
  // standalone Instagram accounts with no linked Facebook Page.
  INSTAGRAM_APP_ID: z.string().min(1),
  INSTAGRAM_APP_SECRET: z.string().min(1),

  // Issued by the "Threads API" product on the same Meta App as
  // META_APP_ID/SECRET — separate credentials, separate OAuth dialog
  // (threads.net, not facebook.com). See lib/threads.ts.
  THREADS_APP_ID: z.string().min(1),
  THREADS_APP_SECRET: z.string().min(1),

  // From a standalone LinkedIn App (developer.linkedin.com), not a Meta App —
  // "Sign In with LinkedIn using OpenID Connect" + "Share on LinkedIn"
  // products. See lib/linkedin.ts.
  LINKEDIN_CLIENT_ID: z.string().min(1),
  LINKEDIN_CLIENT_SECRET: z.string().min(1),

  // A second LinkedIn App with only the "Community Management API" product,
  // for posting as LinkedIn Pages. Optional: Page connections stay off until
  // both are set, which must wait for LinkedIn's approval.
  LINKEDIN_PAGES_CLIENT_ID: z.string().optional(),
  LINKEDIN_PAGES_CLIENT_SECRET: z.string().optional(),

  // OAuth 2.0 "Web application" client from a Google Cloud project with the
  // YouTube Data API v3 enabled. See lib/youtube.ts.
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),

  // App sign-in ("Sign in with Google") — a SEPARATE Google Cloud project
  // from the YouTube one above, so login can be published to Production
  // without the YouTube audit. See lib/google-login.ts, websitePlan.md §9.
  LOGIN_GOOGLE_CLIENT_ID: z.string().min(1),
  LOGIN_GOOGLE_CLIENT_SECRET: z.string().min(1),

  // Private bucket for composer uploads (infra/media-bucket.yaml). Credentials
  // come from the SDK's default chain — AWS_PROFILE in dev, the instance/task
  // role in production — never from this file. See lib/s3.ts.
  S3_MEDIA_BUCKET: z.string().min(1),
  AWS_REGION: z.string().default("ap-south-1"),

  N8N_BASE_URL: z.url(),
  N8N_CALLBACK_SECRET: z.string().min(1),

  // "dev" halves every posting cap and doubles the gaps, for while the Meta
  // app is still in development mode. See lib/posting-limits.ts.
  POSTING_LIMITS_PROFILE: z.enum(["standard", "dev"]).default("standard"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", z.treeifyError(parsed.error));
  throw new Error("Invalid environment variables — check .env against .env.example");
}

export const env = parsed.data;
