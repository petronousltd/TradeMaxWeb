/**
 * The main chart's empty state as an animated glass card over the canvas (instead of plain canvas text):
 *  - no feed → "Connect a feed" with a Connect button;
 *  - feed connecting / no trades yet → an animated loading card (orbit rings, building candles, sweep bar), every feed;
 *  - not enough movement for the chart type → a short hint.
 * It fades out as soon as bars arrive. Called from Chart.render every frame; a no-op unless the state changes.
 */

export type EmptyKind = 'nofeed' | 'waiting' | 'sparse' | null;

const CSS = `
.ces{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none;z-index:3;opacity:0;transition:opacity .35s ease}
.ces.on{opacity:1}
.ces-card{pointer-events:auto;display:flex;flex-direction:column;align-items:center;gap:10px;padding:22px 30px;border-radius:16px;
  background:linear-gradient(180deg,rgba(255,255,255,.07),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.1);
  box-shadow:0 18px 50px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.12);backdrop-filter:blur(10px);
  animation:cesIn .5s cubic-bezier(.2,.8,.2,1)}
.ces-card.small{flex-direction:row;padding:10px 16px;gap:10px;font-size:12.5px}
.ces-t{font-size:15px;font-weight:700;color:var(--text,#e8ecf3);letter-spacing:.2px}
.ces-s{font-size:12px;color:var(--muted,#8b93a5)}
.ces-candles{display:flex;align-items:flex-end;gap:5px;height:42px}
.ces-candles i{width:7px;border-radius:2px;background:linear-gradient(180deg,#3ee0a8,#17a879);animation:cesBar 1.6s ease-in-out infinite}
.ces-candles i:nth-child(even){background:linear-gradient(180deg,#ff7a8a,#d8435a)}
.ces-candles i:nth-child(1){height:40%;animation-delay:0s}.ces-candles i:nth-child(2){height:70%;animation-delay:.12s}
.ces-candles i:nth-child(3){height:55%;animation-delay:.24s}.ces-candles i:nth-child(4){height:85%;animation-delay:.36s}
.ces-candles i:nth-child(5){height:45%;animation-delay:.48s}.ces-candles i:nth-child(6){height:95%;animation-delay:.6s}
.ces-candles i:nth-child(7){height:65%;animation-delay:.72s}
.ces-btn{margin-top:4px;padding:7px 18px;border-radius:999px;font-weight:700;cursor:pointer;color:#1a1300;border:1px solid rgba(255,214,102,.8);
  background:linear-gradient(180deg,#ffd666,#f5b301);box-shadow:0 6px 18px rgba(245,179,1,.35),inset 0 1px 0 rgba(255,255,255,.5);
  animation:cesGlow 2.2s ease-in-out infinite}
.ces-dot{width:10px;height:10px;border-radius:50%;background:#3ee0a8;box-shadow:0 0 0 0 rgba(62,224,168,.6);animation:cesPing 1.4s ease-out infinite}
.ces-card.wait{gap:8px;padding:20px 28px 18px;max-width:min(380px,86%);text-align:center}
.ces-orb{position:relative;width:64px;height:64px;margin-bottom:2px}
.ces-orb b{position:absolute;inset:0;border-radius:50%;border:2px solid transparent}
.ces-orb b:nth-child(1){border-top-color:#3ee0a8;border-right-color:rgba(62,224,168,.35);animation:cesSpin 1.1s linear infinite}
.ces-orb b:nth-child(2){inset:9px;border-bottom-color:#ffd666;border-left-color:rgba(255,214,102,.35);animation:cesSpin 1.6s linear infinite reverse}
.ces-orb b:nth-child(3){inset:18px;border-top-color:#ff7a8a;animation:cesSpin 2.2s linear infinite}
.ces-orb em{position:absolute;left:50%;top:50%;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:#3ee0a8;
  box-shadow:0 0 12px #3ee0a8;animation:cesPing 1.4s ease-out infinite}
.ces-candles.mini{height:22px;gap:4px}
.ces-candles.mini i{width:5px;animation-name:cesGrow}
.ces-prog{width:180px;max-width:100%;height:3px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden;margin-top:2px}
.ces-prog i{display:block;width:40%;height:100%;border-radius:3px;background:linear-gradient(90deg,transparent,#3ee0a8,#ffd666,transparent);
  animation:cesSweep 1.5s ease-in-out infinite}
.ces-card.wait .ces-s{line-height:1.4;overflow-wrap:anywhere}
@keyframes cesSpin{to{transform:rotate(360deg)}}
@keyframes cesGrow{0%{transform:scaleY(.15);opacity:.35}45%,70%{transform:scaleY(1);opacity:1}100%{transform:scaleY(.15);opacity:.35}}
@keyframes cesSweep{from{transform:translateX(-110%)}to{transform:translateX(260%)}}
@keyframes cesIn{from{opacity:0;transform:translateY(8px) scale(.97)}to{opacity:1;transform:none}}
@keyframes cesBar{0%,100%{transform:scaleY(.55)}50%{transform:scaleY(1)}}
@keyframes cesGlow{0%,100%{box-shadow:0 6px 18px rgba(245,179,1,.3),inset 0 1px 0 rgba(255,255,255,.5)}50%{box-shadow:0 6px 28px rgba(245,179,1,.6),inset 0 1px 0 rgba(255,255,255,.5)}}
@keyframes cesPing{0%{box-shadow:0 0 0 0 rgba(62,224,168,.6)}100%{box-shadow:0 0 0 12px rgba(62,224,168,0)}}
@media (prefers-reduced-motion:reduce){.ces-card,.ces-candles i,.ces-btn,.ces-dot,.ces-orb b,.ces-orb em,.ces-prog i{animation:none}}
`;

