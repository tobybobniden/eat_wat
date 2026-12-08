// On-device glucose forecast: feature construction plus the forward pass of the
// two-layer LSTM exported from PyTorch. No runtime dependencies.
//
// Timestamps are milliseconds. Time of day is read from the UTC fields, so `ts`
// must be local wall-clock time encoded as UTC (as in replay.json).

const MIN = 60_000;
const STEP_MS = 15 * MIN;
const STEPS = 48;
const TOLERANCE_MS = 450_000;
const CHANNELS = 3;
const SIDE = 10;
const LAYER_NORM_EPS = 1e-5;
const QUANTILES = 5;

/** Order of every per-horizon output, in minutes. */
export const HORIZONS = [30, 15, 60] as const;

export interface ForecastReading {
  ts: number;
  mgdl: number;
}

export interface ForecastMeal {
  ts: number;
  carbs: number | null;
}

export type Trend = "rising" | "flat" | "falling";

/** Values are mg/dL, ordered as HORIZONS. */
export interface Forecast {
  t: number;
  point: number[];
  low: number[];
  high: number[];
  trend: Trend; // 30-minute horizon
}

export interface Features {
  now: number; // glucose at the origin, mg/dL
  sequence: number[][]; // STEPS x [relative glucose, mask, carbs]
  side: number[];
}

interface Linear {
  weight: Float64Array; // row-major, out x in
  bias: Float64Array;
}

interface LstmLayer {
  input: Linear; // 4*hidden x inputs, gate order i, f, g, o
  recurrent: Linear; // 4*hidden x hidden
}

export interface Model {
  scale: number;
  calibration: number[]; // ordered as HORIZONS
  thresholds: { rise: number; fall: number };
  lstm: LstmLayer[];
  stem: Linear;
  blockNorm: Linear; // LayerNorm gain and bias
  blockFirst: Linear;
  blockSecond: Linear;
  finalNorm: Linear;
  point: Linear;
  quantile: Linear;
  event: Linear;
}

export function loadModel(json: unknown): Model {
  const file = json as {
    version?: number;
    kind?: string;
    scale?: number;
    horizons?: number[];
    calibration?: Record<string, number>;
    thresholds?: { rise?: number; fall?: number };
    weights?: Record<string, { shape: number[]; data: number[] }>;
  };
  if (file?.version !== 1) throw new Error(`unsupported model version: ${file?.version}`);
  if (file.kind !== "lstm") throw new Error(`unsupported model kind: ${file.kind}`);
  if (file.horizons?.join() !== HORIZONS.join()) throw new Error(`unexpected horizons: ${file.horizons}`);

  const finite = (value: unknown, name: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`model.json: bad ${name}`);
    return value;
  };
  const tensor = (name: string, shape: number[]): Float64Array => {
    const entry = file.weights?.[name];
    const size = shape.reduce((a, b) => a * b, 1);
    if (!entry || entry.shape.join() !== shape.join() || entry.data.length !== size) {
      throw new Error(`model.json: weight ${name} should have shape [${shape}], got [${entry?.shape}]`);
    }
    return Float64Array.from(entry.data, (v) => finite(v, name));
  };
  const linear = (name: string, inputs: number, outputs: number): Linear => ({
    weight: tensor(`${name}.weight`, [outputs, inputs]),
    bias: tensor(`${name}.bias`, [outputs]),
  });
  const norm = (name: string, width: number): Linear => ({
    weight: tensor(`${name}.weight`, [width]),
    bias: tensor(`${name}.bias`, [width]),
  });

  // Layer sizes come from the weights; every other shape is checked against them.
  const hidden = (file.weights?.["rnn.bias_ih_l0"]?.shape[0] ?? 0) / 4;
  const width = file.weights?.["body.body.0.bias"]?.shape[0] ?? 0;
  if (!(Number.isInteger(hidden) && hidden > 0 && width > 0)) throw new Error("model.json: missing weights");

  const lstm = [0, 1].map((layer): LstmLayer => {
    const inputs = layer === 0 ? CHANNELS : hidden;
    return {
      input: {
        weight: tensor(`rnn.weight_ih_l${layer}`, [4 * hidden, inputs]),
        bias: tensor(`rnn.bias_ih_l${layer}`, [4 * hidden]),
      },
      recurrent: {
        weight: tensor(`rnn.weight_hh_l${layer}`, [4 * hidden, hidden]),
        bias: tensor(`rnn.bias_hh_l${layer}`, [4 * hidden]),
      },
    };
  });

  return {
    scale: finite(file.scale, "scale"),
    calibration: HORIZONS.map((h) => finite(file.calibration?.[String(h)], `calibration ${h}`)),
    thresholds: {
      rise: finite(file.thresholds?.rise, "thresholds.rise"),
      fall: finite(file.thresholds?.fall, "thresholds.fall"),
    },
    lstm,
    stem: linear("body.body.0", hidden + SIDE, width),
    blockNorm: norm("body.body.1.body.0", width),
    blockFirst: linear("body.body.1.body.1", width, width),
    blockSecond: linear("body.body.1.body.4", width, width),
    finalNorm: norm("body.body.2", width),
    point: linear("point", width, HORIZONS.length),
    quantile: linear("quantile", width, HORIZONS.length * QUANTILES),
    event: linear("event", width, HORIZONS.length * 2),
  };
}

/**
 * Model inputs for the origin `t`. Nothing later than `t` is used.
 * Returns null when there is no reading within 450 s before `t`.
 */
