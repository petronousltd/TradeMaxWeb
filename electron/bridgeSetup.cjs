// One-click bridge setup helpers for the desktop app (main process).
// Detects MetaTrader 5 terminals / NinjaTrader 8 / ATAS, copies the bundled bridge files into place and compiles the
// MT5 EA with MetaEditor's command line. Never edits MT5/NT8 settings files and never starts or stops a
// terminal on its own: everything here runs only from an explicit button click in Tools → Bridges.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

/** origin.txt is UTF-16LE with a BOM (some builds write UTF-8). Returns the install path it names. */
function parseOriginTxt(buf) {
  if (!buf || !buf.length) return '';
  let s;
  if (buf[0] === 0xff && buf[1] === 0xfe) s = buf.slice(2).toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.slice(2));
    sw.swap16();
    s = sw.toString('utf16le');
  } else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) s = buf.slice(3).toString('utf8');
  else if (buf.length > 1 && buf[1] === 0) s = buf.toString('utf16le');
  else s = buf.toString('utf8');
  return s.replace(/\0/g, '').split(/\r?\n/)[0].trim();
}

/** Human label for a terminal from its install folder ("C:\Program Files\Pepperstone MetaTrader 5" → "Pepperstone MetaTrader 5"). */
function terminalLabel(installDir) {
  return path.win32.basename(installDir.replace(/[\\/]+$/, '')) || installDir;
}

/**
 * Lists terminal data folders under <appData>\MetaQuotes\Terminal\<hash>\ (pure on the injected fs).
 * running: lower-cased full paths of running terminal64.exe processes.
 */
function detectMt5Terminals({ appData, fsImpl = fs, running = [], bridgeFile = 'TradeMaxBridge' }) {
  const base = path.join(appData, 'MetaQuotes', 'Terminal');
  let entries = [];
  try {
    entries = fsImpl.readdirSync(base);
  } catch {
    return [];
  }
  const out = [];
  for (const name of entries) {
    if (!/^[0-9A-F]{32}$/i.test(name)) continue; // Common, Community, Help …
    const dataDir = path.join(base, name);
    let installDir = '';
    try {
      installDir = parseOriginTxt(fsImpl.readFileSync(path.join(dataDir, 'origin.txt')));
    } catch {
      continue;
    }
    if (!installDir) continue;
    const exists = (p) => {
      try {
        fsImpl.statSync(p);
        return true;
      } catch {
        return false;
      }
    };
    const terminal64 = path.join(installDir, 'terminal64.exe');
    const metaeditor = path.join(installDir, 'MetaEditor64.exe');
    const isMt5 = exists(path.join(dataDir, 'MQL5')) || exists(terminal64);
    if (!isMt5) continue; // MT4 data folders (MQL4) are not supported
    const expertsDir = path.join(dataDir, 'MQL5', 'Experts', 'TradeMax');
    out.push({
      id: name,
      label: terminalLabel(installDir),
      dataDir,
      installDir,
      terminal64: exists(terminal64) ? terminal64 : '',
      metaeditor: exists(metaeditor) ? metaeditor : '',
      running: running.includes(terminal64.toLowerCase()),
      expertsDir,
      installed: exists(path.join(expertsDir, `${bridgeFile}.mq5`)),
      compiled: exists(path.join(expertsDir, `${bridgeFile}.ex5`)),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/** MetaEditor /log output (UTF-16LE) → errors / warnings / result. */
function parseMetaEditorLog(text) {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\0/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errors = [];
  const warnings = [];
  for (const l of lines) {
    const m = /^(.*?)(?:\((\d+),(\d+)\))?\s*:\s*(error|warning)\s+(\d+)\s*:\s*(.*)$/i.exec(l);
    if (!m) continue;
    const item = { file: path.win32.basename(m[1] || ''), line: m[2] ? Number(m[2]) : undefined, col: m[3] ? Number(m[3]) : undefined, code: Number(m[5]), text: m[6] };
    (m[4].toLowerCase() === 'error' ? errors : warnings).push(item);
  }
  const res = /Result:\s*(\d+)\s+errors?,\s*(\d+)\s+warnings?/i.exec(lines.join('\n'));
  const nErr = res ? Number(res[1]) : errors.length;
  const nWarn = res ? Number(res[2]) : warnings.length;
  return { ok: !!res && nErr === 0, errors, warnings, errorCount: nErr, warningCount: nWarn, summary: res ? res[0] : 'no "Result:" line in the MetaEditor log' };
}

function decodeLog(buf) {
  if (!buf || !buf.length) return '';
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf.length > 1 && buf[1] === 0)) return buf.toString('utf16le');
  return buf.toString('utf8');
}

/** Full paths (lower case) of running terminal64.exe processes (Windows; [] elsewhere / on error). */
function runningTerminals() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "Get-Process terminal64 -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => resolve(err ? [] : String(stdout).split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean)),
    );
  });
}