const state = new WeakMap<HTMLCanvasElement, { el: HTMLElement; key: string }>();
let styled = false;

/** Show / update / hide the empty-state card over this chart canvas. */
export function setChartEmpty(canvas: HTMLCanvasElement, kind: EmptyKind, detail = ''): void {
  const key = kind ? `${kind}|${detail}` : '';
  const cur = state.get(canvas);
  if ((cur?.key ?? '') === key) return;
  if (!kind) {
    if (cur) {
      cur.key = '';
      cur.el.classList.remove('on');
    }
    return;
  }
  if (!styled) {
    const s = document.createElement('style');
    s.textContent = CSS;
    document.head.append(s);
    styled = true;
  }
  let el = cur?.el;
  if (!el) {
    el = document.createElement('div');
    el.className = 'ces';
    // Its own pulsing dot is the loading cue: the app-wide busy ring (loadingFx) would become a grid item before the
    // card and push it below the centre, and add a second spinner.
    el.dataset.busyFx = 'off';
    const host = canvas.parentElement;
    if (!host) return;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.append(el);
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.ces-btn')) document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'connections' } }));
    });
  }
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
  el.innerHTML =
    kind === 'nofeed'
      ? '<div class="ces-card"><div class="ces-candles"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><div class="ces-t">No feed connected</div><div class="ces-s">Pick a market feed to start the chart.</div><button class="ces-btn" type="button">Connect</button></div>'
      : kind === 'waiting'
        ? `<div class="ces-card wait"><div class="ces-orb"><b></b><b></b><b></b><em></em></div><div class="ces-candles mini"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><div class="ces-t">Loading market data</div><div class="ces-s">Waiting for trades${detail ? ` · ${esc(detail)}` : '…'}</div><div class="ces-prog"><i></i></div></div>`
        : `<div class="ces-card small"><span class="ces-s">${esc(detail)}</span></div>`;
  requestAnimationFrame(() => el!.classList.add('on'));
  state.set(canvas, { el, key });
}
