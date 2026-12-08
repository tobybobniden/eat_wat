// Post-meal tree model (15 to 120 minutes), used while the last meal is under two
// hours old. Inputs are the LSTM's features and outputs plus meal timing and
// carbohydrate; the layout matches GlucoGuard scripts/export_q3_meal_demo.py.

import { HORIZONS, buildFeatures, forecast, type ForecastMeal, type ForecastReading, type Model } from "./forecast.ts";

const MIN = 60_000;
const ACTIVE_MINUTES = 120;
const TREND_STEP = 15; // mg/dL change at 30 minutes shown as rising or falling

interface Tree {
  f: number[]; // feature index, -1 for a leaf
  t: number[]; // threshold, or the leaf value
  l: number[];
  r: number[];
}

export interface MealModel {
  features: number;
  gain: number;
  horizons: { minutes: number; base: number; low: number; high: number; trees: Tree[] }[];
}

export function loadMealModel(json: unknown): MealModel {
  const file = json as MealModel & { version?: number; kind?: string };
  if (file?.version !== 1 || file.kind !== "trees" || !file.horizons?.length) {
    throw new Error("meal.json: unsupported format");
  }
  return file;
}

/** The model's input row at `t`, or null without a reading or a meal in the last two hours. */
export function mealFeatures(
  base: Model,
  readings: readonly ForecastReading[],
  meals: readonly ForecastMeal[],
  t: number,
): { now: number; x: number[] } | null {
  const past = meals.filter((m) => m.ts <= t);
  const since = (t - Math.max(...past.map((m) => m.ts))) / MIN;
  if (!(since < ACTIVE_MINUTES)) return null;
  const features = buildFeatures(readings, meals, t);
  const network = forecast(base, readings, meals, t);
  if (!features || !network) return null;

  const carbs = (from: number, to: number) =>
    past.reduce((sum, m) => (m.ts > t - to * MIN && m.ts <= t - from * MIN ? sum + (m.carbs ?? 0) : sum), 0);
  const relative = features.sequence.map((step) => step[0]!);
  const mean = relative.reduce((a, b) => a + b, 0) / relative.length;
  const std = Math.sqrt(relative.reduce((a, b) => a + (b - mean) ** 2, 0) / relative.length);

  return {
    now: features.now,
    x: [
      ...features.side,
      since,
      carbs(0, 30),
      carbs(30, 120),
      mean,
      std,
      Math.min(...relative),
      Math.max(...relative),
      ...HORIZONS.map((_, h) => network.point[h]! - features.now),
    ],
  };
}

export function evaluateTrees(model: MealModel, x: readonly number[]): number[] {
  if (x.length !== model.features) throw new Error(`meal.json expects ${model.features} features, got ${x.length}`);
  return model.horizons.map(({ base, trees }) => {
    let sum = base;
    for (const tree of trees) {
      let i = 0;
      while (tree.f[i]! >= 0) i = x[tree.f[i]!]! <= tree.t[i]! ? tree.l[i]! : tree.r[i]!;
      sum += tree.t[i]!;
    }
    return sum * model.gain;
  });
}

export function mealForecast(
  model: MealModel,
  base: Model,
  readings: readonly ForecastReading[],
  meals: readonly ForecastMeal[],
  t: number,
) {
  const input = mealFeatures(base, readings, meals, t);
  if (!input) return null;
  const change = evaluateTrees(model, input.x);
  const horizons = model.horizons.map((h, i) => ({
    minutes: h.minutes,
    point: input.now + change[i]!,
    low: input.now + change[i]! + h.low,
    high: input.now + change[i]! + h.high,
  }));
  const early = change[model.horizons.findIndex((h) => h.minutes === 30)]!;
  const trend = early > TREND_STEP ? "rising" : early < -TREND_STEP ? "falling" : "flat";
  return { trend, horizons } as const;
}
