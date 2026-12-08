import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forecast, loadModel } from "../src/forecast.ts";

const MIN = 60_000;
const ROOT = join(import.meta.dir, "..");
const FIXTURES = join(import.meta.dir, "fixtures");
const read = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const replay = read("replay.json") as { source: string; readings: [number, number][]; meals: [number, number][] };

async function start(demoDir: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "eatwat-demo-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn([process.execPath, "run", "src/server.ts"], {
    cwd: ROOT,
    env: { ...process.env, LLU_MOCK: "1", DATA_DIR: dataDir, DEMO_DIR: demoDir, PORT: String(port), HOST: "127.0.0.1", APP_TOKEN: "" },
    stdout: "pipe",
    stderr: "inherit",
  });
  await proc.stdout.getReader().read(); // the first output is the "listening" line
  return {
    get: (path: string) => fetch(`http://127.0.0.1:${port}${path}`),
    async stop() {
      proc.kill();
      await proc.exited;
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {} // Windows may still hold the SQLite file for a moment
    },
  };
}

describe("demo API", () => {
  let server: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    server = await start(FIXTURES);
  });
  afterAll(() => server.stop());

  test("a typed meal changes the forecast and keeps the untouched one beside it", async () => {
    const [t] = replay.readings[400]!;
    const plain = await (await server.get(`/api/demo/state?t=${t}`)).json();
    expect(plain.without).toBeNull();
    const eaten = await (await server.get(`/api/demo/state?t=${t}&eat=${t}&carbs=80`)).json();
    expect(eaten.typed).toEqual({ ts: t, carbs: 80 });
    expect(eaten.without).toEqual(plain.forecast);
    expect(eaten.forecast.horizons[1].point).not.toBe(plain.forecast.horizons[1].point);
    const later = await (await server.get(`/api/demo/state?t=${t}&eat=${t + MIN}&carbs=80`)).json();
    expect(later.typed).toBeNull(); // a meal after the origin is ignored
    const food = await (await server.get(`/api/demo/food?text=${encodeURIComponent("水餃10顆")}`)).json();
    expect(food.total).toBe(60);
  });

  test("meta", async () => {
    const meta = await (await server.get("/api/demo/meta")).json();
    expect(meta.kind).toBe("lstm");
    expect(meta.source).toBe(replay.source);
    expect(meta.first).toBe(replay.readings[0]![0]);
    expect(meta.last).toBe(replay.readings.at(-1)![0]);
    expect(meta.start).toBeGreaterThanOrEqual(meta.first + 1440 * MIN);
  });

  test("state: past 3 hours, forecast at the latest reading, next 120 minutes", async () => {
    const [t] = replay.readings[400]!;
    const s = await (await server.get(`/api/demo/state?t=${t + 1000}`)).json();
    expect(s.t).toBe(t);
    expect(s.next).toBe(replay.readings[401]![0]);
    expect(s.readings.at(-1).ts).toBe(t);
    expect(s.readings.every((r: { ts: number }) => r.ts >= t - 180 * MIN && r.ts <= t)).toBe(true);
    expect(s.meals.every((m: { ts: number }) => m.ts >= t - 180 * MIN && m.ts <= t)).toBe(true);
    expect(s.actual.length).toBeGreaterThan(0);
    expect(s.actual.every((r: { ts: number }) => r.ts > t && r.ts <= t + 120 * MIN)).toBe(true);

    const expected = forecast(
      loadModel(read("model.json")),
      replay.readings.map(([ts, mgdl]) => ({ ts, mgdl })),
      replay.meals.map(([ts, carbs]) => ({ ts, carbs })),
      t,
    )!;
    expect(s.forecast.trend).toBe(expected.trend);
    expect(s.forecast.horizons.map((h: { minutes: number }) => h.minutes)).toEqual([15, 30, 60]);
    expect(s.forecast.horizons[1].point).toBeCloseTo(expected.point[0]!, 6); // 30 min is first in model order
    expect(s.forecast.horizons[0].low).toBeCloseTo(expected.low[1]!, 6);
  });

  test("bad t is rejected, and the replay never reaches the user's database", async () => {
    expect((await server.get("/api/demo/state")).status).toBe(400);
    const [first] = replay.readings[0]!;
    expect(await (await server.get(`/api/readings?from=${first}&to=${first + 2 * 1440 * MIN}`)).json()).toEqual([]);
    expect(await (await server.get(`/api/meals?from=0&to=${Date.now()}`)).json()).toEqual([]);
  });
});

test("a linear model is labelled and served without a forecast", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eatwat-linear-"));
  writeFileSync(join(dir, "model.json"), JSON.stringify({ version: 1, kind: "linear" }));
  writeFileSync(join(dir, "replay.json"), JSON.stringify(replay));
  const server = await start(dir);
  try {
    expect((await (await server.get("/api/demo/meta")).json()).kind).toBe("linear");
    const s = await (await server.get(`/api/demo/state?t=${replay.readings[400]![0]}`)).json();
    expect(s.forecast).toBeNull();
    expect(s.readings.length).toBeGreaterThan(0);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demo API answers 404 without demo files", async () => {
  const server = await start(join(FIXTURES, "missing"));
  try {
    expect((await server.get("/api/demo/meta")).status).toBe(404);
    expect((await server.get("/api/demo/state?t=0")).status).toBe(404);
  } finally {
    await server.stop();
  }
});
