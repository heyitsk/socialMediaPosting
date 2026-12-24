import { expect, test } from "bun:test";
import { createReadiness } from "./readiness";

const up = async () => "ok";
const down = async () => {
  throw new Error("connection refused");
};
const hangs = () => new Promise(() => {});

test("ready when every service answers", async () => {
  const check = createReadiness({ postgres: up, redis: up });
  expect(await check()).toEqual({ ready: true, services: { postgres: "up", redis: "up" } });
});

test("names the service that failed, or never answered", async () => {
  const check = createReadiness({ postgres: up, redis: down, n8n: hangs }, { timeoutMs: 20 });
  expect(await check()).toEqual({
    ready: false,
    services: { postgres: "up", redis: "down", n8n: "down" },
  });
});

test("shares a result while it's fresh, then checks again", async () => {
  let runs = 0;
  const check = createReadiness({ redis: async () => runs++ }, { cacheMs: 30 });
  await Promise.all([check(), check()]);
  await check();
  expect(runs).toBe(1);
  await Bun.sleep(40);
  await check();
  expect(runs).toBe(2);
});
