import { SpanKind, trace } from "@opentelemetry/api";
import Redis, { type Command } from "ioredis";
import { redisConnection } from "../queue/connection";
import { logRedisErrors } from "./redis-errors";
import { endWithError } from "./tracing";

const tracer = trace.getTracer("smposting-backend");

// A CLIENT span per command. Only the command name is recorded: keys hold
// session hashes and OAuth state, values hold sessions. Commands sent outside
// a trace (connection setup, for one) get no span, or they'd be orphans.
//
// BullMQ's connections aren't traced this way: bullmq-otel covers them, and
// their blocking polls would be noise.
export class TracedRedis extends Redis {
  // ioredis sends a command again after a reconnect; its first span is still
  // open then and covers the whole wait.
  private readonly traced = new WeakSet<Command>();

  override sendCommand(
    command: Command,
    stream?: Parameters<Redis["sendCommand"]>[1],
  ): ReturnType<Redis["sendCommand"]> {
    if (!trace.getActiveSpan() || this.traced?.has(command)) {
      return super.sendCommand(command, stream);
    }
    this.traced?.add(command);

    const name = command.name.toUpperCase();
    const span = tracer.startSpan(`redis ${name}`, {
      kind: SpanKind.CLIENT,
      attributes: {
        "db.system.name": "redis",
        "db.operation.name": name,
        "server.address": this.options.host,
        "server.port": this.options.port,
      },
    });
    // Watches the promise on the side; the caller still gets the original.
    command.promise.then(
      () => span.end(),
      (err) => {
        endWithError(span, err);
        span.end();
      },
    );
    return super.sendCommand(command, stream);
  }
}

// General-purpose client (sessions, OAuth CSRF state, rate limits), separate
// from BullMQ's own Queue/Worker connections.
export const redis = new TracedRedis(redisConnection());
logRedisErrors(redis, "app");
