"""Example TradeMax Python strategy: marks one-sided delta bars and stacked 400% imbalances.

    python example_orderflow.py      # then enable the Python bridge in TradeMax
"""
from trademax import TradeMax

tm = TradeMax()
state = {"avg_abs_delta": None}


@tm.on_connect
def hello(_msg):
    tm.alert("Python example connected", "info")


@tm.on_bar
def on_bar(b):
    # 1) Delta spike: |delta| > 3x its running average (EMA 0.1).
    d = abs(b["delta"])
    avg = state["avg_abs_delta"] or d
    if avg and d > 3 * avg:
        tm.marker(b["start"], b["close"], "#2bd99f" if b["delta"] > 0 else "#ff5d73", "Δ spike")
        tm.alert(f"Delta spike {b['delta']:+.2f} at {b['close']}")
    state["avg_abs_delta"] = 0.9 * avg + 0.1 * d if avg else d

    # 2) Stacked buy imbalances: ask[p] >= 4x bid[p-1] on 3+ consecutive rows (diagonal, like the footprint).
    levels = sorted(b["levels"])  # [[price, bid, ask], ...]
    run = 0
    for i in range(1, len(levels)):
        _, _, ask = levels[i]
        _, bid_below, _ = levels[i - 1]
        run = run + 1 if ask > 0 and ask >= 4 * max(bid_below, 1e-12) else 0
        if run == 3:
            tm.marker(b["start"], levels[i][0], "#00e5ff", "stacked buy imb")
            break


if __name__ == "__main__":
    tm.run()
