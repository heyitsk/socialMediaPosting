import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { MediaType } from "@prisma/client";
import {
  CAPTION_LIMITS,
  CAROUSEL_LIMITS,
  CONTENT_KINDS,
  INSTAGRAM_MAX_HASHTAGS,
  MEDIA_TYPES,
  POSTABLE_PLATFORMS,
  SHORTS_MAX_DURATION_SECONDS,
  SURFACE_FITS,
  VIDEO_MAX_BYTES,
} from "../lib/capabilities";
import { pagesApp } from "../lib/linkedin";
import type { AuthEnv } from "../middleware/auth";
import { contentKindSchema, mediaTypeSchema, platformSchema } from "./post-schemas";

const ratioRangeSchema = z.object({ min: z.number(), max: z.number() });

const capabilitiesSchema = z
  .object({
    platforms: z.array(
      z.object({
        platform: platformSchema,
        captionLimit: z.number(),
        carousel: z.object({ min: z.number(), max: z.number() }),
        // Set only where the platform takes smaller videos than we accept.
        videoMaxBytes: z.number().optional(),
        // Only the kinds this platform supports; the first media type is the default.
        mediaTypes: z.array(
          z.object({ kind: contentKindSchema, mediaTypes: z.array(mediaTypeSchema) }),
        ),
      }),
    ),
    // How each platform + media type shows media of a given shape
    // (width / height ratios) — websitePlan.md §12.2.
    surfaces: z.array(
      z
        .object({
          platform: platformSchema,
          mediaType: mediaTypeSchema,
          display: ratioRangeSchema,
          beyond: z.enum(["CROP", "LETTERBOX"]),
          accepted: ratioRangeSchema.optional(),
          safeZone: z.object({ top: z.number(), bottom: z.number() }).optional(),
          carouselUsesFirstRatio: z.boolean().optional(),
          // Shapes a crop or pad may use, best first.
          presets: z.array(z.number()),
        })
        .openapi("SurfaceFit"),
    ),
    instagramMaxHashtags: z.number(),
    shortsMaxDurationSeconds: z.number(),
    // Whether LinkedIn Pages can be connected on this server.
    linkedInPages: z.boolean(),
  })
  .openapi("Capabilities");

const getCapabilities = createRoute({
  method: "get",
  path: "/",
  tags: ["Posts"],
  summary: "What each platform can post, and its limits",
  responses: {
    200: {
      description: "Per-platform capabilities",
      content: { "application/json": { schema: capabilitiesSchema } },
    },
  },
});

export const capabilitiesRoute = new OpenAPIHono<AuthEnv>().openapi(getCapabilities, (c) =>
  c.json(
    {
      platforms: POSTABLE_PLATFORMS.map((platform) => ({
        platform,
        captionLimit: CAPTION_LIMITS[platform],
        carousel: CAROUSEL_LIMITS[platform],
        videoMaxBytes: VIDEO_MAX_BYTES[platform],
        mediaTypes: CONTENT_KINDS.flatMap((kind) => {
          const mediaTypes = MEDIA_TYPES[platform][kind];
          return mediaTypes ? [{ kind, mediaTypes: [...mediaTypes] }] : [];
        }),
      })),
      surfaces: POSTABLE_PLATFORMS.flatMap((platform) =>
        Object.entries(SURFACE_FITS[platform]).map(([mediaType, fit]) => ({
          platform,
          mediaType: mediaType as MediaType,
          ...fit,
        })),
      ),
      instagramMaxHashtags: INSTAGRAM_MAX_HASHTAGS,
      shortsMaxDurationSeconds: SHORTS_MAX_DURATION_SECONDS,
      linkedInPages: pagesApp() !== null,
    },
    200,
  ),
);
