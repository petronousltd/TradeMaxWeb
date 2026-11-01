"""Downloads the ribbon command icons from Icons8 (free licence: credit icons8.com in Help → About).

Each command lists candidate Icons8 icon names; the first that exists in the Fluency style (then the
"color" style) is saved as public/icons/<key>.png. Writes public/icons/manifest.json (key → source URL).
Run from the project root:  python scripts/fetch-icons.py
"""
import json
import os
import urllib.request

STYLES = ["fluency", "color"]
SIZE = 48
OUT = os.path.join("public", "icons")

# key: candidate icons8 names (first that exists wins)
ICONS = {
    "save": ["save"], "open": ["opened-folder"], "export": ["download"], "import": ["upload"],
    "record": ["record", "circled-dot"], "journal": ["journal", "notebook"], "camera": ["camera"],
    "start": ["play", "play-button-circled"], "stop": ["stop", "stop-squared"], "setups": ["goal", "target"],
    "rank": ["leaderboard", "podium", "finish-flag"], "risk": ["scales", "balance"],
    "footprint": ["grid", "table"], "candles": ["candle-sticks", "combo-chart", "bar-chart"],
    "zoom-in": ["zoom-in"], "zoom-out": ["zoom-out"], "reset": ["synchronize", "refresh", "restart"],
    "add": ["add", "plus"], "clear": ["delete-sign", "cancel"], "replay": ["rewind", "replay"],
    "exit": ["exit", "close-window"], "realtime": ["fast-forward", "end"], "copy": ["copy", "clipboard"],
    "indicators": ["line-chart", "graph"], "upload": ["upload-to-cloud", "upload"], "code": ["code", "source-code"],
    "orderflow": ["bar-chart", "stocks"], "institutional": ["bank-building", "museum"], "models": ["calculator"],
    "suite": ["flash-on", "lightning-bolt"], "levels": ["horizontal-line", "menu", "list"],
    "structure": ["hierarchy", "workflow"], "shield": ["shield", "security-shield-green"],
    "profiles": ["bar-chart", "statistics"], "sessions": ["clock", "time"], "delta": ["triangle-stroked", "change"],
    "correlation": ["link", "connected"], "trade-manager": ["goal", "target"],
    "lines": ["line", "ruler"], "fib": ["golden-ratio", "fibonacci-circles", "spiral"], "patterns": ["polyline", "pattern"],
    "projection": ["up", "arrow"], "shapes": ["shapes", "rectangle"], "annotation": ["text", "font-size"],
    "brush": ["paint-brush", "brush"], "magnet": ["magnet"], "keep": ["pin", "push-pin"], "lock": ["lock"],
    "hide": ["hide", "invisible"], "undo": ["undo"], "redo": ["redo"], "trash": ["trash", "delete"],
    "objects": ["list", "bulleted-list"], "gann-fan": ["fan", "line-chart"], "gann-box": ["box", "square"],
    "square9": ["square", "grid-3"], "cycles": ["timer", "stopwatch"],
    "buy": ["buy", "up-squared", "sort-up"], "sell": ["sell", "down-squared", "sort-down"], "flatten": ["stop-squared", "stop"],
    "brackets": ["settings", "gear"], "strategy": ["bot", "robot", "android-os"], "alerts": ["alarm", "bell", "appointment-reminders"],
    "tape": ["receipt", "bill", "purchase-order"], "depth": ["sort", "data-transfer"], "vista": ["heat-map", "table"],
    "liquidity": ["water", "drop-of-blood"], "backtest": ["increase", "positive-dynamic", "line-chart"],
    "builder": ["lego", "toy-brick", "brick"], "scanner": ["search", "detective"], "options": ["options", "pie-chart"],
    "positioning": ["user-group-man-man", "conference-call", "people"], "calendar": ["calendar"],
    "onchain": ["blockchain-technology", "bitcoin", "chain"], "quant": ["sigma", "math", "formula-fx"],
    "arb": ["exchange", "transfer"], "funding": ["percentage", "discount"], "volatility": ["combo-chart", "area-chart"],
    "algo": ["hourglass", "time"], "recorder": ["microphone", "record"], "plugins": ["puzzle", "plugin"],
    "python": ["python"], "dtc": ["electrical", "plug"], "dns": ["shield", "security-checked"], "network": ["wifi", "signal"],
    "fullscreen": ["full-screen", "fit-to-width"], "sidebar": ["sidebar-menu", "left-navigation-toolbar"], "cube": ["cube", "3d"],
    "layout1": ["rectangle", "square"], "layout2": ["split", "columns"], "layout3": ["layout", "grid"],
    "layout4": ["grid-2", "grid"], "popout": ["external-link", "open-in-window"], "quote": ["stock-share", "stocks-growth", "money"],
    "dom": ["signal", "bar-chart"], "signals": ["activity-history", "list"], "cascade": ["windows-10", "copy"],
    "minimize": ["minimize-window", "minus"], "dock": ["dock", "maximize-window"],
    "lessons": ["graduation-cap", "student-male"], "shortcuts": ["keyboard"], "about": ["info"],
    "range": ["rectangle", "border"], "vwap": ["line-chart", "wavy-line"], "zones": ["layers"], "gap": ["expand", "resize-vertical"],
    "control": ["scales", "speedometer"], "poc": ["target", "bullseye"], "ladder": ["stairs", "ladder"], "auction": ["auction", "gavel"],
    "equal": ["equal-sign", "equal"], "spikes": ["volume-up", "bar-chart"], "reversal": ["u-turn", "reverse"], "favourites": ["star"],
    "darvas": ["box", "square"], "rangefib": ["nautilus", "golden-ratio"], "failed": ["cancel", "error"], "untested": ["dashed-line", "horizontal-line"],
    "swing": ["sine", "line-chart"], "htf": ["candle-sticks", "combo-chart"], "pressure": ["pressure", "speedometer"],
    "volsetup": ["diamond", "gem"], "size": ["resize", "ruler"],
}


def fetch(url):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            if r.status == 200 and r.headers.get_content_type() == "image/png":
                return r.read()
    except Exception:
        pass
    return b""


def main():
    os.makedirs(OUT, exist_ok=True)
    manifest, missing = {}, []
    for key, names in ICONS.items():
        got = False
        for style in STYLES:
            for n in names:
                url = f"https://img.icons8.com/{style}/{SIZE}/{n}.png"
                data = fetch(url)
                if data:
                    with open(os.path.join(OUT, f"{key}.png"), "wb") as f:
                        f.write(data)
                    manifest[key] = url
                    got = True
                    break
            if got:
                break
        if not got:
            missing.append(key)
        print(("ok   " if got else "MISS ") + key + ("  " + manifest[key] if got else ""))
    with open(os.path.join(OUT, "manifest.json"), "w") as f:
        json.dump({"source": "https://icons8.com (free licence; credited in Help → About)", "icons": manifest}, f, indent=1)
    print(f"\n{len(manifest)} downloaded, {len(missing)} missing: {missing}")


if __name__ == "__main__":
    main()
