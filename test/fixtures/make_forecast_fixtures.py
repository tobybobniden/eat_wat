"""Write model.json, replay.json and golden.json for test/forecast.test.ts.

Random weights (fixed seed) and synthetic data only. Features are built here
independently of src/forecast.ts, and the network is evaluated with PyTorch.
Run from the eat_wat root with the GlucoGuard q3-neural environment:

    <GlucoGuard>/artifacts/envs/q3-neural/Scripts/python.exe -I test/fixtures/make_forecast_fixtures.py
"""
import argparse
import json
import math
from pathlib import Path

import torch
from torch import nn

SEED = 20261208
SCALE = 25.
MIN = 60_000
START = 1_767_225_600_000  # 2026-01-01 00:00, local time encoded as UTC
CALIBRATION = {'30': 3.5, '15': -1.25, '60': 7.}


# Same layout and state_dict names as Block / Head / MultiTask in the research scripts.
class Block(nn.Module):
    def __init__(self, width):
        super().__init__()
        self.body = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, width), nn.GELU(), nn.Dropout(.1),
                                  nn.Linear(width, width))

    def forward(self, x):
        return x + self.body(x)


class Body(nn.Module):
    def __init__(self, inputs, width):
        super().__init__()
        self.body = nn.Sequential(nn.Linear(inputs, width), Block(width), nn.LayerNorm(width), nn.GELU())

    def forward(self, x):
        return self.body(x)


class App(nn.Module):
    def __init__(self, hidden, width):
        super().__init__()
        self.rnn = nn.LSTM(3, hidden, 2, batch_first=True, dropout=.1)
        self.body = Body(hidden + 10, width)
        self.point = nn.Linear(width, 3)
        self.quantile = nn.Linear(width, 15)
        self.event = nn.Linear(width, 6)

    def forward(self, sequence, side):
        state = self.body(torch.cat([self.rnn(sequence)[0][:, -1], side], 1))
        return self.point(state), self.quantile(state).view(-1, 3, 5), self.event(state).view(-1, 3, 2)


def synthetic():
    rng = torch.Generator().manual_seed(SEED)
    noise = lambda: torch.rand((), generator=rng).item()
    meals = [[START + int(m) * MIN, c] for m, c in (
        (7 * 60 + 40, 45), (12 * 60, 60), (12 * 60 + 5, 15), (18 * 60 + 30, 80),
        (24 * 60 + 8 * 60, 30), (24 * 60 + 13 * 60 + 15, 70), (24 * 60 + 23 * 60 + 50, 25))]
    readings = []
    for i in range(2 * 288):
        minute = i * 5
        if 15 * 60 <= minute < 17 * 60 or 33 * 60 <= minute < 33 * 60 + 40:  # sensor gaps
            continue
        if i % 288 and noise() < .06:  # isolated dropouts
            continue
        ts = START + minute * MIN + int(noise() * 90) * 1000
        bump = 0.
        for when, carbs in meals:
            since = (ts - when) / MIN
            if since > 0:
                bump += carbs * (since / 45) * math.exp(1 - since / 45)
        readings.append([ts, round(105 + 15 * math.sin(minute / 190) + bump + 6 * (noise() - .5))])
    return readings, meals


def features(readings, meals, t):
    past = [(ts, g) for ts, g in readings if ts <= t]
    now = max(past)[1]
    sequence = []
    for k in range(48):
        at = t - 15 * MIN * (47 - k)
        near = [(abs(ts - at), ts, g) for ts, g in past if abs(ts - at) <= 450_000]
        carbs = sum(c for ts, c in meals if at - 15 * MIN < ts <= at)
        sequence.append([(min(near)[2] - now) / 40 if near else 0., 1. if near else 0., carbs / 20])
    h = (t // 3_600_000) % 24 + (t // MIN) % 60 / 60
    a = 2 * math.pi * h / 24
    side = [(now - 130) / 50, math.sin(a), math.cos(a), math.sin(2 * a), math.cos(2 * a)]
    return now, sequence, side + [step[0] for step in sequence[-5:]]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--hidden', type=int, default=8)
    parser.add_argument('--width', type=int, default=12)
    args = parser.parse_args()

    torch.manual_seed(SEED)
    torch.set_num_threads(1)
    model = App(args.hidden, args.width).eval()
    with torch.no_grad():  # larger than default so every gate and nonlinearity matters
        for name, value in model.named_parameters():
            value.normal_(0, .7 if name.startswith('rnn.') else .35)

    readings, meals = synthetic()
    # Origins: short history, around meals, after each gap, around midnight, plus a regular spread.
    wanted = [0, 90, 7 * 60 + 45, 12 * 60 + 15, 17 * 60 + 5, 19 * 60 + 30, 24 * 60, 33 * 60 + 45]
    wanted += list(range(5 * 60, 48 * 60, 115))
    origins = sorted({next(ts for ts, _ in readings if ts >= START + m * MIN) for m in wanted})
    inputs = [features(readings, meals, t) for t in origins]
    with torch.no_grad():
        point, quantile, event = model(torch.tensor([x[1] for x in inputs]), torch.tensor([x[2] for x in inputs]))

    # Thresholds inside the observed logit range, so all three trend labels occur.
    thresholds = {name: float(event[:, 0, i].quantile(.65)) for i, name in enumerate(('rise', 'fall'))}
    cases = []
    for row, (t, (now, _, _)) in enumerate(zip(origins, inputs)):
        result = {'t': t, 'point': [], 'low': [], 'high': []}
        for h, key in enumerate(('30', '15', '60')):
            p = now + float(point[row, h]) * SCALE
            low = now + float(quantile[row, h, 0]) * SCALE - CALIBRATION[key]
            high = now + float(quantile[row, h, 4]) * SCALE + CALIBRATION[key]
            result['point'].append(round(p, 5))
            result['low'].append(round(min(low, p), 5))
            result['high'].append(round(max(high, p), 5))
        rise = float(event[row, 0, 0]) - thresholds['rise']
        fall = float(event[row, 0, 1]) - thresholds['fall']
        result['trend'] = 'flat' if rise <= 0 and fall <= 0 else 'rising' if rise >= fall else 'falling'
        cases.append(result)

    weights = {name: {'shape': list(v.shape), 'data': [float(f'{x:.9g}') for x in v.flatten().tolist()]}
               for name, v in model.state_dict().items()}
    files = {
        'model.json': {'version': 1, 'kind': 'lstm', 'scale': SCALE, 'horizons': [30, 15, 60],
                       'calibration': CALIBRATION, 'thresholds': thresholds, 'weights': weights},
        'replay.json': {'participant': 'synthetic', 'source': 'synthetic', 'readings': readings, 'meals': meals},
        'golden.json': {'cases': cases},
    }
    args.out.mkdir(parents=True, exist_ok=True)
    for name, content in files.items():
        (args.out / name).write_text(json.dumps(content, separators=(',', ':')) + '\n', encoding='utf-8')
    print(len(cases), 'cases;', {k: sum(c['trend'] == k for c in cases) for k in ('rising', 'flat', 'falling')})


if __name__ == '__main__':
    main()
