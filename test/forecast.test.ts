import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildFeatures, forecast, loadModel, type Forecast } from "../src/forecast.ts";

const MIN = 60_000;
const TOLERANCE = 0.01; // mg/dL
const FILES = ["model.json", "replay.json", "golden.json"];
const FIXTURES = join(import.meta.dir, "fixtures");
const REAL = join(import.meta.dir, "..", "model-demo");

function load(dir: string) {
  const [model, replay, golden] = FILES.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  return {
    model: loadModel(model),
    raw: model,
    readings: (replay.readings as [number, number][]).map(([ts, mgdl]) => ({ ts, mgdl })),
    meals: (replay.meals as [number, number][]).map(([ts, carbs]) => ({ ts, carbs })),
    cases: golden.cases as Forecast[],
  };
}

function checkGolden(dir: string) {
  const { model, readings, meals, cases } = load(dir);
  expect(cases.length).toBeGreaterThan(0);
  for (const expected of cases) {
    const actual = forecast(model, readings, meals, expected.t)!;
    expect(actual).not.toBeNull();
    for (const key of ["point", "low", "high"] as const) {
      for (let h = 0; h < 3; h++) {
        expect(Math.abs(actual[key][h] - expected[key][h])).toBeLessThanOrEqual(TOLERANCE);
      }
    }
    expect(actual.trend).toBe(expected.trend);
  }
}

describe("forecast against PyTorch golden (random weights, synthetic data)", () => {
  test("point, interval and trend", () => checkGolden(FIXTURES));

  test("fixtures cover all trends, missing steps and meals", () => {
    const { readings, meals, cases } = load(FIXTURES);
    expect(new Set(cases.map((c) => c.trend))).toEqual(new Set(["rising", "flat", "falling"]));
    const steps = cases.flatMap((c) => buildFeatures(readings, meals, c.t)!.sequence);
    expect(steps.some((s) => s[1] === 0)).toBe(true);
    expect(steps.some((s) => s[2] > 0)).toBe(true);
  });
});

describe("buildFeatures", () => {
  const t = Date.UTC(2026, 0, 1, 6, 0);

  test("missing readings become zero with mask 0; tolerance is 450 s", () => {
    const readings = [
      { ts: t - 60 * MIN - 450_000, mgdl: 90 }, // exactly on the limit of t-60
      { ts: t - 30 * MIN - 451_000, mgdl: 200 }, // 449 s from t-45, 451 s from t-30
      { ts: t, mgdl: 130 },
    ];
    const { sequence, side, now } = buildFeatures(readings, [], t)!;
    expect(now).toBe(130);
    expect(sequence.length).toBe(48);
    expect(sequence[43]).toEqual([-1, 1, 0]);
    expect(sequence[44]).toEqual([70 / 40, 1, 0]);
    expect(sequence[45]).toEqual([0, 0, 0]);
    expect(sequence[47]).toEqual([0, 1, 0]);
    expect(side.slice(5)).toEqual([-1, 70 / 40, 0, 0, 0]);
    expect(side[0]).toBe(0);
    expect(side[1]).toBeCloseTo(1, 12); // 06:00 is a quarter of the day
  });

  test("meals fall in (step - 15 min, step]; unknown carbs count as 0", () => {
    const meals = [
      { ts: t - 15 * MIN, carbs: 20 }, // belongs to the t-15 step
      { ts: t - 15 * MIN + 1, carbs: 10 },
      { ts: t, carbs: 30 },
      { ts: t, carbs: null },
    ];
    const { sequence } = buildFeatures([{ ts: t, mgdl: 100 }], meals, t)!;
    expect(sequence[46][2]).toBe(1);
    expect(sequence[47][2]).toBe(2);
  });

  test("null without a reading near the origin", () => {
    expect(buildFeatures([], [], t)).toBeNull();
    expect(buildFeatures([{ ts: t - 451_000, mgdl: 100 }], [], t)).toBeNull();
    expect(buildFeatures([{ ts: t + 1000, mgdl: 100 }], [], t)).toBeNull();
  });

  test("nothing after t is used", () => {
    const { model, readings, meals, cases } = load(FIXTURES);
    for (const { t } of cases) {
      const past = forecast(model, readings.filter((r) => r.ts <= t), meals.filter((m) => m.ts <= t), t);
      const noisy = forecast(
        model,
        [...readings.filter((r) => r.ts <= t), { ts: t + 1, mgdl: 400 }, { ts: t + 5 * MIN, mgdl: 40 }],
        [...meals.filter((m) => m.ts <= t), { ts: t + 1, carbs: 500 }],
        t,
      );
      expect(noisy).toEqual(past);
      expect(forecast(model, readings, meals, t)).toEqual(past);
    }
  });
});

describe("loadModel", () => {
  test("rejects other kinds and wrong shapes", () => {
    const { raw } = load(FIXTURES);
    expect(() => loadModel({ ...raw, kind: "linear" })).toThrow("kind");
    const weights = { ...raw.weights, "point.bias": { shape: [2], data: [0, 0] } };
    expect(() => loadModel({ ...raw, weights })).toThrow("point.bias");
  });
});

// Real exported model, present only on machines that have run the export.
const hasReal = FILES.every((name) => existsSync(join(REAL, name)));
test.skipIf(!hasReal)("model-demo golden", () => checkGolden(REAL), 60_000);
