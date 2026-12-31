import { logger } from "./logger";

const LOG_EVERY_MS = 30_000;

interface ErrorSource {
  on(event: "error", listener: (err: Error) => void): unknown;
}

// Without an "error" listener, ioredis and BullMQ print to console.error,
// which skips the logger and so never reaches Grafana. While Redis is down
// each client fails every couple of seconds, so a repeat of the same error is
// logged at most every 30 s, with a count of the ones left out.
export function logRedisErrors(
  source: ErrorSource,
  client: string,
  now: () => number = Date.now,
): void {
  let last = { key: "", at: 0 };
  let suppressed = 0;
  source.on("error", (err) => {
    const key = (err as NodeJS.ErrnoException).code ?? err.message;
    if (key === last.key && now() - last.at < LOG_EVERY_MS) {
      suppressed++;
      return;
    }
    logger.error({ client, suppressed, err }, "redis client error");
    last = { key, at: now() };
    suppressed = 0;
  });
}
