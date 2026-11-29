"""TradeMax GS Quant risk sidecar.

Computes market risk with Goldman Sachs' open-source GS Quant timeseries library (gs_quant.timeseries:
volatility, exponential_volatility, returns, std, beta, correlation, zscores, max_drawdown,
relative_strength_index) on daily closes that TradeMax sends. Offline: no Marquee account and no
network calls — only the analytics library is used. Historical VaR / CVaR and Sharpe (risk-free 0) are
computed here from GS Quant's daily returns (GS Quant's own `var` is a variance, and its Sharpe needs
Marquee rates).

  GET  /health -> {"ok": true, "gs_quant": "2.3.4"}
  POST /risk   -> body {"series": {"SYM": {"t": [ms...], "c": [close...]}}, "benchmark": "SYM"?,
                        "short": 22, "long": 66, "corrMax": 15}
               <- {"symbols": {"SYM": {...metrics}}, "skipped": {...}, "corr": {"symbols": [...],
                   "matrix": [[...]]} | null, "benchmark": "SYM" | null, "engine": "gs_quant 2.3.4"}

Started by TradeMax (electron/gsquant.cjs) on 127.0.0.1, or as a Docker Compose service for the web
build. Usage: python gsquant_server.py [--host 127.0.0.1] [--port 6910]
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

warnings.filterwarnings("ignore")

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
import gs_quant  # noqa: E402
import gs_quant.timeseries as ts  # noqa: E402
from gs_quant.timeseries import Window  # noqa: E402

VERSION = getattr(gs_quant, "__version__", "?")
MAX_BODY = 8 * 1024 * 1024
MAX_SYMBOLS = 40
MAX_POINTS = 3000
MIN_POINTS = 30


def _num(v):
    """JSON-safe float (NaN / inf -> None)."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _last(s):
    if not isinstance(s, pd.Series):
        return _num(s)
    s = s.dropna()
    return _num(s.iloc[-1]) if len(s) else None


def to_series(obj):
    """{"t": [ms], "c": [close]} -> daily close series (one value per day, ascending, positive)."""
    if not isinstance(obj, dict):
        return None
    t, c = obj.get("t"), obj.get("c")
    if not isinstance(t, list) or not isinstance(c, list) or len(t) != len(c) or not t:
        return None
    if len(t) > MAX_POINTS:
        t, c = t[-MAX_POINTS:], c[-MAX_POINTS:]
    rows = [(int(a), float(b)) for a, b in zip(t, c) if _num(a) is not None and _num(b) is not None and float(b) > 0]
    if not rows:
        return None
    idx = pd.to_datetime([r[0] for r in rows], unit="ms", utc=True).tz_convert(None).normalize()
    s = pd.Series([r[1] for r in rows], index=idx)
    s = s[~s.index.duplicated(keep="last")].sort_index()
    return s if len(s) >= MIN_POINTS else None


def periods_per_year(s: pd.Series) -> int:
    """365 for markets that trade every day (crypto, synthetics), else 252."""
    return 365 if any(d.weekday() >= 5 for d in s.index[-60:]) else 252