/** Bundled bridge sources: process.resourcesPath/bridges when packaged, the repo's bridges/ in dev. */
function bridgesRoot(electronApp) {
  const packaged = electronApp && electronApp.isPackaged;
  return packaged ? path.join(process.resourcesPath, 'bridges') : path.join(__dirname, '..', 'bridges');
}

/**
 * Copies TradeMaxBridge.mq5 into <data>\MQL5\Experts\TradeMax\ (creates the folder; overwrites the bridge file only)
 * with this install's pairing token written into the EA's Token input, so only this EA pairs with this TradeMax.
 */
function installMt5(term, root, token) {
  const src = path.join(root, 'mt5', 'TradeMaxBridge.mq5');
  fs.mkdirSync(term.expertsDir, { recursive: true });
  const dest = path.join(term.expertsDir, 'TradeMaxBridge.mq5');
  let text = fs.readFileSync(src, 'utf8');
  if (typeof token === 'string' && /^[a-f0-9]{48}$/.test(token)) text = text.replace(/input string Token = "[a-f0-9]*";/, `input string Token = "${token}";`);
  fs.writeFileSync(dest, text);
  return dest;
}

/** Compiles with `MetaEditor64.exe /compile:"<file>" /include:"<data>\MQL5" /log:"<log>"` and parses the log. */
function compileMt5(term, file) {
  return new Promise((resolve) => {
    if (!term.metaeditor) return resolve({ ok: false, errors: [], warnings: [], errorCount: 1, warningCount: 0, summary: 'MetaEditor64.exe not found next to terminal64.exe' });
    const log = path.join(path.dirname(file), 'TradeMaxBridge.compile.log');
    try {
      fs.rmSync(log, { force: true });
    } catch {
      /* none */
    }
    execFile(term.metaeditor, [`/compile:${file}`, `/include:${path.join(term.dataDir, 'MQL5')}`, `/log:${log}`], { windowsHide: true, timeout: 120_000 }, () => {
      // MetaEditor's exit code is not meaningful; the log is.
      let text = '';
      try {
        text = decodeLog(fs.readFileSync(log));
      } catch {
        /* no log */
      }
      const r = parseMetaEditorLog(text);
      resolve({ ...r, log, ex5: fs.existsSync(file.replace(/\.mq5$/i, '.ex5')) });
    });
  });
}

/** Documents\NinjaTrader 8 (custom indicators folder) if NinjaTrader 8 is installed. */
function detectNt8(documentsDir) {
  const root = path.join(documentsDir, 'NinjaTrader 8');
  const indicators = path.join(root, 'bin', 'Custom', 'Indicators');
  const ok = fs.existsSync(root);
  return { found: ok, root, indicators, installed: ok && fs.existsSync(path.join(indicators, 'TradeMaxBridge.cs')) };
}

function installNt8(nt, root) {
  if (!nt.found) throw new Error('NinjaTrader 8 not found');
  fs.mkdirSync(nt.indicators, { recursive: true });
  const dest = path.join(nt.indicators, 'TradeMaxBridge.cs');
  fs.copyFileSync(path.join(root, 'ninjatrader', 'TradeMaxBridge.cs'), dest);
  return dest;
}

/** File name of the prebuilt ATAS indicator (bridges/atas/bin, built by bridges/atas/TradeMax.AtasBridge.csproj). */
const ATAS_DLL = 'TradeMax.AtasBridge.dll';

/**
 * ATAS Platform install (Program Files (x86)\ATAS Platform, or Program Files) and its user indicator folder
 * %APPDATA%\ATAS\Indicators. running: ATAS (OFT.Platform.exe) is running — it keeps loaded indicator DLLs open.
 */