export function buildFeatures(
  readings: readonly ForecastReading[],
  meals: readonly ForecastMeal[],
  t: number,
): Features | null {
  const start = t - (STEPS - 1) * STEP_MS;
  const past = readings.filter((r) => r.ts <= t && r.ts >= start - TOLERANCE_MS && Number.isFinite(r.mgdl));
  let latest: ForecastReading | undefined;
  for (const r of past) if (!latest || r.ts > latest.ts) latest = r;
  if (!latest || t - latest.ts > TOLERANCE_MS) return null;
  const now = latest.mgdl;

  const sequence: number[][] = [];
  for (let k = 0; k < STEPS; k++) {
    const at = start + k * STEP_MS;
    // Nearest reading; on an exact tie the earlier one wins.
    let best: ForecastReading | undefined;
    let bestGap = Infinity;
    for (const r of past) {
      const gap = Math.abs(r.ts - at);
      if (gap > TOLERANCE_MS) continue;
      if (gap < bestGap || (gap === bestGap && r.ts < best!.ts)) {
        best = r;
        bestGap = gap;
      }
    }
    let carbs = 0;
    for (const meal of meals) {
      if (meal.ts > at - STEP_MS && meal.ts <= at) carbs += meal.carbs ?? 0;
    }
    sequence.push([best ? (best.mgdl - now) / 40 : 0, best ? 1 : 0, carbs / 20]);
  }

  const date = new Date(t);
  const angle = (2 * Math.PI * (date.getUTCHours() + date.getUTCMinutes() / 60)) / 24;
  const side = [
    (now - 130) / 50,
    Math.sin(angle),
    Math.cos(angle),
    Math.sin(2 * angle),
    Math.cos(2 * angle),
    ...sequence.slice(-5).map((step) => step[0]), // t-60 .. t
  ];
  return { now, sequence, side };
}

function apply(layer: Linear, x: ArrayLike<number>): Float64Array {
  const out = Float64Array.from(layer.bias);
  const inputs = x.length;
  for (let i = 0; i < out.length; i++) {
    let sum = out[i];
    const row = i * inputs;
    for (let j = 0; j < inputs; j++) sum += layer.weight[row + j] * x[j];
    out[i] = sum;
  }
  return out;
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

function runLstm(layer: LstmLayer, sequence: ArrayLike<number>[]): Float64Array[] {
  const size = layer.recurrent.bias.length / 4;
  let h = new Float64Array(size);
  const c = new Float64Array(size);
  return sequence.map((x) => {
    const fromInput = apply(layer.input, x);
    const fromState = apply(layer.recurrent, h);
    const gate = (g: number, i: number) => fromInput[g * size + i] + fromState[g * size + i];
    const next = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      c[i] = sigmoid(gate(1, i)) * c[i] + sigmoid(gate(0, i)) * Math.tanh(gate(2, i));
      next[i] = sigmoid(gate(3, i)) * Math.tanh(c[i]);
    }
    h = next;
    return next;
  });
}

// Chebyshev fit of erfc (Numerical Recipes), relative error below 1.2e-7.
function erf(x: number): number {
  const z = Math.abs(x);
  const u = 1 / (1 + 0.5 * z);
  const poly =
    -1.26551223 +
    u * (1.00002368 +
    u * (0.37409196 +
    u * (0.09678418 +
    u * (-0.18628806 +
    u * (0.27886807 +
    u * (-1.13520398 +
    u * (1.48851587 +
    u * (-0.82215223 +
    u * 0.17087277))))))));
  const tail = u * Math.exp(-z * z + poly);
  return x >= 0 ? 1 - tail : tail - 1;
}

const gelu = (x: number) => 0.5 * x * (1 + erf(x / Math.SQRT2));

function layerNorm(norm: Linear, x: Float64Array): Float64Array {
  const mean = x.reduce((a, b) => a + b, 0) / x.length;
  const variance = x.reduce((a, b) => a + (b - mean) ** 2, 0) / x.length;
  const inverse = 1 / Math.sqrt(variance + LAYER_NORM_EPS);
  return x.map((v, i) => (v - mean) * inverse * norm.weight[i] + norm.bias[i]);
}

export function forecast(
  model: Model,
  readings: readonly ForecastReading[],
  meals: readonly ForecastMeal[],
  t: number,
): Forecast | null {
  const features = buildFeatures(readings, meals, t);
  if (!features) return null;

  let sequence: ArrayLike<number>[] = features.sequence;
  for (const layer of model.lstm) sequence = runLstm(layer, sequence);
  const last = sequence[sequence.length - 1];

  const stem = apply(model.stem, [...Array.from(last), ...features.side]);
  const inner = apply(model.blockFirst, layerNorm(model.blockNorm, stem)).map(gelu);
  const residual = apply(model.blockSecond, inner);
  const state = layerNorm(model.finalNorm, stem.map((v, i) => v + residual[i])).map(gelu);

  const { now } = features;
  const point = Array.from(apply(model.point, state), (v) => now + v * model.scale);
  const quantile = apply(model.quantile, state);
  const low = point.map((p, h) =>
    Math.min(p, now + quantile[h * QUANTILES] * model.scale - model.calibration[h]));
  const high = point.map((p, h) =>
    Math.max(p, now + quantile[h * QUANTILES + QUANTILES - 1] * model.scale + model.calibration[h]));

  const event = apply(model.event, state); // 3 horizons x [rise, fall]; index 0 is 30 min
  const rise = event[0] - model.thresholds.rise;
  const fall = event[1] - model.thresholds.fall;
  let trend: Trend = "flat";
  if (rise > 0 && rise >= fall) trend = "rising";
  else if (fall > 0) trend = "falling";

  return { t, point, low, high, trend };
}
