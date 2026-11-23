/**
 * ERL/IRL version of CDX: every CDX trade with your saved CDX settings. OTE fills become a limit at the OTE entry known
 * on the bar before the fill (the OTE level is final at that close); Signals-only / Confluence / Rally entries are market
 * entries at the signal bar's close. Stop = the CDX stop, target = its T2 (T1 when there is no T2).
 * Structure alignment (when on) uses the structure timeframe resampled from the chart's bars.
 */
import { cdxBias, CdxBar, htfBiasAt, runCdx } from '../../../indicators/cdx';
import type { EiSignal } from '../../../indicators/erlIrl';
import { aggregate } from '../../../indicators/poiCisd';
import { CDX_UI_DEFAULTS, cdxParamsOf, CdxSettings } from '../../cdxMount';
import { EiAdapter, readStore } from '../types';

function loadCdx(): CdxSettings {
  const v2 = readStore<CdxSettings>('trademax.cdx.v2');
  if (Object.keys(v2).length) return { ...CDX_UI_DEFAULTS, ...v2 };
  const { engine: _oldEngine, ...v1 } = readStore<CdxSettings>('trademax.cdx.v1');
  return { ...CDX_UI_DEFAULTS, ...v1 };
}

export const cdxAdapter: EiAdapter = {
  id: 'cdx',
  name: 'CDX',
  group: 'Momentum & other',
  note: 'Each CDX trade: OTE fills → limit at the OTE entry (known the bar before the fill); signal / confluence / rally entries → market at the close. CDX stop, T2 target.',
  minBars: 60,
  signals: ({ bars, barMs }) => {
    if (bars.length < 30) return [];
    const S = loadCdx();
    const p = cdxParamsOf(S);
    const cb: CdxBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    let structBiasAt: ((t: number) => number) | undefined;
    if (S.structAlign && S.structTF > barMs) {
      const hb: CdxBar[] = aggregate(cb, S.structTF).map((g) => ({ t: g.t, o: g.o, h: g.h, l: g.l, c: g.c }));
      const hbias = cdxBias(hb);
      if (hb.length) structBiasAt = (t) => htfBiasAt(hb, hbias, t);
    }
    const res = runCdx(cb, p, { tfMs: barMs || 60_000, structBiasAt });
    const isOte = p.mode === 'Signals + OTE';
    const out: EiSignal[] = [];
    for (const t of res.trades) {
      const limit = isOte && !t.rally;
      const i = limit ? t.i - 1 : t.i;
      if (i < 0) continue;
      const target = Number.isFinite(t.t2) ? t.t2 : t.t1;
      if (!Number.isFinite(target) || !((t.entry - t.stop) * t.dir > 0) || !((target - t.entry) * t.dir > 0)) continue;
      const sub = t.rally ? 'rally' : limit ? 'ote' : 'sig';
      out.push({
        key: `cdx|${t.dir}|${bars[i].t}|${sub}`,
        dir: t.dir,
        i,
        entry: limit ? t.entry : bars[i].c,
        stop: t.stop,
        target,
        limit,
        label: t.rally ? 'CDX rally' : limit ? 'CDX OTE' : 'CDX',
      });
    }
    return out;
  },
};
