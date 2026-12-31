import { afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { logger } from "./logger";
import { logRedisErrors } from "./redis-errors";

const logged = spyOn(logger, "error").mockImplementation(() => {});
afterEach(() => logged.mockClear());

const refused = () => Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });

test("repeats of one error are logged once per 30 s, with a count", () => {
  let time = 1_000_000;
  const source = new EventEmitter();
  logRedisErrors(source, "app", () => time);

  source.emit("error", refused());
  source.emit("error", refused());
  source.emit("error", refused());
  expect(logged).toHaveBeenCalledTimes(1);

  time += 30_000;
  source.emit("error", refused());
  expect(logged).toHaveBeenCalledTimes(2);
  expect(logged.mock.calls[1]?.[0]).toMatchObject({ client: "app", suppressed: 2 });
});

test("a different error is logged straight away", () => {
  const source = new EventEmitter();
  logRedisErrors(source, "app");
  source.emit("error", refused());
  source.emit("error", new Error("NOAUTH"));
  expect(logged).toHaveBeenCalledTimes(2);
});
