import { logger } from "./logger";

const CHECK_TIMEOUT_MS = 2_000;
const CACHE_MS = 5_000;

export type ServiceStatus = "up" | "down";

export interface Readiness {
  ready: boolean;
  services: Record<string, ServiceStatus>;
}

async function withTimeout(check: () => Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    await Promise.race([check(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs every check at once. The result is shared for a few seconds, because
// the endpoint is public and each run touches every service. The reason for a
// failure goes to the logs only.
export function createReadiness(
  checks: Record<string, () => Promise<unknown>>,
  { timeoutMs = CHECK_TIMEOUT_MS, cacheMs = CACHE_MS } = {},
): () => Promise<Readiness> {
  let cached: { at: number; result: Promise<Readiness> } | undefined;

  async function run(): Promise<Readiness> {
    const entries = await Promise.all(
      Object.entries(checks).map(async ([service, check]): Promise<[string, ServiceStatus]> => {
        try {
          await withTimeout(check, timeoutMs);
          return [service, "up"];
        } catch (err) {
          logger.error({ service, err }, "service check failed");
          return [service, "down"];
        }
      }),
    );
    return {
      ready: entries.every(([, status]) => status === "up"),
      services: Object.fromEntries(entries),
    };
  }

  return () => {
    if (!cached || Date.now() - cached.at >= cacheMs) cached = { at: Date.now(), result: run() };
    return cached.result;
  };
}