def metrics(s: pd.Series, bench, short: int, long_: int) -> dict:
    def W(n: int) -> Window:
        return Window(min(n, len(s)), 0)

    rets = ts.returns(s).dropna()  # simple daily returns (GS Quant)
    ppy = periods_per_year(s)
    last = float(s.iloc[-1])

    def ret(n: int):
        return _num((last / float(s.iloc[-1 - n]) - 1) * 100) if len(s) > n else None

    vol_short = ts.volatility(s, W(short))  # annualised %, GS Quant
    vol_hist = vol_short.dropna()
    vol_pct = _num((vol_hist.iloc[-252:] <= vol_hist.iloc[-1]).mean() * 100) if len(vol_hist) >= 20 else None
    yr = rets.iloc[-252:]
    var95 = cvar95 = sharpe = None
    if len(yr) >= 20:
        q = float(np.percentile(yr, 5))
        var95 = _num(-q * 100)
        cvar95 = _num(-float(yr[yr <= q].mean()) * 100)
        sd = float(yr.std())
        sharpe = _num(float(yr.mean()) / sd * math.sqrt(ppy)) if sd > 0 else None
    one_year = s.iloc[-(ppy + 1):]
    out = {
        "last": _num(last),
        "points": int(len(s)),
        "asOf": s.index[-1].strftime("%Y-%m-%d"),
        "periodsPerYear": ppy,
        "ret1d": ret(1),
        "ret5d": ret(5),
        "ret22d": ret(22),
        "volShort": _last(vol_short),
        "volLong": _last(ts.volatility(s, W(long_))),
        "volEwma": _last(ts.exponential_volatility(s)),
        "volPctile": vol_pct,
        "dailySigma": _last(ts.std(rets, Window(min(short, len(rets)), 0))),
        "var95": var95,
        "cvar95": cvar95,
        "maxDrawdown": _last(ts.max_drawdown(one_year, Window(len(one_year), 0))),
        "sharpe": sharpe,
        "z20": _last(ts.zscores(s, W(20))),
        "rsi14": _last(ts.relative_strength_index(s, 14)),
        "beta": None,
        "corrBench": None,
    }
    if bench is not None:
        a, b = s.align(bench, join="inner")
        if len(a) >= MIN_POINTS:
            w = Window(min(long_, len(a)), 0)
            out["beta"] = _last(ts.beta(a, b, w))
            out["corrBench"] = _last(ts.correlation(a, b, w))
    return out


def corr_matrix(series: dict, long_: int) -> dict:
    names = list(series)
    m = [[1.0 if i == j else None for j in range(len(names))] for i in range(len(names))]
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            a, b = series[names[i]].align(series[names[j]], join="inner")
            v = _last(ts.correlation(a, b, Window(min(long_, len(a)), 0))) if len(a) >= MIN_POINTS else None
            m[i][j] = m[j][i] = v
    return {"symbols": names, "matrix": m}


def risk(body: dict) -> dict:
    raw = body.get("series")
    if not isinstance(raw, dict) or not raw:
        raise ValueError("series: an object of {t, c} per symbol is required")
    if len(raw) > MAX_SYMBOLS:
        raise ValueError(f"at most {MAX_SYMBOLS} symbols")
    short = int(body.get("short") or 22)
    long_ = int(body.get("long") or 66)
    if not (5 <= short <= 252 and 10 <= long_ <= 504):
        raise ValueError("windows out of range")
    series, skipped = {}, {}
    for k, v in raw.items():
        s = to_series(v)
        if s is None:
            skipped[str(k)[:40]] = f"fewer than {MIN_POINTS} daily closes"
        else:
            series[str(k)[:40]] = s
    bname = body.get("benchmark")
    bench = series.get(bname) if isinstance(bname, str) else None
    out = {}
    for k, s in series.items():
        try:
            out[k] = metrics(s, bench if k != bname else None, short, long_)
        except Exception as e:  # one bad series must not sink the rest
            skipped[k] = f"{type(e).__name__}: {str(e)[:120]}"
    cmax = max(2, min(int(body.get("corrMax") or 15), 25))
    corr = corr_matrix({k: series[k] for k in list(out)[:cmax]}, long_) if len(out) >= 2 else None
    return {"symbols": out, "skipped": skipped, "corr": corr, "benchmark": bname if bench is not None else None, "engine": f"gs_quant {VERSION}"}


class Handler(BaseHTTPRequestHandler):
    server_version = "TradeMaxGsQuant/1"

    def _send(self, code: int, obj: dict) -> None:
        data = json.dumps(obj, allow_nan=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_a) -> None:  # quiet
        return

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._send(200, {"ok": True, "gs_quant": VERSION})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/risk":
            self._send(404, {"error": "not found"})
            return
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            self._send(413, {"error": "body missing or too large"})
            return
        try:
            body = json.loads(self.rfile.read(n))
            self._send(200, risk(body if isinstance(body, dict) else {}))
        except ValueError as e:
            self._send(400, {"error": str(e)[:300]})
        except Exception as e:  # pragma: no cover
            self._send(500, {"error": f"{type(e).__name__}: {str(e)[:300]}"})


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=6910)
    a = ap.parse_args(argv)
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print(f"gsquant sidecar on {a.host}:{a.port} (gs_quant {VERSION})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
