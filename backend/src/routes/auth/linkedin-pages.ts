import { Hono } from "hono";
import { prisma } from "../../db/client";
import { beginConnect, connectRedirect, finishConnect } from "../../lib/connect-state";
import { encrypt } from "../../lib/crypto";
import { buildAuthUrl, exchangeCodeForToken, fetchPages, pagesApp } from "../../lib/linkedin";
import { logger } from "../../lib/logger";

// Connects the LinkedIn Pages a member administers. Separate from
// routes/auth/linkedin.ts (their own profile) because it's a different
// LinkedIn app — see pagesApp in lib/linkedin.ts.
export const linkedinPagesAuthRoute = new Hono();

linkedinPagesAuthRoute.get("/", async (c) => {
  const app = pagesApp();
  if (!app) {
    return c.redirect(connectRedirect("error=linkedin_pages_connect_unavailable"));
  }
  const started = await beginConnect(c, "linkedin_pages");
  if ("response" in started) return started.response;
  return c.redirect(buildAuthUrl(app, started.state));
});

linkedinPagesAuthRoute.get("/callback", async (c) => {
  const app = pagesApp();
  if (!app) {
    return c.redirect(connectRedirect("error=linkedin_pages_connect_unavailable"));
  }
  // The person sees "cancelled or refused" either way; this tells a cancel
  // from an app that isn't approved for the scopes (unauthorized_scope_error).
  const oauthError = c.req.query("error");
  if (oauthError) {
    logger.warn({ platform: "linkedin_pages", oauthError }, "LinkedIn refused the authorization");
  }
  const finished = await finishConnect(c, "linkedin_pages");
  if ("response" in finished) return finished.response;
  const { ctx } = finished;

  try {
    const token = await exchangeCodeForToken(app, ctx.code);
    const pages = await fetchPages(token.access_token);
    logger.info(
      { platform: "linkedin_pages", pages: pages.length },
      "OAuth callback fetched Pages",
    );

    if (pages.length === 0) {
      return c.redirect(connectRedirect("error=linkedin_pages_connect_no_pages", ctx.workspaceId));
    }

    // LinkedIn has no per-Page token: every Page gets the member's own.
    const tokenData = {
      encryptedAccessToken: encrypt(token.access_token, 1),
      keyVersion: 1,
      refreshStrategy: "REQUIRES_RECONNECT" as const,
      tokenExpiresAt: new Date(Date.now() + token.expires_in * 1000),
      lastRefreshedAt: new Date(),
    };
    for (const page of pages) {
      const key = {
        workspaceId: ctx.workspaceId,
        platform: "LINKEDIN" as const,
        platformAccountId: page.id,
        connectionMethod: "LINKEDIN_PAGE" as const,
      };
      await prisma.connectedAccount.upsert({
        where: { workspaceId_platform_platformAccountId_connectionMethod: key },
        update: { ...tokenData, accountName: page.name, disconnectedAt: null },
        create: { ...key, ...tokenData, accountName: page.name },
      });
    }

    return c.redirect(
      connectRedirect(`connected=linkedin_pages&count=${pages.length}`, ctx.workspaceId),
    );
  } catch (err) {
    logger.error({ platform: "linkedin_pages", err }, "OAuth callback failed");
    return c.redirect(connectRedirect("error=linkedin_pages_connect_failed", ctx.workspaceId));
  }
});