function detectAtas({ programFilesX86 = '', programFiles = '', appData = '', fsImpl = fs, running = false }) {
  const exists = (p) => {
    try {
      fsImpl.statSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const candidates = [programFilesX86, programFiles].filter(Boolean).map((d) => path.join(d, 'ATAS Platform'));
  const installDir = candidates.find((d) => exists(path.join(d, 'ATAS.Indicators.dll')) || exists(path.join(d, 'OFT.Platform.exe'))) || '';
  const dataDir = appData ? path.join(appData, 'ATAS') : '';
  const indicators = dataDir ? path.join(dataDir, 'Indicators') : '';
  return {
    found: !!installDir,
    installDir,
    dataDir,
    dataFound: !!dataDir && exists(dataDir),
    indicators,
    indicatorsFound: !!indicators && exists(indicators),
    installed: !!indicators && exists(path.join(indicators, ATAS_DLL)),
    running: !!running,
  };
}

/** True when OFT.Platform.exe (ATAS) is running (Windows; false elsewhere / on error). */
function atasRunning() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'if (Get-Process OFT.Platform -ErrorAction SilentlyContinue) { "yes" }'],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => resolve(!err && /yes/.test(String(stdout))),
    );
  });
}

/**
 * Copies the packaged prebuilt TradeMax.AtasBridge.dll into %APPDATA%\ATAS\Indicators (creates the folder).
 * Only that one file is written: TradeHub.Indicators.dll and ATAS's own GUID-named DLLs are never touched.
 */
function installAtas(det, root, fsImpl = fs) {
  if (!det.indicators) throw new Error('%APPDATA% not available');
  if (!det.found && !det.dataFound) throw new Error('ATAS not found (no Program Files (x86)\\ATAS Platform and no %APPDATA%\\ATAS)');
  const src = path.join(root, 'atas', 'bin', ATAS_DLL);
  if (!fsImpl.existsSync(src)) throw new Error(`prebuilt ${ATAS_DLL} missing at ${src} — build it with: dotnet build -c Release (in bridges/atas)`);
  fsImpl.mkdirSync(det.indicators, { recursive: true });
  const dest = path.join(det.indicators, ATAS_DLL);
  try {
    fsImpl.copyFileSync(src, dest);
  } catch (e) {
    if (e && (e.code === 'EBUSY' || e.code === 'EPERM')) throw new Error(`${dest} is in use — close ATAS, then press Install again`);
    throw e;
  }
  return dest;
}

/** Manual steps that cannot (and must not) be automated. */
const MT5_STEPS = [
  'In MetaTrader 5: Tools → Options → Expert Advisors → tick "Allow WebRequest for listed URL" and add 127.0.0.1 (needed for the socket).',
  'Open a chart of the symbol you want, then drag Navigator → Expert Advisors → TradeMax → TradeMaxBridge onto it (Common tab: tick "Allow Algo Trading" only if you will use live orders).',
  'Turn the "Algo Trading" toolbar button on (green) — the EA streams data either way, but orders need it.',
  'Order commands stay OFF unless you set the EA input "Allow order commands from TradeMax" = true.',
  'In TradeMax choose Feed → MetaTrader 5 bridge and press Start.',
];

const NT8_STEPS = [
  'Open NinjaTrader 8 → New → NinjaScript Editor and press F5 (or restart NinjaTrader 8) — NT8 compiles changed scripts.',
  'Connect NinjaTrader to your data / Apex connection (Rithmic or Tradovate from the Apex dashboard).',
  'Open a chart of the instrument and add the indicator "TradeMaxBridge" (Indicators dialog). Leave "Allow order commands from TradeMax" off unless you will use live orders.',
  'In TradeMax choose Feed → NinjaTrader 8 bridge (or Apex) and press Start.',
];

const ATAS_STEPS = [
  'Restart ATAS after installing (or updating) the bridge — ATAS loads indicator DLLs from %APPDATA%\\ATAS\\Indicators at startup.',
  'In ATAS connect your data feed (Rithmic, CQG, a crypto exchange …) as usual.',
  'Open a chart of the instrument (a time chart, e.g. 1 min, gives exact footprint history in TradeMax) and add the indicator "TradeMax Bridge" (Indicators dialog). It listens on 127.0.0.1:8768 — data only, no orders.',
  'In TradeMax choose Feed → ATAS bridge and press Start.',
];

module.exports = {
  parseOriginTxt,
  detectMt5Terminals,
  parseMetaEditorLog,
  decodeLog,
  runningTerminals,
  bridgesRoot,
  installMt5,
  compileMt5,
  detectNt8,
  installNt8,
  detectAtas,
  atasRunning,
  installAtas,
  terminalLabel,
  MT5_STEPS,
  NT8_STEPS,
  ATAS_STEPS,
  ATAS_DLL,
};
