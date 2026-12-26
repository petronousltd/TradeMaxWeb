/**
 * TradingView-style drawing layer for the main chart: tool state machine (click-click / drag / freehand /
 * open-ended), selection, handle editing, move, Shift angle-constraint, magnet, lock/hide, duplicate, copy/paste
 * across symbols, undo/redo, context menu, style editor, object tree and alerts on drawings.
 *
 * Mouse ownership: while a drawing tool is active (or a drawing is being dragged) chart.toolActive is true, so
 * the chart does not pan. Activating a drawing tool releases any active [data-gann] tool and vice versa (the
 * active group button carries data-tool + .active, which the Gann module clicks to release it).
 */
import type { OrderflowApp } from '../app';
import type { GannItem } from '../analysis/gann';
import { vwapSeries } from '../core/institutional';
import {
  DrawingAlertEvaluator,
  DrawingAlertRule,
  FiredDrawingAlert,
  defaultCondition,
  loadAlertRules,
  saveAlertRules,
} from '../drawing/alerts';
import { constrainAngle, magnetSnap, MagnetMode, positionStats } from '../drawing/geometry';
import { calcAmounts, calcCfgOf, calcLines, calcLock, calcLockLine, sizeCalc } from '../exec/sizeCalc';
import { propAccountNow, propPosition, propPositionLines, propStake } from '../exec/propPosition';
import { stakeLines } from '../exec/stakeCalc';
import { symbolLimits } from '../feeds/symbols';
import type { TradePlan } from '../notify/message';
import { CHANNEL_NAME, getOutbox, notifyOut } from '../notify/outbox';
import { CommandStack } from '../drawing/history';
import {
  applyTemplate,
  defaultVisibility,
  deleteTemplate,
  getDefault,
  getTemplate,
  isDefaultVisibility,
  listTemplates,
  restyle,
  saveTemplate,
  setDefault,
  setPoint,
  templateOf,
  TF_UNITS,
  visibleOnTf,
} from '../drawing/edit';
import {
  cloneObj,
  displayName,
  DObj,
  GROUPS,
  loadObjs,
  makeObj,
  newId,
  saveObjs,
  TOOL_BY_KIND,
  ToolDef,
  ToolGroup,
  ToolKind,
  TOOLS,
  TP,
  validateObj,
} from '../drawing/model';
import { applyHandle, expandSingleClick, fmtNum, handlePoints, hitHandle, hitTopmost, moveObj, Prim, PrimCtx, primitives, textBox } from '../drawing/primitives';
import type { ChartTransform, ChartView } from './chart';
import type { GannOverlay } from './gannOverlay';
import { askText } from './askText';

const CLIP_KEY = 'trademax.drawings.clipboard';
const PREFS_KEY = 'trademax.drawings.prefs';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function store(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

interface Creating {
  kind: ToolKind;
  pts: TP[];
  cursor?: TP;
  downXY?: { x: number; y: number };
}

interface Dragging {
  id: string;
  /** -1 = move whole object. */
  handle: number;
  start: TP;
  orig: DObj;
  before: DObj[];
  moved: boolean;
  /** Objects moved together (the selection when the grabbed object is part of it). */
  ids: string[];
  origs: DObj[];
  /** Ctrl / Cmd held: no move = toggle selection, move = drag copies. */
  ctrl: boolean;
  cloned: boolean;
}

interface Prefs {
  magnet: MagnetMode;
  keep: boolean;
  lastByGroup: Partial<Record<ToolGroup, ToolKind>>;
}

export interface DrawingToolsOptions {
  app: OrderflowApp;
  chart: ChartView;
  notify(text: string): void;
  /** Gann overlay for the object tree (optional). */
  gann?: GannOverlay;
}

export class DrawingTools {
  objs: DObj[] = [];
  symbol = '';
  selectedId?: string;
  /** Further selected objects (Ctrl+click, Ctrl+A); selectedId is the primary one. */
  extraSel = new Set<string>();
  tool?: ToolKind;
  magnet: MagnetMode = 'off';
  keepDrawing = false;
  lockAll = false;
  hideAll = false;
  readonly alerts = new DrawingAlertEvaluator();
  private creating?: Creating;
  private drag?: Dragging;
  private tempToolActive = false;
  private readonly histories = new Map<string, CommandStack<DObj[]>>();
  private lastByGroup: Partial<Record<ToolGroup, ToolKind>> = {};
  private vwapCache?: { key: string; pts: TP[] };
  private readonly canvas: HTMLCanvasElement;
  private menuEl?: HTMLElement;
  private popEl?: HTMLElement;
  private treeEl?: HTMLElement;
  private toolbarEl?: HTMLElement;
  /** Floating icon dock (left edge by default; drag to any side). */
  private dockEl?: HTMLElement;
  /** Floating toolbar over the selected object(s). */
  private fbarEl?: HTMLElement;
  private fbarSig = '';
  /** Objects before a live colour pick (one undo step per pick). */
  private fbarBefore?: DObj[];
  /** Where the user dragged the floating toolbar to (else it follows the object). */
  private fbarPos?: { x: number; y: number };

  constructor(private readonly o: DrawingToolsOptions) {
    this.canvas = document.getElementById('chart') as HTMLCanvasElement;
    this.loadPrefs();
    injectCss();
    const prev = o.chart.overlay;
    o.chart.overlay = (g, t) => {
      prev?.(g, t);
      this.syncSymbol();
      this.draw(g, t);
    };
    this.bindMouse();
    this.bindKeys();
    setInterval(() => this.syncSymbol(), 500);
    this.syncSymbol();
  }

  // ── State helpers ──────────────────────────────────────────────────────
  private get app(): OrderflowApp {
    return this.o.app;
  }
  private get t(): ChartTransform | undefined {
    return this.o.chart.transform;
  }
  private get history(): CommandStack<DObj[]> {
    let h = this.histories.get(this.symbol);
    if (!h) this.histories.set(this.symbol, (h = new CommandStack<DObj[]>()));
    return h;
  }
  private dirty(): void {
    this.app.dirty = true;
  }
  get selected(): DObj | undefined {
    return this.objs.find((d) => d.id === this.selectedId);
  }
  /** Every selected id (primary + additions). */
  selIds(): Set<string> {
    const s = new Set(this.extraSel);
    if (this.selectedId) s.add(this.selectedId);
    return s;
  }
  /** Objects shown on the current timeframe (per-object Visibility settings). */
  shown(): DObj[] {
    const tf = this.app.cfg.timeframeMs;
    return this.objs.filter((d) => visibleOnTf(d, tf));
  }
  /** Selects one object (add = keep the current selection and add it). */
  select(id: string | undefined, add = false): void {
    if (!add) this.extraSel.clear();
    else if (this.selectedId && this.selectedId !== id) this.extraSel.add(this.selectedId);
    this.selectedId = id;
    if (id) this.extraSel.delete(id);
  }
  private toggleSel(id: string): void {
    if (!this.selIds().has(id)) this.select(id, true);
    else if (this.selectedId === id) {
      const next = [...this.extraSel].pop();
      if (next) this.extraSel.delete(next);
      this.selectedId = next;
    } else this.extraSel.delete(id);
    this.renderTree();
    this.dirty();
  }
  selectAll(): void {
    const ids = this.shown().filter((d) => !d.hidden).map((d) => d.id);
    this.selectedId = ids.pop();
    this.extraSel = new Set(ids);
    this.renderTree();
    this.dirty();
  }
  /** Long / short tools with a stop-loss $ and take-profit $: the size from the moved line, the other line placed so
   *  the stop loses exactly slAmt and the target makes exactly tpAmt (src/exec/sizeCalc.ts calcLock). */
  lockPos(d: DObj, moved: 'stop' | 'target'): DObj {
    if ((d.kind !== 'long' && d.kind !== 'short') || !d.pos || !(d.pos.slAmt && d.pos.slAmt > 0) || !(d.pos.tpAmt && d.pos.tpAmt > 0)) return d;
    const entry = d.pts[0].p;
    const cfg = calcCfgOf(d.pos, this.app.feed?.symbol ?? this.symbol, entry);
    const k = calcLock(d.kind, entry, d.pts[2].p, d.pts[1].p, moved, d.pos.slAmt, d.pos.tpAmt, d.pos.account, cfg);
    if (!k) return d;
    const pts = d.pts.map((p) => ({ ...p }));
    pts[1] = { t: pts[1].t, p: k.target };
    pts[2] = { t: pts[2].t, p: k.stop };
    return { ...d, pts };
  }

  primCtx(): PrimCtx {
    const bars = this.app.fp?.bars ?? [];
    const barMs = this.app.cfg.timeframeMs;
    return { bars, barMs, vwapFrom: (t) => this.vwapFrom(t), symbol: this.app.feed?.symbol ?? this.symbol };
  }

  private vwapFrom(anchorT: number): TP[] {
    const bars = this.app.fp?.bars ?? [];
    const barMs = this.app.cfg.timeframeMs;
    const key = `${anchorT}|${bars.length}|${bars[bars.length - 1]?.close}`;
    if (this.vwapCache?.key === key) return this.vwapCache.pts;
    const idx = bars.findIndex((b) => b.start + barMs > anchorT);
    let pts: TP[] = [];
    if (idx >= 0 && this.app.grid) {
      const v = vwapSeries(bars, this.app.grid, () => false, idx);
      pts = [];
      for (let i = idx; i < bars.length; i++) {
        const p = v[i];
        if (p) pts.push({ t: bars[i].start + barMs / 2, p: p.vwap });
      }
    }
    this.vwapCache = { key, pts };
    return pts;
  }

  /** Reloads drawings + alert rules when the main feed's symbol changes. */
  syncSymbol(): void {
    const sym = this.app.feed?.symbol || 'default';
    if (sym === this.symbol) return;
    this.symbol = sym;
    const s = store();
    this.objs = s ? loadObjs(s, sym) : [];
    this.alerts.rules = s ? loadAlertRules(s, sym) : [];
    this.removedAlerts = [];
    this.alerts.reset();
    this.selectedId = undefined;
    this.creating = undefined;
    this.drag = undefined;
    this.closePopups();
    this.renderTree();
    this.dirty();
  }

  private persist(): void {
    const s = store();
    try {
      if (s) saveObjs(s, this.symbol || 'default', this.objs);
    } catch {
      /* storage full/unavailable */
    }
    this.renderTree();
    this.dirty();
  }

  private persistAlerts(): void {
    const s = store();
    try {
      if (s) saveAlertRules(s, this.symbol || 'default', this.alerts.rules);
    } catch {
      /* ignore */
    }
  }

  /** Applies a new list as one undoable command. */
  commit(label: string, next: DObj[], before: DObj[] = this.objs): void {
    this.history.push(label, before.map(cloneObj), next.map(cloneObj));
    this.objs = next;
    // Alerts of removed drawings go with them.
    this.syncAlerts();
    if (this.selectedId && !next.some((d) => d.id === this.selectedId)) this.selectedId = undefined;
    this.persist();
  }

  /** Alerts of drawings that were deleted; undo brings them back with the drawing. */
  private removedAlerts: DrawingTools['alerts']['rules'] = [];

  private syncAlerts(): void {
    const ids = new Set(this.objs.map((d) => d.id));
    const have = new Set(this.alerts.rules.map((r) => r.id));
    const all = [...this.alerts.rules, ...this.removedAlerts.filter((r) => !have.has(r.id))];
    const rules = all.filter((r) => ids.has(r.drawingId));
    const changed = rules.length !== this.alerts.rules.length || rules.some((r) => !have.has(r.id));
    this.removedAlerts = all.filter((r) => !ids.has(r.drawingId)).slice(-200);
    if (!changed) return;
    this.alerts.rules = rules;
    this.persistAlerts();
  }

  undo(): void {
    const r = this.history.undo();
    if (!r) return;
    this.objs = r.state.map(cloneObj);
    this.syncAlerts();
    if (this.selectedId && !this.objs.some((d) => d.id === this.selectedId)) this.selectedId = undefined;
    this.persist();
  }

  redo(): void {
    const r = this.history.redo();
    if (!r) return;
    this.objs = r.state.map(cloneObj);
    this.syncAlerts();
    if (this.selectedId && !this.objs.some((d) => d.id === this.selectedId)) this.selectedId = undefined;
    this.persist();
  }

  update(id: string, fn: (d: DObj) => DObj, label = 'Edit'): void {
    const next = this.objs.map((d) => (d.id === id ? fn(cloneObj(d)) : d));
    this.commit(label, next);
  }

  /** Deletes `id`, or every selected object (locked ones stay). */
  remove(id?: string): void {
    const ids = id ? new Set([id]) : this.selIds();
    const del = new Set(this.objs.filter((x) => ids.has(x.id) && !x.locked && !this.lockAll).map((x) => x.id));
    if (!del.size) return;
    this.commit(del.size > 1 ? `Delete ${del.size}` : 'Delete', this.objs.filter((x) => !del.has(x.id)));
    this.extraSel.clear();
  }

  duplicate(id: string | undefined = this.selectedId): void {
    const d = this.objs.find((x) => x.id === id);
    const t = this.t;
    if (!d || !t) return;
    const c = moveObj({ ...cloneObj(d), id: newId(), locked: false, name: d.name ? `${d.name} copy` : undefined }, 12 * t.msPerPx, -12 * t.pricePerPx);
    this.commit('Duplicate', [...this.objs, c]);
    this.selectedId = c.id;
  }

  copy(): void {
    const sel = this.selIds();
    const items = this.objs.filter((x) => sel.has(x.id));
    const d = items[items.length - 1];
    if (!d) return;
    try {
      store()?.setItem(CLIP_KEY, JSON.stringify(items));
      this.o.notify(items.length > 1 ? `Copied ${items.length} drawings` : `Copied ${displayName(d)}`);
    } catch {
      /* ignore */
    }
  }

  paste(): void {
    let arr: unknown;
    try {
      arr = JSON.parse(store()?.getItem(CLIP_KEY) ?? 'null');
    } catch {
      return;
    }
    if (!Array.isArray(arr)) return;
    const items = arr.map(validateObj).filter((d): d is DObj => !!d);
    if (!items.length) return;
    const t = this.t;
    const same = items.some((c) => this.objs.some((d) => d.id === c.id));
    const pasted = items.map((c) => {
      const n = { ...c, id: newId(), locked: false };
      return same && t ? moveObj(n, 12 * t.msPerPx, -12 * t.pricePerPx) : n;
    });
    this.commit('Paste', [...this.objs, ...pasted]);
    this.selectedId = pasted[pasted.length - 1].id;
    this.extraSel = new Set(pasted.slice(0, -1).map((p) => p.id));
  }

  reorder(id: string, where: 'front' | 'back' | 'up' | 'down'): void {
    const i = this.objs.findIndex((d) => d.id === id);
    if (i < 0) return;
    const next = [...this.objs];
    const [d] = next.splice(i, 1);
    const j = where === 'front' ? next.length : where === 'back' ? 0 : where === 'up' ? Math.min(next.length, i + 1) : Math.max(0, i - 1);
    next.splice(j, 0, d);
    this.commit('Reorder', next);
  }

  removeAll(): void {
    if (!this.objs.length) return;
    this.commit('Remove all', []);
  }

  // ── Tools ──────────────────────────────────────────────────────────────
  setTool(kind: ToolKind | undefined): void {
    if (kind) {
      // One tool family at a time: release an active Gann tool first.
      document.querySelector<HTMLButtonElement>('[data-gann].active')?.click();
      const g = TOOL_BY_KIND.get(kind)?.group;
      if (g) this.lastByGroup[g] = kind;
      this.savePrefs();
    }
    this.tool = kind;
    this.creating = undefined;
    if (kind) this.selectedId = undefined;
    this.o.chart.toolActive = !!kind || !!document.querySelector('[data-gann].active');
    this.canvas.style.cursor = kind ? 'crosshair' : '';
    this.renderToolbarState();
    this.dirty();
  }

  private snap(x: number, y: number, shiftAnchor?: TP, shift = false): TP {
    const t = this.t!;
    let q: TP = { t: t.xToTs(x), p: t.yToP(y) };
    if (shift && shiftAnchor) return constrainAngle(shiftAnchor, q, t.msPerPx, t.pricePerPx);
    if (this.magnet !== 'off') q = magnetSnap(q, this.app.fp?.bars ?? [], this.app.cfg.timeframeMs, t.pricePerPx, this.magnet, 14);
    return q;
  }

  private inPlot(x: number, y: number): boolean {
    const t = this.t;
    return !!t && x >= 0 && y >= 0 && x <= t.plotRight && y <= t.priceBottom;
  }

  private finishCreate(pts: TP[]): void {
    const kind = this.creating?.kind ?? this.tool;
    this.creating = undefined;
    if (!kind) return;
    const def = TOOL_BY_KIND.get(kind)!;
    if (def.n === 0 && pts.length < 2) return;
    if (def.n === -1 && pts.length < 2) return;
    const st = store();
    // Prop long / short are long / short positions sized by the Prop calc engine (pos.prop).
    const real = kind === 'proplong' ? 'long' : kind === 'propshort' ? 'short' : kind;
    const look = st ? getDefault(st, real) : undefined;
    let d = look ? applyTemplate(makeObj(real, pts), look) : makeObj(real, pts);
    if (real !== kind) d = { ...d, pos: { ...(d.pos ?? { account: 10_000, riskPct: 1 }), prop: true } };
    this.commit(`Create ${def.label}`, [...this.objs, d]);
    if (!this.keepDrawing) {
      this.setTool(undefined);
      this.select(d.id);
    }
    if (['text', 'note', 'flag', 'signpost', 'comment'].includes(kind) && !this.keepDrawing) this.openEditor(d.id, true);
    this.dirty();
  }

  // ── Mouse ──────────────────────────────────────────────────────────────
  private bindMouse(): void {
    const c = this.canvas;
    const pos = (e: MouseEvent) => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    // Capture phase on window: runs before the chart's own mousedown (drag-to-pan) listener.
    window.addEventListener(
      'mousedown',
      (e) => {
        if (e.target !== c || e.button !== 0) return;
        this.closePopups();
        const { x, y } = pos(e);
        if (!this.inPlot(x, y) || !this.t) return;
        if (this.tool) return this.downCreate(x, y, e.shiftKey);
        this.downSelect(x, y, e.ctrlKey || e.metaKey);
      },
      true,
    );
    window.addEventListener('mousemove', (e) => {
      const { x, y } = pos(e);
      if (!this.t) return;
      if (this.creating) return this.moveCreate(x, y, e.shiftKey, e.buttons);
      // A drag whose mouse-up never arrived (button released outside the window) ends here.
      if (this.drag && !(e.buttons & 1)) return this.upDrag();
      if (this.drag) return this.moveDrag(x, y, e.shiftKey);
      if (e.target === c && !this.tool) this.hover(x, y);
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      const { x, y } = pos(e);
      if (this.creating) this.upCreate(x, y);
      if (this.drag) this.upDrag();
      if (this.tempToolActive) {
        this.tempToolActive = false;
        if (!this.tool && !document.querySelector('[data-gann].active')) this.o.chart.toolActive = false;
      }
    });
    window.addEventListener(
      'dblclick',
      (e) => {
        if (e.target !== c) return;
        const { x, y } = pos(e);
        if (this.creating && TOOL_BY_KIND.get(this.creating.kind)?.n === 0) {
          e.stopImmediatePropagation();
          // The two clicks of the double-click each added a point: drop near-duplicates at the end.
          const pts = dedupeTail(this.creating.pts, this.t!);
          this.finishCreate(pts);
          return;
        }
        if (this.tool || !this.t || this.hideAll) return;
        const hit = hitTopmost(this.shown(), x, y, this.t, this.primCtx());
        if (hit) {
          e.stopImmediatePropagation();
          this.selectedId = hit.id;
          this.openEditor(hit.id);
        }
      },
      true,
    );
    c.addEventListener('contextmenu', (e) => {
      const { x, y } = pos(e);
      if (this.creating || this.tool) {
        e.preventDefault();
        if (this.creating) this.creating = undefined;
        else this.setTool(undefined);
        this.dirty();
        return;
      }
      if (!this.t || this.hideAll) return;
      const hit = hitTopmost(this.shown(), x, y, this.t, this.primCtx());
      if (!hit) return;
      e.preventDefault();
      this.selectedId = hit.id;
      this.dirty();
      this.openMenu(hit.id, e.clientX, e.clientY);
    });
  }

  private downCreate(x: number, y: number, shift: boolean): void {
    const kind = this.tool!;
    const def = TOOL_BY_KIND.get(kind)!;
    const t = this.t!;
    const prevPt = this.creating?.pts[this.creating.pts.length - 1];
    const q = this.snap(x, y, prevPt, shift);
    if (!this.creating) {
      if (def.n === 1) return this.finishCreate(expandSingleClick(kind, q, t));
      this.creating = { kind, pts: [q], cursor: q, downXY: { x, y } };
      this.dirty();
      return;
    }
    if (def.n === -1) return;
    this.creating.pts.push(q);
    this.creating.downXY = { x, y };
    if (def.n > 0 && this.creating.pts.length >= def.n) this.finishCreate(this.creating.pts);
    this.dirty();
  }

  private moveCreate(x: number, y: number, shift: boolean, buttons: number): void {
    const cr = this.creating!;
    const def = TOOL_BY_KIND.get(cr.kind)!;
    if (def.n === -1) {
      if (!(buttons & 1)) return;
      const t = this.t!;
      const last = cr.pts[cr.pts.length - 1];
      if (Math.hypot(t.tsToX(last.t) - x, t.pToY(last.p) - y) >= 2) cr.pts.push({ t: t.xToTs(x), p: t.yToP(y) });
    } else cr.cursor = this.snap(x, y, cr.pts[cr.pts.length - 1], shift);
    this.dirty();
  }

  private upCreate(x: number, y: number): void {
    const cr = this.creating!;
    const def = TOOL_BY_KIND.get(cr.kind)!;
    if (def.n === -1) return this.finishCreate(cr.pts);
    // Drag creation for two-point tools: press, drag, release.
    if (def.n === 2 && def.drag && cr.pts.length === 1 && cr.downXY && Math.hypot(x - cr.downXY.x, y - cr.downXY.y) > 6 && cr.cursor) this.finishCreate([cr.pts[0], cr.cursor]);
  }

  private downSelect(x: number, y: number, ctrl = false): void {
    const t = this.t!;
    if (this.hideAll) return;
    const ctx = this.primCtx();
    const sel = this.selected;
    const editable = (d: DObj) => !d.locked && !this.lockAll;
    if (!ctrl && sel && !sel.hidden && editable(sel) && visibleOnTf(sel, this.app.cfg.timeframeMs)) {
      const h = hitHandle(sel, x, y, t);
      if (h >= 0) return this.startDrag(sel, h, x, y);
    }
    const hit = hitTopmost(this.shown(), x, y, t, ctx);
    if (!hit) {
      if (!ctrl) this.select(undefined);
    } else if (!ctrl) {
      // A plain click on a member of a multi-selection keeps the group (to move it together).
      if (!this.selIds().has(hit.id)) this.select(hit.id);
      else if (this.selectedId !== hit.id) {
        if (this.selectedId) this.extraSel.add(this.selectedId);
        this.extraSel.delete(hit.id);
        this.selectedId = hit.id;
      }
    }
    this.renderTree();
    this.dirty();
    if (!hit) return;
    // Our object wins the click: drop a Gann selection made by the same click.
    setTimeout(() => {
      if (this.o.gann && this.o.gann.selected) {
        this.o.gann.selected = undefined;
        this.dirty();
      }
    }, 0);
    // Ctrl: release without moving toggles the selection; dragging drags copies.
    if (editable(hit) || ctrl) this.startDrag(hit, -1, x, y, ctrl);
  }

  private startDrag(d: DObj, handle: number, x: number, y: number, ctrl = false): void {
    const t = this.t!;
    const group = handle < 0 && this.selIds().has(d.id) ? this.selIds() : new Set([d.id]);
    const origs = this.objs.filter((o) => group.has(o.id) && (ctrl || (!o.locked && !this.lockAll))).map(cloneObj);
    this.drag = {
      id: d.id,
      handle,
      start: { t: t.xToTs(x), p: t.yToP(y) },
      orig: cloneObj(d),
      before: this.objs.map(cloneObj),
      moved: false,
      ids: origs.map((o) => o.id),
      origs,
      ctrl,
      cloned: false,
    };
    if (!this.o.chart.toolActive) {
      this.o.chart.toolActive = true;
      this.tempToolActive = true;
    }
  }

  private moveDrag(x: number, y: number, shift: boolean): void {
    const dr = this.drag!;
    const t = this.t!;
    let next: DObj;
    if (dr.handle < 0) {
      const q = { t: t.xToTs(x), p: t.yToP(y) };
      if (Math.abs(t.tsToX(q.t) - t.tsToX(dr.start.t)) < 3 && Math.abs(t.pToY(q.p) - t.pToY(dr.start.p)) < 3 && !dr.moved) return;
      if (dr.ctrl && !dr.cloned) {
        // Ctrl+drag: the copies move, the originals stay where they were.
        dr.cloned = true;
        const at = dr.origs.findIndex((o) => o.id === dr.id);
        dr.origs = dr.origs.map((o) => ({ ...cloneObj(o), id: newId(), locked: false, name: o.name ? `${o.name} copy` : undefined }));
        dr.ids = dr.origs.map((o) => o.id);
        this.objs = [...this.objs, ...dr.origs.map(cloneObj)];
        this.selectedId = dr.ids[Math.max(0, at)];
        this.extraSel = new Set(dr.ids.filter((id) => id !== this.selectedId));
      }
      const dt = q.t - dr.start.t, dp = q.p - dr.start.p;
      const moved = new Map(dr.origs.map((o) => [o.id, moveObj(o, dt, dp)] as const));
      dr.moved = true;
      this.objs = this.objs.map((d) => moved.get(d.id) ?? d);
      this.dirty();
      return;
    } else {
      const pts = dr.orig.pts;
      const anchor = pts.length > 1 ? pts[dr.handle === 0 ? 1 : dr.handle - 1] : undefined;
      // Long / short with the amount lock: the dragged line sets the size, the other line follows.
      next = this.lockPos(applyHandle(dr.orig, dr.handle, this.snap(x, y, anchor, shift)), dr.handle === 1 ? 'target' : 'stop');
    }
    dr.moved = true;
    this.objs = this.objs.map((d) => (d.id === dr.id ? next : d));
    this.dirty();
  }

  private upDrag(): void {
    const dr = this.drag!;
    this.drag = undefined;
    if (!dr.moved) {
      if (dr.ctrl) this.toggleSel(dr.id);
      return;
    }
    this.commit(dr.cloned ? 'Clone' : dr.handle < 0 ? (dr.ids.length > 1 ? `Move ${dr.ids.length}` : 'Move') : 'Edit point', this.objs, dr.before);
  }

  private hover(x: number, y: number): void {
    const t = this.t!;
    if (!this.inPlot(x, y) || this.hideAll) {
      // Keep the scales' own resize cursors (time scale ↔, pane dividers ↕); clear only ours.
      if (this.canvas.style.cursor && !this.canvas.style.cursor.endsWith('resize')) this.canvas.style.cursor = '';
      return;
    }
    const sel = this.selected;
    let cur = '';
    if (sel && !sel.locked && !this.lockAll && hitHandle(sel, x, y, t) >= 0) cur = 'grab';
    else {
      const h = hitTopmost(this.shown(), x, y, t, this.primCtx());
      if (h) cur = h.locked || this.lockAll ? 'pointer' : 'move';
    }
    if (this.canvas.style.cursor !== cur) this.canvas.style.cursor = cur;
  }

  // ── Keyboard ───────────────────────────────────────────────────────────
  private bindKeys(): void {
    window.addEventListener('keydown', (e) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el.isContentEditable);
      if (typing) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (e.key === 'Escape') {
        if (this.menuEl || this.popEl) return this.closePopups();
        if (this.creating) this.creating = undefined;
        else if (this.tool) this.setTool(undefined);
        else this.select(undefined);
        this.dirty();
      } else if (e.key === 'Enter' && this.creating && TOOL_BY_KIND.get(this.creating.kind)?.n === 0) {
        this.finishCreate(this.creating.pts);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedId) {
        this.remove();
      } else if (ctrl && k === 'z' && !e.shiftKey) {
        e.preventDefault();
        this.undo();
      } else if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) {
        e.preventDefault();
        this.redo();
      } else if (ctrl && k === 'd' && this.selectedId) {
        e.preventDefault();
        this.duplicate();
      } else if (ctrl && k === 'c' && this.selectedId && !window.getSelection()?.toString()) {
        this.copy();
      } else if (ctrl && k === 'v' && this.symbol) {
        this.paste();
      } else if (ctrl && k === 'a' && this.objs.length) {
        e.preventDefault();
        this.selectAll();
      }
    });
    window.addEventListener(
      'keydown',
      (e) => {
        const el = e.target as HTMLElement | null;
        if (!e.key.startsWith('Arrow') || !this.selectedId || !this.t) return;
        if (el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el.isContentEditable)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.nudge(e.key, e.shiftKey);
      },
      true,
    );
  }

  /** Arrow keys: ← → one bar (Shift: 10), ↑ ↓ one pixel of price (Shift: 10). */
  nudge(key: string, big: boolean): void {
    const t = this.t;
    if (!t) return;
    const n = big ? 10 : 1;
    const dt = key === 'ArrowLeft' ? -n * this.app.cfg.timeframeMs : key === 'ArrowRight' ? n * this.app.cfg.timeframeMs : 0;
    const dp = key === 'ArrowUp' ? n * t.pricePerPx : key === 'ArrowDown' ? -n * t.pricePerPx : 0;
    if (!dt && !dp) return;
    const ids = this.selIds();
    const next = this.objs.map((d) => (ids.has(d.id) && !d.locked && !this.lockAll ? moveObj(d, dt, dp) : d));
    if (next.some((d, i) => d !== this.objs[i])) this.commit('Nudge', next);
  }

  // ── Rendering ──────────────────────────────────────────────────────────
  private draw(g: CanvasRenderingContext2D, t: ChartTransform): void {
    g.save();
    g.beginPath();
    g.rect(0, 0, t.plotRight, t.priceBottom);
    g.clip();
    const ctx = this.primCtx();
    const alertIds = new Set(this.alerts.rules.filter((r) => r.enabled).map((r) => r.drawingId));
    const tf = this.app.cfg.timeframeMs;
    const ids = this.selIds();
    for (const id of this.extraSel) if (!this.objs.some((d) => d.id === id)) this.extraSel.delete(id);
    if (!this.hideAll)
      for (const d of this.objs) {
        if (d.hidden || !visibleOnTf(d, tf)) continue;
        const sel = ids.has(d.id);
        renderPrims(g, primitives(d, t, ctx), d, sel);
        if (alertIds.has(d.id)) {
          const h = handlePoints(d, t)[0] ?? { x: t.tsToX(d.pts[0].t), y: t.pToY(d.pts[0].p) };
          g.font = '11px system-ui, sans-serif';
          g.fillStyle = '#ffca28';
          g.textAlign = 'left';
          g.textBaseline = 'bottom';
          g.fillText('🔔', h.x + 6, h.y - 4);
        }
        if (sel) this.drawHandles(g, t, d);
      }
    const cr = this.creating;
    if (cr) {
      const pts = cr.cursor && TOOL_BY_KIND.get(cr.kind)!.n !== -1 ? [...cr.pts, cr.cursor] : cr.pts;
      const def = TOOL_BY_KIND.get(cr.kind)!;
      // Pad missing anchors with the cursor so multi-point tools preview sensibly.
      while (def.n > 0 && pts.length < def.n) pts.push(pts[pts.length - 1]);
      const preview = makeObj(cr.kind, pts);
      renderPrims(g, primitives(preview, t, ctx), preview, false);
      for (const q of cr.pts) handle(g, t.tsToX(q.t), t.pToY(q.p), preview.style.color);
    }
    g.restore();
    this.syncFbar(t);
  }

  private drawHandles(g: CanvasRenderingContext2D, t: ChartTransform, d: DObj): void {
    const pts = handlePoints(d, t);
    for (const p of pts) handle(g, p.x, p.y, d.locked || this.lockAll ? '#888' : d.style.color);
    if (d.kind === 'brush' || d.kind === 'highlighter') {
      // Bounding box instead of handles.
      const xs = d.pts.map((q) => t.tsToX(q.t)), ys = d.pts.map((q) => t.pToY(q.p));
      g.strokeStyle = '#ffffff';
      g.setLineDash([3, 3]);
      g.lineWidth = 1;
      g.strokeRect(Math.min(...xs) - 4, Math.min(...ys) - 4, Math.max(...xs) - Math.min(...xs) + 8, Math.max(...ys) - Math.min(...ys) + 8);
      g.setLineDash([]);
    }
  }

  // ── Alerts ─────────────────────────────────────────────────────────────
  /** Feed every trade of the main feed here (done automatically by mountDrawing). */
  onTrade(trade: { ts: number; price: number }): FiredDrawingAlert[] {
    if (!this.alerts.rules.length) return [];
    const fired = this.alerts.onTrade(trade, (id) => this.objs.find((d) => d.id === id), this.primCtx());
    if (fired.length) {
      for (const f of fired) {
        this.o.notify(`🔔 ${this.symbol}: ${f.text}`);
        // Telegram / WhatsApp: the alert, the chart image, and the box's plan when the alert is on a long / short box.
        const d = this.objs.find((x) => x.id === f.drawingId);
        notifyOut({ kind: 'drawing', source: 'Drawing alerts', title: d ? displayName(d) : 'Drawing alert', status: 'ALERT', body: `${f.text} @ ${f.price}`, symbol: this.app.feed?.symbol ?? this.symbol, ts: f.ts, entry: true, dedupeKey: `draw|${f.ruleId}|${f.ts}`, plan: d ? this.boxPlan(d) : undefined });
      }
      this.persistAlerts();
      this.renderTree();
      this.dirty();
    }
    return fired;
  }

  /** Trade plan of a long / short box (Prop boxes: the Prop size, $ risk / $ target and the stake & leverage). */
  boxPlan(d: DObj): TradePlan | undefined {
    if (!d.pos || (d.kind !== 'long' && d.kind !== 'short') || d.pts.length < 3) return undefined;
    const side = d.kind;
    const entry = d.pts[0].p, target = d.pts[1].p, stop = d.pts[2].p;
    const sym = this.app.feed?.symbol ?? this.symbol;
    if (d.pos.prop) {
      const acct = propAccountNow();
      const pp = propPosition(side, entry, stop, target, sym, acct, d.pos.spread ?? 0);
      const sk = propStake(d.pos, side, entry, stop, target, pp, acct, symbolLimits(sym, this.app.feed?.feedKind));
      const L = propPositionLines(pp, acct);
      return {
        side, entry, stop, target,
        rr: pp.valid ? pp.rr : undefined,
        rrNet: sk.valid ? sk.rr : undefined,
        riskUsd: sk.valid ? sk.risk : pp.risk,
        profitUsd: sk.valid ? sk.profit : pp.profit,
        stake: sk.valid ? { notional: sk.notional, stake: sk.stake, lev: sk.lev, qty: sk.qty, unitName: pp.spec.unitName, lots: pp.spec.lotted ? sk.lots : undefined, liq: sk.liq } : undefined,
        size: L.size,
        tick: this.app.grid?.rowSize,
        warnings: [...sk.warnings, ...pp.warnings].slice(0, 4),
      };
    }
    const st = positionStats(side, entry, stop, target, d.pos.account, d.pos.riskPct, d.pos.qty);
    return { side, entry, stop, target, rr: st.valid ? st.rr : undefined, riskUsd: st.valid ? Math.abs(st.riskAmount) : undefined, profitUsd: st.valid ? Math.abs(st.pnlTarget) : undefined, size: st.valid ? `qty ${fmtNum(st.qty)} (account ${fmtNum(d.pos.account)}, risk ${d.pos.riskPct}%)` : undefined, tick: this.app.grid?.rowSize };
  }

  /** Sends a long / short box (chart image + plan) to the connected Telegram / WhatsApp. Notification only. */
  async sendBox(id: string): Promise<void> {
    const d = this.objs.find((x) => x.id === id);
    const plan = d && this.boxPlan(d);
    if (!d || !plan) return;
    const ob = getOutbox();
    if (!ob.desktop) return this.o.notify('Telegram / WhatsApp / email sending works in the TradeMax desktop app.');
    await ob.refreshStatus();
    const ch = ob.activeChannels();
    if (!ch.length) return this.o.notify('Connect and switch on Telegram, WhatsApp or email first: Tools → Notifications.');
    // Selected boxes draw their handles: deselect for a clean image, then redraw before the snapshot.
    const sel = this.selectedId;
    this.selectedId = undefined;
    this.dirty();
    // Two frames for the redraw; a timer as well, since a hidden / minimised window runs no animation frames.
    await new Promise<void>((r) => {
      const t = setTimeout(r, 150);
      requestAnimationFrame(() => requestAnimationFrame(() => (clearTimeout(t), r())));
    });
    const res = await ob.sendNow({ kind: 'manual', source: d.pos?.prop ? 'Prop long / short' : 'Long / short box', title: displayName(d), status: 'TRADE PLAN', symbol: this.app.feed?.symbol ?? this.symbol, ts: Date.now(), entry: true, plan });
    this.selectedId = sel;
    this.dirty();
    const bad = res.filter((r) => r.status !== 'sent');
    this.o.notify(bad.length ? `Not sent: ${bad.map((r) => `${r.channel} — ${r.error ?? r.status}`).join(' · ')}` : `📨 Sent to ${res.map((r) => CHANNEL_NAME[r.channel]).join(' + ')}`);
  }

  createAlert(id: string, condition = defaultCondition(this.objs.find((d) => d.id === id)!)): DrawingAlertRule | undefined {
    const d = this.objs.find((x) => x.id === id);
    if (!d || !condition) return undefined;
    const rule: DrawingAlertRule = { id: newId(), drawingId: id, condition, enabled: true, cooldownMs: 30_000, label: displayName(d) };
    this.alerts.add(rule);
    this.persistAlerts();
    this.o.notify(`Alert created: ${displayName(d)} — ${condition.replace('-', ' / ')}`);
    this.renderTree();
    this.dirty();
    return rule;
  }

  removeAlerts(drawingId: string): void {
    this.alerts.removeForDrawing(drawingId);
    this.persistAlerts();
    this.renderTree();
    this.dirty();
  }

  // ── Context menu ───────────────────────────────────────────────────────
  private openMenu(id: string, cx: number, cy: number): void {
    this.closePopups();
    const d = this.objs.find((x) => x.id === id);
    if (!d) return;
    const def = TOOL_BY_KIND.get(d.kind)!;
    const hasAlert = this.alerts.rules.some((r) => r.drawingId === id);
    const items: Array<[string, string] | 'sep'> = [
      ['settings', '⚙ Settings…'],
      ['coords', '⌖ Coordinates…'],
      ['vis', '👁 Visibility on timeframes…'],
      ['tpl', '🎨 Template…'],
      'sep',
      ['dup', '⧉ Clone  (Ctrl+D · Ctrl+drag)'],
      ['copy', '⎘ Copy  (Ctrl+C)'],
      ['selall', '▣ Select all  (Ctrl+A)'],
      'sep',
      ['lock', d.locked ? '🔓 Unlock' : '🔒 Lock'],
      ['hide', '🙈 Hide'],
      ['front', '⤒ Bring to front'],
      ['back', '⤓ Send to back'],
      'sep',
    ];
    if (def.alert === 'line' || def.alert === 'both') items.push(['alert-cross', '🔔 Alert: price crosses'], ['alert-up', '🔔 Alert: crosses up'], ['alert-down', '🔔 Alert: crosses down']);
    if (def.alert === 'zone' || def.alert === 'both') items.push(['alert-zone', '🔔 Alert: enters / exits zone']);
    if (hasAlert) items.push(['alert-rm', '🔕 Remove alerts']);
    if ((d.kind === 'long' || d.kind === 'short') && d.pos) items.push('sep', ['send', '📨 Send to Telegram / WhatsApp / Email']);
    items.push('sep', ['del', '🗑 Delete  (Del)']);
    const m = document.createElement('div');
    m.className = 'dt-menu';
    m.innerHTML = items.map((it) => (it === 'sep' ? '<hr>' : `<button data-act="${it[0]}">${esc(it[1])}</button>`)).join('');
    document.body.appendChild(m);
    placeNear(m, cx, cy);
    m.addEventListener('mousedown', (e) => e.stopPropagation());
    m.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (!act) return;
      this.closePopups();
      switch (act) {
        case 'settings':
          return this.openEditor(id);
        case 'coords':
          return this.openEditor(id, false, 'coords');
        case 'vis':
          return this.openEditor(id, false, 'vis');
        case 'tpl':
          return this.templateMenu(id, this.fbarEl && this.fbarEl.style.display !== 'none' ? this.fbarEl : this.canvas);
        case 'selall':
          return this.selectAll();
        case 'dup':
          return this.duplicate(id);
        case 'copy':
          this.selectedId = id;
          return this.copy();
        case 'lock':
          return this.update(id, (x) => ({ ...x, locked: !x.locked }), 'Lock');
        case 'hide':
          return this.update(id, (x) => ({ ...x, hidden: true }), 'Hide');
        case 'front':
          return this.reorder(id, 'front');
        case 'back':
          return this.reorder(id, 'back');
        case 'alert-cross':
          return void this.createAlert(id, 'cross');
        case 'alert-up':
          return void this.createAlert(id, 'cross-up');
        case 'alert-down':
          return void this.createAlert(id, 'cross-down');
        case 'alert-zone':
          return void this.createAlert(id, 'enter-exit');
        case 'alert-rm':
          return this.removeAlerts(id);
        case 'send':
          return void this.sendBox(id);
        case 'del':
          if (d.locked) return this.o.notify('Drawing is locked — unlock it first.');
          return this.remove(id);
      }
    });
    this.menuEl = m;
  }

  closePopups(): void {
    this.menuEl?.remove();
    this.menuEl = undefined;
    if (this.popEl) {
      const close = (this.popEl as HTMLElement & { _close?: () => void })._close;
      this.popEl.remove();
      this.popEl = undefined;
      close?.();
    }
  }

  // ── Settings dialog (TradingView style: Style · Text · Coordinates · Visibility) ──────────────
  /**
   * Opens the settings of drawing `id`. Every change previews live on the chart; OK keeps them as ONE undo step,
   * Cancel (or Esc) puts the object back as it was. The Template ▾ menu saves / applies named looks and sets the
   * tool's default for new objects.
   */
  openEditor(id: string, focusText = false, tab: 'style' | 'text' | 'coords' | 'vis' = focusText ? 'text' : 'style'): void {
    this.closePopups();
    const d0 = this.objs.find((x) => x.id === id);
    if (!d0) return;
    const before = this.objs.map(cloneObj);
    const k = d0.kind;
    const label = TOOL_BY_KIND.get(k)!.label;
    const hasText = ['text', 'note', 'flag', 'signpost', 'comment', 'pricelabel', 'rect', 'arrowup', 'arrowdown', 'hline', 'trendline', 'ray', 'extended', 'hray', 'vline'].includes(k);
    const hasFill = d0.style.fill !== undefined || ['rect', 'rotrect', 'circle', 'ellipse', 'triangle', 'channel', 'flattop', 'disjoint', 'regression', 'xabcd', 'note', 'pricerange', 'daterange', 'dprange'].includes(k);
    const hasExt = ['trendline', 'ray', 'extended', 'channel', 'flattop', 'disjoint', 'regression', 'fib', 'offib', 'fibext', 'fibchannel', 'fibfan', 'rect', 'pitchfork', 'schiff', 'modschiff'].includes(k);
    const hasPrice = ['trendline', 'ray', 'extended', 'hline', 'hray', 'cross', 'fib', 'offib', 'fibext', 'rect'].includes(k);
    const freehand = k === 'brush' || k === 'highlighter';
    const p = document.createElement('div');
    p.className = 'dt-pop dt-dlg';
    const row = (lbl: string, html: string) => `<label class="dt-row"><span>${lbl}</span>${html}</label>`;
    const tabs: Array<[typeof tab, string, boolean]> = [
      ['style', 'Style', true],
      ['text', 'Text', hasText],
      ['coords', 'Coordinates', !freehand],
      ['vis', 'Visibility', true],
    ];
    const build = () => {
      const d = this.objs.find((x) => x.id === id) ?? d0;
      const s = d.style;
      const vis = d.vis ?? defaultVisibility();
      const dt = (ms: number) => {
        const z = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
        return z.toISOString().slice(0, 19);
      };
      const levels = d.levels
        ? `<div class="dt-sub">Levels</div><div class="dt-levels">${d.levels
            .map((v, i) => `<span class="dt-lv"><input data-lv="${i}" type="number" step="0.001" value="${v}"><button data-lvdel="${i}" title="Remove level">✕</button></span>`)
            .join('')}<button data-lvadd title="Add a level">＋ Level</button></div>`
        : '';
      // Prop long / short: only what it uses — the spread, the stake & leverage plan (with fee and maintenance margin)
      // and the opt-in order ticket; account / risk % / qty and the small-move calculator belong to the plain tools.
      const pos = d.pos
        ? (d.pos.prop
            ? row('Spread (price)', `<input data-f="spread" type="number" step="any" value="${d.pos.spread ?? 0}" title="Added to the stop distance and taken off the target for the PROP size and the stake">`)
            : row('Account', `<input data-f="account" type="number" value="${d.pos.account}">`) +
          row('Risk %', `<input data-f="riskPct" type="number" step="0.1" value="${d.pos.riskPct}">`) +
          row('Qty (0 = auto)', `<input data-f="qty" type="number" step="any" value="${d.pos.qty ?? 0}">`) +
          '<div class="dt-sub">🧮 Small-move size calculator (risk and goal side by side, on the chart)</div>' +
          row('Show on chart', `<label class="dt-inl"><input data-f="calc" type="checkbox"${d.pos.calc !== false ? ' checked' : ''}></label>`) +
          row('Stop loss $ (→ lot size)', `<input data-f="slAmt" type="number" step="any" min="0" value="${d.pos.slAmt ?? 0}" title="The $ you lose at the stop: the lot size comes from this, not the account balance. With a take-profit $ too, the stop / target lines lock to the amounts (0 = account × risk %)">`) +
          row('Take profit $', `<input data-f="tpAmt" type="number" step="any" min="0" value="${d.pos.tpAmt ?? 0}" title="With a stop loss $: drag the stop and the target follows; drag the target and the stop follows (0 = off)">`) +
          row('Market', `<select data-f="market">${([['auto', 'Auto (forex → lots, synthetics → Deriv MT5 lots)'], ['fx', 'Forex — MT5 lots'], ['mt5', 'Synthetic indices — Deriv MT5 lots'], ['mult', 'Deriv Multipliers (stake × multiplier)'], ['fut', 'Futures — whole contracts (ES, NQ, MES, CL, GC …)']] as const).map(([v, l]) => `<option value="${v}"${(d.pos!.market ?? 'auto') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`) +
          row('Profit goal $', `<input data-f="goal" type="number" step="any" value="${d.pos.goal ?? 0}" title="0 = 5 × your risk">`) +
          row('Spread (price)', `<input data-f="spread" type="number" step="any" value="${d.pos.spread ?? 0}">`) +
          row('Multiplier ×', `<input data-f="multiplier" type="number" step="1" value="${d.pos.multiplier ?? 100}" title="Deriv Multipliers only">`) +
          row('Leverage 1:', `<input data-f="leverage" type="number" step="1" value="${d.pos.leverage ?? 0}" title="Margin leverage: MT5 1:500 etc. (0 = 500 forex / 1000 synthetics); futures: the × chips below (0 = margin $/contract)">`) +
          row('Units per lot', `<input data-f="contract" type="number" step="any" value="${d.pos.contract ?? 0}" title="0 = automatic: 100 000 forex pairs, 100 gold (XAU), 5 000 silver, 1 synthetics / index / crypto">`) +
          row('Futures $/point', `<input data-f="pointValue" type="number" step="any" value="${d.pos.pointValue ?? 0}" title="0 = from the contract (ES 50, MES 5, NQ 20, MNQ 2, CL 1000, GC 100, MGC 10 …)">`) +
          row('Commission $/contract', `<input data-f="commission" type="number" step="any" value="${d.pos.commission ?? 0}" title="Round trip, per contract">`) +
          row('Margin $/contract', `<input data-f="contractMargin" type="number" step="any" value="${d.pos.contractMargin ?? 0}" title="Your broker's day-trade margin per contract">`) +
          row('Futures leverage ×', '<span style="display:flex;flex-wrap:wrap;gap:3px">' + [1, 5, 10, 25, 50, 100].map((v) => `<button type="button" data-levx="${v}" class="dt-tog${(d.pos!.leverage ?? 0) === v ? ' on' : ''}">${v}×</button>`).join('') + `<button type="button" data-levx="0" class="dt-tog${!(d.pos!.leverage && d.pos!.leverage > 0) ? ' on' : ''}" title="Default: the margin $ per contract">default</button></span>`) +
          row('Quote → USD',`<input data-f="quoteRate" type="number" step="any" value="${d.pos.quoteRate ?? 0}" title="0 = automatic (XXX/USD = 1, USD/XXX = 1 ÷ price); set it for crosses like EUR/GBP">`)) +
          (d.pos.prop
            ? '<div class="dt-sub">💵 Stake &amp; leverage — what to type on the exchange for your $ risk / $ target in this box (with the spread above)</div>' +
              row('Show on chart', `<label class="dt-inl"><input data-f="stake" type="checkbox"${d.pos.stake !== false ? ' checked' : ''}></label>`) +
              row('Risk $ at the stop', `<input data-f="sRisk" type="number" step="any" min="0" value="${d.pos.sRisk ?? 0}" title="The $ you lose if the stop is hit, spread and fees included (0 = the Prop calc's ÷N budget)">`) +
              row('Target profit $', `<input data-f="sProfit" type="number" step="any" min="0" value="${d.pos.sProfit ?? 0}" title="The $ you want at the target (0 = whatever the drawn target pays at that risk). If the box's R:R cannot pay it at that risk, the target / stop that would is shown.">`) +
              row('Exchange max leverage ×', `<input data-f="sMaxLev" type="number" step="1" min="0" value="${d.pos.sMaxLev ?? 0}" style="width:64px" title="The highest leverage the exchange allows for this asset (0 = the feed's own limit when it lists one — Vest GC 25×, stocks 5× — else 50×)"><span class="dt-hint">${(() => { const l = symbolLimits(this.app.feed?.symbol ?? this.symbol, this.app.feed?.feedKind); return l.maxLeverage ? `0 = ${l.maxLeverage}× from the feed` : '0 = 50×'; })()}</span>`) +
              row('Fee % per side', `<input data-f="tFee" type="number" step="0.005" min="0" value="${d.pos.tFee ?? 0.035}" title="Exchange taker fee, % of the order value (e.g. 0.035 taker, 0.01 maker)">`) +
              row('Maint. margin %', `<input data-f="tMm" type="number" step="0.1" min="0" value="${d.pos.tMm ?? ''}" placeholder="${symbolLimits(this.app.feed?.symbol ?? this.symbol, this.app.feed?.feedKind).mmPct ?? 0.5}" title="Maintenance margin, % of the order value: sets the liquidation price (empty = the feed's own, else 0.5)">`) +
              '<div class="dt-sub">🎟 Order ticket (exchange view, under the box): leverage, order value, margin, fee, liquidation price, account health</div>' +
              row('Show on chart', `<label class="dt-inl"><input data-f="ticket" type="checkbox"${d.pos.ticket === true ? ' checked' : ''}></label>`) +
              row('Leverage ×', `<input data-f="tLev" type="number" step="1" min="1" value="${d.pos.tLev ?? 10}" style="width:64px"><span style="display:flex;flex-wrap:wrap;gap:3px">${[1, 3, 5, 10, 20, 25, 50, 100].map((v) => `<button type="button" data-tlev="${v}" class="dt-tog${(d.pos!.tLev ?? 10) === v ? ' on' : ''}">${v}×</button>`).join('')}</span>`) +
              row('Size', `<select data-f="tMode">${([['auto', 'Auto: the stake & leverage plan above'], ['risk', 'Prop risk size (the ÷N budget)'], ['usd', 'Amount: USD order value'], ['pct', '% of trading power (account × leverage)']] as const).map(([v, l]) => `<option value="${v}"${(d.pos!.tMode ?? 'auto') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`) +
              row('Amount USD', `<input data-f="tUsd" type="number" step="any" min="0" value="${d.pos.tUsd ?? 1000}" title="Order value in USD (Size: Amount)">`) +
              row('% of trading power', `<input data-f="tPct" type="number" step="1" min="0" max="100" value="${d.pos.tPct ?? 25}" style="width:64px"><span style="display:flex;gap:3px">${[25, 50, 75, 100].map((v) => `<button type="button" data-tpct="${v}" class="dt-tog${(d.pos!.tPct ?? 25) === v ? ' on' : ''}">${v}%</button>`).join('')}</span>`)
            : '') +
          '<div class="dt-stats" data-stats></div>'
        : '';
      const panes: Record<typeof tab, string> = {
        style:
          row('Name', `<input data-f="name" type="text" value="${esc(d.name ?? '')}" placeholder="${esc(label)}">`) +
          row('Line', `<input data-f="color" type="color" value="${toHex(s.color)}"><select data-f="width">${[1, 2, 3, 4, 6, 8, ...(k === 'highlighter' ? [14, 20, 30, 40] : [])].map((w) => `<option value="${w}"${w === s.width ? ' selected' : ''}>${w}px</option>`).join('')}</select><select data-f="dash"><option value="solid">━ Solid</option><option value="dash">╍ Dashed</option><option value="dot">┅ Dotted</option></select>`) +
          (hasFill ? row('Background', `<label class="dt-inl"><input data-f="fillOn" type="checkbox"${s.fill !== undefined ? ' checked' : ''}></label><input data-f="fill" type="color" value="${toHex(s.fill ?? s.color)}"><input data-f="fillAlpha" type="range" min="0" max="100" value="${Math.round((s.fillAlpha ?? 0.1) * 100)}" title="Opacity">`) : '') +
          (hasExt ? row('Extend', `<label class="dt-inl"><input data-f="extendLeft" type="checkbox"${s.extendLeft ? ' checked' : ''}> left</label><label class="dt-inl"><input data-f="extendRight" type="checkbox"${s.extendRight ? ' checked' : ''}> right</label>`) : '') +
          (hasPrice ? row('Price labels', `<input data-f="showPrice" type="checkbox"${s.showPrice ? ' checked' : ''}>`) : '') +
          (k === 'drtfib'
            ? row('DRT model', `<select data-f="drtModel"><option value="continuation"${(s.drtModel ?? 'continuation') === 'continuation' ? ' selected' : ''}>Continuation — with the leg (tested best, 4h)</option><option value="reversal"${s.drtModel === 'reversal' ? ' selected' : ''}>Reversal — against the leg</option></select>`) +
              '<div class="dt-hint">Direction = how you drew it: first click where the leg started, second where it ended. The entry zone fades when the 4h or 1D structure points the other way.</div>'
            : '') +
          (k === 'drtpredfib'
            ? row('Program target', `<select data-f="drtTarget"><option value="50"${(s.drtTarget ?? '50') === '50' ? ' selected' : ''}>50 DRT (Predictor default)</option><option value="25"${s.drtTarget === '25' ? ' selected' : ''}>25 DRT (sell) / 75 DRT (buy)</option><option value="range"${s.drtTarget === 'range' ? ' selected' : ''}>The range's other end</option></select>`) +
              '<div class="dt-hint">First click where the leg started, second where it ended: a drop gives the SELL program (extreme premium), a rally the BUY program (extreme discount). The consolidation and its deviations are found from the chart bars at the leg\'s origin. Backtest: the programs are about breakeven on 4h and lose on lower timeframes — use it as a map, not a signal.</div>'
            : '') +
          levels +
          pos,
        text:
          `<textarea data-f="text" rows="4" class="dt-text" placeholder="Text">${esc(d.text ?? '')}</textarea>` +
          row('Font', `<input data-f="textColor" type="color" value="${toHex(s.textColor ?? s.color)}"><select data-f="fontSize">${[10, 11, 12, 13, 14, 16, 20, 24, 28, 32, 40].map((z) => `<option value="${z}"${z === (s.fontSize ?? 13) ? ' selected' : ''}>${z}</option>`).join('')}</select><button type="button" data-tog="bold" class="dt-tog${s.bold ? ' on' : ''}" title="Bold"><b>B</b></button><button type="button" data-tog="italic" class="dt-tog${s.italic ? ' on' : ''}" title="Italic"><i>I</i></button>`),
        coords: d.pts
          .map(
            (q, i) =>
              `<div class="dt-sub">Point ${i + 1}</div>` +
              row('Price', `<input data-pt="${i}" data-c="p" type="number" step="any" value="${+q.p.toPrecision(10)}">`) +
              (q.t > 0 ? row('Date / time', `<input data-pt="${i}" data-c="t" type="datetime-local" step="1" value="${dt(q.t)}">`) : ''),
          )
          .join(''),
        vis:
          '<div class="dt-sub">Show on timeframes</div>' +
          TF_UNITS.map(
            ({ unit, label: ul, max }) =>
              `<div class="dt-vis"><label class="dt-inl"><input data-vis="${unit}" data-v="on" type="checkbox"${vis[unit].on ? ' checked' : ''}> ${ul}</label><input data-vis="${unit}" data-v="from" type="number" min="1" max="${max}" value="${vis[unit].from}"><span>–</span><input data-vis="${unit}" data-v="to" type="number" min="1" max="${max}" value="${vis[unit].to}"></div>`,
          ).join('') +
          '<div class="dt-hint">Example: Minutes 1–15 shows it on 1m … 15m charts only.</div>',
      };
      p.innerHTML = `<div class="dt-head dt-drag"><b>${esc(label)}</b><button data-x="cancel" title="Close (Cancel)">✕</button></div>
        <div class="dt-tabs">${tabs.filter((x) => x[2]).map(([key, nm]) => `<button data-tab="${key}" class="${key === tab ? 'on' : ''}">${nm}</button>`).join('')}</div>
        <div class="dt-body">${panes[tab]}</div>
        <div class="dt-foot"><button data-tpl title="Templates and default look">Template ▾</button><label class="dt-inl"><input data-f="locked" type="checkbox"${d.locked ? ' checked' : ''}> Locked</label><span style="flex:1"></span><button data-x="cancel">Cancel</button><button data-x="ok" class="primary">OK</button></div>`;
      const dash = p.querySelector<HTMLSelectElement>('[data-f="dash"]');
      if (dash) dash.value = s.dash;
      stats();
    };
    const mutate = (fn: (d: DObj) => void) => {
      this.objs = this.objs.map((x) => {
        if (x.id !== id) return x;
        const d = cloneObj(x);
        fn(d);
        return d;
      });
      stats();
      this.dirty();
    };
    const stats = () => {
      const el = p.querySelector('[data-stats]');
      const d = this.objs.find((x) => x.id === id);
      if (!el || !d?.pos || (d.kind !== 'long' && d.kind !== 'short')) return;
      if (d.pos.prop) {
        // Prop position: the Prop calc engine on the Prop calc account (rules / divisor / trade log live there).
        const acct = propAccountNow();
        const pp = propPosition(d.kind, d.pts[0].p, d.pts[2].p, d.pts[1].p, this.app.feed?.symbol ?? this.symbol, acct, d.pos.spread ?? 0);
        const PL = propPositionLines(pp, acct);
        const symNow = this.app.feed?.symbol ?? this.symbol;
        const lim = symbolLimits(symNow, this.app.feed?.feedKind);
        const sk = propStake(d.pos, d.kind, d.pts[0].p, d.pts[2].p, d.pts[1].p, pp, acct, lim);
        const SL = stakeLines(sk, d.kind, (x) => String(Number(x.toPrecision(8))), pp.spec.unitName, pp.spec.lotted);
        el.innerHTML = `<div style="color:#4dd0b5"><b>${esc(SL[0])}</b>${SL[1] ? `<br>${esc(SL[1])}` : ''}</div>${sk.warnings.map((w) => `<div style="color:#f2b705">⚠ ${esc(w)}</div>`).join('')}<hr style="border:0;border-top:1px solid #444;margin:4px 0"><b>${esc(PL.size)}</b><br>${esc(PL.account)}<br><b>${esc(PL.plan)}</b>${PL.branches.map((b) => `<div${b.startsWith('⚠') ? ' style="color:#f2b705"' : ''}>${esc(b)}</div>`).join('')}<div class="dt-hint">The account, the max loss / daily limit / target, the divisor and the trade log are the Prop calc's (Trade → Trade manager → Prop calc) — change them there; this box follows.</div>`;
        return;
      }
      const st = positionStats(d.kind, d.pts[0].p, d.pts[2].p, d.pts[1].p, d.pos.account, d.pos.riskPct, d.pos.qty);
      el.innerHTML = `Qty <b>${fmtNum(st.qty)}</b> · R:R <b>${st.valid ? st.rr.toFixed(2) : 'invalid'}</b><br>Target ${fmtNum(st.pnlTarget)} · Stop ${fmtNum(st.pnlStop)} · Risk ${fmtNum(st.riskAmount)}`;
      if (st.valid) {
        const cfg = calcCfgOf(d.pos, this.app.feed?.symbol ?? this.symbol, d.pts[0].p);
        const { riskAmt, goal } = calcAmounts(d.pos);
        const r = sizeCalc(d.kind, d.pts[0].p, d.pts[2].p, d.pts[1].p, d.pos.account, riskAmt, goal, cfg);
        const L = calcLines(r, cfg, riskAmt, goal);
        const warn = (w: string[]) => (w.length ? `<div style="color:#f2b705">⚠ ${w.map((x) => esc(x)).join(' · ')}</div>` : '<br>');
        const lk = d.pos.slAmt && d.pos.slAmt > 0 && d.pos.tpAmt && d.pos.tpAmt > 0 ? calcLock(d.kind, d.pts[0].p, d.pts[2].p, d.pts[1].p, 'stop', d.pos.slAmt, d.pos.tpAmt, d.pos.account, cfg) : undefined;
        el.innerHTML +=
          `<hr style="border:0;border-top:1px solid #444;margin:4px 0">${esc(L.head)}<br>` +
          (lk ? `<b>${esc(calcLockLine(lk, cfg, d.pos.slAmt!, d.pos.tpAmt!).split(' ⚠')[0])}</b>${warn(lk.warn)}` : `<b>${esc(L.risk.split(' ⚠')[0])}</b>${warn(r.risk.warn)}<b>${esc(L.goal.split(' ⚠')[0])}</b>${warn(r.goal.warn)}`);
      }
    };
    const apply = (f: string, el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) => {
      const v = el.value;
      const chk = (el as HTMLInputElement).checked;
      mutate((d) => {
        switch (f) {
          case 'name':
            d.name = v || undefined;
            break;
          case 'color':
            d.style.color = v;
            break;
          case 'width':
            d.style.width = Number(v) || 1;
            break;
          case 'dash':
            d.style.dash = v as DObj['style']['dash'];
            break;
          case 'fillOn':
            d.style.fill = chk ? (d.style.fill ?? d.style.color) : undefined;
            break;
          case 'fill':
            d.style.fill = v;
            break;
          case 'fillAlpha':
            d.style.fillAlpha = Number(v) / 100;
            if (d.style.fill === undefined) d.style.fill = d.style.color;
            break;
          case 'text':
            d.text = v;
            break;
          case 'textColor':
            d.style.textColor = v;
            break;
          case 'fontSize':
            d.style.fontSize = Math.max(8, Math.min(40, Number(v) || 13));
            break;
          case 'extendLeft':
            d.style.extendLeft = chk;
            break;
          case 'extendRight':
            d.style.extendRight = chk;
            break;
          case 'showPrice':
            d.style.showPrice = chk;
            break;
          case 'drtModel':
            d.style.drtModel = v === 'reversal' ? 'reversal' : 'continuation';
            break;
          case 'drtTarget':
            d.style.drtTarget = v === '25' || v === 'range' ? v : '50';
            break;
          case 'account':
          case 'riskPct':
          case 'qty':
          case 'goal':
          case 'spread':
          case 'multiplier':
          case 'leverage':
          case 'contract':
          case 'quoteRate':
          case 'pointValue':
          case 'commission':
          case 'contractMargin':
          case 'slAmt':
          case 'tpAmt':
          case 'tUsd':
          case 'tPct':
          case 'tFee':
          case 'sRisk':
          case 'sProfit':
            if (d.pos) d.pos = { ...d.pos, [f]: Math.max(0, Number(v) || 0) };
            break;
          case 'tMm':
            // Empty = back to the feed's own maintenance margin.
            if (d.pos) {
              const { tMm: _drop, ...rest } = d.pos;
              d.pos = v.trim() === '' ? rest : { ...d.pos, tMm: Math.max(0, Number(v) || 0) };
            }
            break;
          case 'sMaxLev':
            if (d.pos) d.pos = { ...d.pos, sMaxLev: Math.max(0, Math.round(Number(v) || 0)) };
            break;
          case 'stake':
            if (d.pos) d.pos = { ...d.pos, stake: chk };
            break;
          case 'tLev':
            if (d.pos) d.pos = { ...d.pos, tLev: Math.max(1, Number(v) || 1) };
            break;
          case 'ticket':
            if (d.pos) d.pos = { ...d.pos, ticket: chk };
            break;
          case 'tMode':
            if (d.pos && (v === 'auto' || v === 'risk' || v === 'usd' || v === 'pct')) d.pos = { ...d.pos, tMode: v };
            break;
          case 'calc':
            if (d.pos) d.pos = { ...d.pos, calc: chk };
            break;
          case 'market':
            if (d.pos && (v === 'auto' || v === 'fx' || v === 'mt5' || v === 'mult' || v === 'fut')) d.pos = { ...d.pos, market: v };
            break;
          case 'locked':
            d.locked = chk;
            break;
        }
        // New amounts / market settings: re-lock the lines (the stop sets the size, the target follows).
        if (['slAmt', 'tpAmt', 'account', 'market', 'spread', 'multiplier', 'leverage', 'contract', 'quoteRate', 'pointValue', 'commission'].includes(f)) d.pts = this.lockPos(d, 'stop').pts;
      });
    };
    p.addEventListener('mousedown', (e) => e.stopPropagation());
    p.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) ok();
    });
    const onEdit = (e: Event) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.f) return apply(el.dataset.f, el);
      if (el.dataset.lv !== undefined) {
        const i = Number(el.dataset.lv), v = Number(el.value);
        if (Number.isFinite(v)) mutate((d) => d.levels && (d.levels[i] = v));
        return;
      }
      if (el.dataset.pt !== undefined) {
        const i = Number(el.dataset.pt);
        if (el.dataset.c === 'p' && Number.isFinite(Number(el.value)) && el.value !== '') mutate((d) => Object.assign(d, setPoint(d, i, { p: Number(el.value) })));
        if (el.dataset.c === 't' && el.value) {
          const ms = new Date(el.value).getTime();
          if (Number.isFinite(ms)) mutate((d) => Object.assign(d, setPoint(d, i, { t: ms })));
        }
        return;
      }
      if (el.dataset.vis) {
        const unit = el.dataset.vis as keyof ReturnType<typeof defaultVisibility>;
        mutate((d) => {
          const v = d.vis ?? defaultVisibility();
          const r = { ...v[unit] };
          if (el.dataset.v === 'on') r.on = el.checked;
          else if (Number.isFinite(Number(el.value))) r[el.dataset.v as 'from' | 'to'] = Math.round(Number(el.value));
          const next = { ...v, [unit]: r };
          d.vis = isDefaultVisibility(next) ? undefined : next;
        });
      }
    };
    p.addEventListener('input', onEdit);
    p.addEventListener('change', onEdit);
    p.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const tb = t.closest<HTMLElement>('[data-tab]');
      if (tb) {
        tab = tb.dataset.tab as typeof tab;
        return build();
      }
      const tog = t.closest<HTMLElement>('[data-tog]')?.dataset.tog as 'bold' | 'italic' | undefined;
      if (tog) {
        mutate((d) => (d.style[tog] = !d.style[tog] || undefined));
        return build();
      }
      const tlev = t.closest<HTMLElement>('[data-tlev]')?.dataset.tlev;
      if (tlev !== undefined) {
        mutate((d) => d.pos && (d.pos = { ...d.pos, tLev: Number(tlev) || 1 }));
        return build();
      }
      const tpct = t.closest<HTMLElement>('[data-tpct]')?.dataset.tpct;
      if (tpct !== undefined) {
        mutate((d) => d.pos && (d.pos = { ...d.pos, tPct: Number(tpct) || 0, tMode: 'pct' }));
        return build();
      }
      const levx = t.closest<HTMLElement>('[data-levx]')?.dataset.levx;
      if (levx !== undefined) {
        // Futures leverage chip: margin = contract value ÷ leverage (0 = default, the margin $ per contract).
        mutate((d) => {
          if (!d.pos) return;
          d.pos = { ...d.pos, leverage: Number(levx) || 0 };
          d.pts = this.lockPos(d, 'stop').pts;
        });
        return build();
      }
      if (t.closest('[data-lvadd]')) {
        mutate((d) => d.levels && d.levels.push(d.levels.length ? +(d.levels[d.levels.length - 1] + 0.5).toFixed(3) : 0));
        return build();
      }
      const del = t.closest<HTMLElement>('[data-lvdel]');
      if (del) {
        mutate((d) => d.levels && d.levels.length > 1 && d.levels.splice(Number(del.dataset.lvdel), 1));
        return build();
      }
      if (t.closest('[data-tpl]')) return this.templateMenu(id, t.closest<HTMLElement>('[data-tpl]')!, build);
      const x = t.closest<HTMLElement>('[data-x]')?.dataset.x;
      if (x === 'ok') ok();
      else if (x === 'cancel') cancel();
    });
    // Drag the dialog by its title.
    p.addEventListener('pointerdown', (e) => {
      if (!(e.target as HTMLElement).closest('.dt-drag') || (e.target as HTMLElement).closest('button')) return;
      const r = p.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      const mv = (ev: PointerEvent) => {
        p.style.left = `${Math.max(0, Math.min(innerWidth - 60, ev.clientX - ox))}px`;
        p.style.top = `${Math.max(0, Math.min(innerHeight - 30, ev.clientY - oy))}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', mv);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
    });
    let cancelled = false;
    const ok = () => this.closePopups();
    const cancel = () => {
      cancelled = true;
      this.objs = before.map(cloneObj);
      this.closePopups();
      this.dirty();
    };
    // Closing (OK, click elsewhere) commits all edits as ONE undo step; Cancel restored them above.
    (p as HTMLElement & { _close?: () => void })._close = () => {
      if (!cancelled && JSON.stringify(before) !== JSON.stringify(this.objs)) this.commit('Settings', this.objs, before);
    };
    build();
    document.body.appendChild(p);
    const t = this.t;
    const anchor = t ? handlePoints(d0, t)[0] : undefined;
    const r = this.canvas.getBoundingClientRect();
    placeNear(p, r.left + (anchor ? Math.min(anchor.x + 20, r.width - 340) : 80), r.top + (anchor ? Math.max(10, Math.min(anchor.y - 40, r.height - 420)) : 60));
    this.popEl = p;
    if (focusText) (p.querySelector('[data-f="text"]') as HTMLTextAreaElement | null)?.select();
  }

  /** Template ▾: apply a saved look, save the current one, make it the default for new objects, reset. */
  private templateMenu(id: string, anchor: HTMLElement, after?: () => void): void {
    const st = store();
    const d = this.objs.find((x) => x.id === id);
    if (!st || !d) return;
    this.menuEl?.remove();
    const names = listTemplates(st, d.kind);
    const hasDef = !!getDefault(st, d.kind);
    const m = document.createElement('div');
    m.className = 'dt-menu';
    m.innerHTML =
      (names.length ? names.map((n) => `<div class="dt-mrow"><button data-apply="${esc(n)}">${esc(n)}</button><button data-tdel="${esc(n)}" title="Delete template">✕</button></div>`).join('') + '<hr>' : '') +
      `<button data-act="save">💾 Save as…</button><button data-act="default">★ Save as default</button>${hasDef ? '<button data-act="apply-default">↺ Apply default</button><button data-act="reset">⟲ Reset default (factory look)</button>' : ''}`;
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    placeNear(m, r.left, r.bottom + 2);
    m.addEventListener('mousedown', (e) => e.stopPropagation());
    m.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('button');
      if (!b) return;
      const cur = this.objs.find((x) => x.id === id);
      if (!cur) return;
      const ids = this.selIds().has(id) ? this.selIds() : new Set([id]);
      const same = (x: DObj) => ids.has(x.id) && x.kind === cur.kind && !x.locked;
      if (b.dataset.apply) {
        const tpl = getTemplate(st, cur.kind, b.dataset.apply);
        if (tpl) this.objs = this.objs.map((x) => (same(x) ? applyTemplate(x, tpl) : x));
      } else if (b.dataset.tdel) {
        deleteTemplate(st, cur.kind, b.dataset.tdel);
        this.o.notify(`Template "${b.dataset.tdel}" deleted`);
      } else if (b.dataset.act === 'save') {
        const look = templateOf(cur);
        const kind = cur.kind;
        void askText(`Template name for ${TOOL_BY_KIND.get(kind)!.label}`, '', { okLabel: 'Save' }).then((name) => {
          if (!name?.trim()) return;
          saveTemplate(st, kind, name.trim(), look);
          this.o.notify(`Template "${name.trim()}" saved`);
        });
      } else if (b.dataset.act === 'default') {
        setDefault(st, cur.kind, templateOf(cur));
        this.o.notify(`New ${TOOL_BY_KIND.get(cur.kind)!.label} drawings will use this look`);
      } else if (b.dataset.act === 'apply-default') {
        const tpl = getDefault(st, cur.kind);
        if (tpl) this.objs = this.objs.map((x) => (same(x) ? applyTemplate(x, tpl) : x));
      } else if (b.dataset.act === 'reset') {
        setDefault(st, cur.kind, undefined);
        const fresh = makeObj(cur.kind, cur.pts);
        this.objs = this.objs.map((x) => (same(x) ? applyTemplate(x, templateOf(fresh)) : x));
      }
      m.remove();
      if (this.menuEl === m) this.menuEl = undefined;
      this.dirty();
      after?.();
    });
    this.menuEl = m;
  }

  // ── Floating object toolbar ────────────────────────────────────────────
  /** Shows / moves the toolbar over the selection (called after every chart redraw). */
  private syncFbar(t: ChartTransform): void {
    const ids = this.selIds();
    const sel = this.objs.filter((d) => ids.has(d.id) && !d.hidden && visibleOnTf(d, this.app.cfg.timeframeMs));
    if (!sel.length || this.hideAll || this.creating || this.drag?.moved) {
      if (this.fbarEl) this.fbarEl.style.display = 'none';
      if (!sel.length) this.fbarSig = '';
      return;
    }
    const prim = sel.find((d) => d.id === this.selectedId) ?? sel[0];
    const sig = sel.map((d) => `${d.id}:${d.style.color}:${d.style.width}:${d.style.dash}:${d.style.fill}:${d.style.textColor}:${d.locked}`).join('|') + `|${this.alerts.rules.length}`;
    if (!this.fbarEl) this.mountFbar();
    const el = this.fbarEl!;
    if (sig !== this.fbarSig) {
      this.fbarSig = sig;
      this.renderFbar(sel, prim);
    }
    el.style.display = '';
    const r = this.canvas.getBoundingClientRect();
    if (this.fbarPos) {
      el.style.left = `${Math.max(0, Math.min(innerWidth - el.offsetWidth, this.fbarPos.x))}px`;
      el.style.top = `${Math.max(0, Math.min(innerHeight - el.offsetHeight, this.fbarPos.y))}px`;
      return;
    }
    const hp = handlePoints(prim, t);
    const xs = hp.length ? hp.map((q) => q.x) : [t.tsToX(prim.pts[0].t)];
    const ys = hp.length ? hp.map((q) => q.y) : [t.pToY(prim.pts[0].p)];
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    let y = Math.min(...ys) - el.offsetHeight - 14;
    if (y < 4) y = Math.max(...ys) + 14;
    el.style.left = `${Math.round(Math.max(r.left + 4, Math.min(r.right - el.offsetWidth - 4, r.left + cx - el.offsetWidth / 2)))}px`;
    el.style.top = `${Math.round(Math.max(r.top + 4, Math.min(r.bottom - el.offsetHeight - 4, r.top + y)))}px`;
  }

  private mountFbar(): void {
    const el = document.createElement('div');
    el.className = 'dt-fbar';
    document.body.appendChild(el);
    this.fbarEl = el;
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    // ⠿ grip: drag the toolbar anywhere (double-click the grip = follow the object again).
    el.addEventListener('pointerdown', (e) => {
      if (!(e.target as HTMLElement).closest('.dt-fgrip')) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      const mv = (ev: PointerEvent) => {
        this.fbarPos = { x: ev.clientX - ox, y: ev.clientY - oy };
        el.style.left = `${this.fbarPos.x}px`;
        el.style.top = `${this.fbarPos.y}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', mv);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
    });
    el.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('.dt-fgrip')) {
        this.fbarPos = undefined;
        this.dirty();
      }
    });
    const live = (e: Event) => {
      const t = e.target as HTMLInputElement | HTMLSelectElement;
      const f = t.dataset.fb;
      if (!f) return;
      const ids = this.selIds();
      const patch: Partial<DObj['style']> =
        f === 'color' ? { color: t.value } : f === 'fill' ? { fill: t.value } : f === 'textColor' ? { textColor: t.value } : f === 'width' ? { width: Number(t.value) || 1 } : { dash: t.value as DObj['style']['dash'] };
      // Colour pickers fire 'input' continuously (live preview); 'change' records one undo step.
      if (e.type === 'change') {
        const before = this.fbarBefore ?? this.objs.map(cloneObj);
        this.fbarBefore = undefined;
        this.commit('Style', restyle(this.objs, ids, patch), before);
      } else {
        this.fbarBefore ??= this.objs.map(cloneObj);
        this.objs = restyle(this.objs, ids, patch);
        this.dirty();
      }
    };
    el.addEventListener('input', live);
    el.addEventListener('change', live);
    el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-fa]');
      const id = this.selectedId;
      if (!b || !id) return;
      const ids = this.selIds();
      const all = (fn: (d: DObj) => DObj, lbl: string) => this.commit(lbl, this.objs.map((d) => (ids.has(d.id) ? fn(cloneObj(d)) : d)));
      switch (b.dataset.fa) {
        case 'settings':
          return this.openEditor(id);
        case 'tpl':
          return this.templateMenu(id, b);
        case 'lock': {
          const lock = !this.objs.find((d) => d.id === id)?.locked;
          return all((d) => ({ ...d, locked: lock }), lock ? 'Lock' : 'Unlock');
        }
        case 'hide':
          all((d) => ({ ...d, hidden: true }), 'Hide');
          return this.select(undefined);
        case 'clone': {
          const t = this.t;
          if (!t) return;
          const copies = this.objs.filter((d) => ids.has(d.id)).map((d) => moveObj({ ...cloneObj(d), id: newId(), locked: false, name: d.name ? `${d.name} copy` : undefined }, 12 * t.msPerPx, -12 * t.pricePerPx));
          this.commit(copies.length > 1 ? `Clone ${copies.length}` : 'Clone', [...this.objs, ...copies]);
          this.selectedId = copies[copies.length - 1].id;
          this.extraSel = new Set(copies.slice(0, -1).map((c) => c.id));
          return this.dirty();
        }
        case 'alert':
        case 'more': {
          const r = b.getBoundingClientRect();
          return this.openMenu(id, r.left, r.bottom + 2);
        }
        case 'del':
          return this.remove();
      }
    });
  }

  private renderFbar(sel: DObj[], prim: DObj): void {
    const el = this.fbarEl!;
    const s = prim.style;
    const multi = sel.length > 1;
    const def = TOOL_BY_KIND.get(prim.kind)!;
    const hasFill = s.fill !== undefined;
    const hasText = prim.text !== undefined;
    const widths = [1, 2, 3, 4, 6, 8];
    el.innerHTML =
      `<span class="dt-fgrip" title="Drag to move the toolbar · double-click: follow the drawing">⠿</span>` +
      (multi ? `<span class="dt-fcount" title="Ctrl+click adds / removes · Ctrl+A selects all">${sel.length} selected</span>` : `<button data-fa="tpl" title="Templates · default look">${def.icon} ▾</button>`) +
      `<label class="dt-fsw" title="Line colour"><i style="background:${esc(s.color)}"></i><input data-fb="color" type="color" value="${toHex(s.color)}"></label>` +
      (hasFill ? `<label class="dt-fsw" title="Background"><i class="fill" style="background:${esc(s.fill!)}"></i><input data-fb="fill" type="color" value="${toHex(s.fill!)}"></label>` : '') +
      (hasText ? `<label class="dt-fsw" title="Text colour"><i class="txt" style="color:${esc(s.textColor ?? s.color)}">T</i><input data-fb="textColor" type="color" value="${toHex(s.textColor ?? s.color)}"></label>` : '') +
      `<select data-fb="width" title="Line width">${widths.map((w) => `<option value="${w}"${w === s.width ? ' selected' : ''}>${w}px</option>`).join('')}${widths.includes(s.width) ? '' : `<option selected value="${s.width}">${s.width}px</option>`}</select>` +
      `<select data-fb="dash" title="Line style"><option value="solid"${s.dash === 'solid' ? ' selected' : ''}>━</option><option value="dash"${s.dash === 'dash' ? ' selected' : ''}>╍</option><option value="dot"${s.dash === 'dot' ? ' selected' : ''}>┅</option></select>` +
      `<span class="dt-fsep"></span>` +
      `<button data-fa="settings" title="Settings (double-click the drawing)">⚙</button>` +
      (def.alert ? `<button data-fa="alert" title="Alert on this drawing">🔔</button>` : '') +
      `<button data-fa="lock" title="${prim.locked ? 'Unlock' : 'Lock'}" class="${prim.locked ? 'on' : ''}">${prim.locked ? '🔒' : '🔓'}</button>` +
      `<button data-fa="clone" title="Clone (or Ctrl+drag the drawing)">⧉</button>` +
      `<button data-fa="hide" title="Hide (Object tree shows it again)">👁</button>` +
      `<button data-fa="del" title="Delete (Del)">🗑</button>` +
      `<button data-fa="more" title="More">⋯</button>`;
  }

  // ── Toolbar ────────────────────────────────────────────────────────────
  mountToolbar(pane: HTMLElement): void {
    // Replace the legacy simple drawing buttons (and their clear button) with the grouped toolbar.
    pane.querySelector('.drawbar')?.closest('.rgroup')?.remove();
    document.getElementById('drawClear')?.closest('.rgroup')?.remove();
    const wrap = document.createElement('div');
    wrap.className = 'rgroup dt-toolbar';
    const groups = GROUPS.map((g) => {
      const first = this.lastByGroup[g.id] ?? TOOLS.find((t) => t.group === g.id)!.kind;
      const def = TOOL_BY_KIND.get(first)!;
      return `<div class="dt-group" data-group="${g.id}">
        <button class="rbig dt-main" data-group-main="${g.id}" data-tool="${def.kind}" title="${esc(def.label)}"><span>${def.icon}</span>${g.label}</button>
        <button class="dt-caret" data-caret="${g.id}" title="${g.label} tools">▾</button></div>`;
    }).join('');
    wrap.innerHTML = `<div class="rrow">${groups}</div><div class="rcap">Drawing tools (Shift = 45°, Esc cancels, right-click = menu)</div>`;
    const opts = document.createElement('div');
    opts.className = 'rgroup dt-opts';
    opts.innerHTML = `<div class="rrow">
      <button class="rbig" data-opt="magnet" title="Magnet: snap to bar OHLC (off → weak → strong)"><span>🧲</span><em>Magnet</em></button>
      <button class="rbig" data-opt="keep" title="Keep drawing: stay in the tool after placing"><span>✎</span>Keep</button>
      <button class="rbig" data-opt="lock" title="Lock all drawings"><span>🔒</span>Lock all</button>
      <button class="rbig" data-opt="hide" title="Hide all drawings"><span>👁</span>Hide all</button>
      <button class="rbig" data-opt="undo" title="Undo (Ctrl+Z)"><span>↶</span>Undo</button>
      <button class="rbig" data-opt="redo" title="Redo (Ctrl+Y)"><span>↷</span>Redo</button>
      <button class="rbig" data-opt="clear" title="Remove all drawings (undoable)"><span>🗑</span>Remove all</button>
      <button class="rbig" data-opt="tree" title="Object tree"><span>☰</span>Objects</button>
    </div><div class="rcap">Drawing options</div>`;
    pane.prepend(opts);
    pane.prepend(wrap);
    this.toolbarEl = pane;
    wrap.addEventListener('click', (e) => {
      const el = e.target as HTMLElement;
      const caret = el.closest<HTMLElement>('[data-caret]');
      if (caret) {
        e.stopPropagation();
        return this.openToolList(caret.dataset.caret as ToolGroup, caret);
      }
      const main = el.closest<HTMLButtonElement>('[data-group-main]');
      if (main) {
        const kind = main.dataset.tool as ToolKind;
        this.setTool(this.tool === kind ? undefined : kind);
      }
    });
    opts.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-opt]');
      if (!b) return;
      switch (b.dataset.opt) {
        case 'magnet':
          this.magnet = this.magnet === 'off' ? 'weak' : this.magnet === 'weak' ? 'strong' : 'off';
          this.savePrefs();
          break;
        case 'keep':
          this.keepDrawing = !this.keepDrawing;
          this.savePrefs();
          break;
        case 'lock':
          this.lockAll = !this.lockAll;
          break;
        case 'hide':
          this.hideAll = !this.hideAll;
          if (this.hideAll) this.selectedId = undefined;
          break;
        case 'undo':
          this.undo();
          break;
        case 'redo':
          this.redo();
          break;
        case 'clear':
          if (this.objs.length && confirm(`Remove all ${this.objs.length} drawings on ${this.symbol}? (Ctrl+Z undoes)`)) this.removeAll();
          break;
        case 'tree':
          this.toggleTree();
          break;
      }
      this.renderToolbarState();
      this.dirty();
    });
    this.mountDock();
    this.renderToolbarState();
  }

  // ── Floating drawing dock ──────────────────────────────────────────────
  /**
   * Icon toolbar on the chart (left edge by default). Drag the grip to move it; released near a screen edge it
   * snaps to that side (vertical on left / right, horizontal on top / bottom), elsewhere it floats. Double-click the
   * grip to collapse. The position is remembered. Buttons drive the same tools and options as the ribbon's Drawing tab.
   */
  private mountDock(): void {
    if (this.dockEl || typeof document === 'undefined') return;
    const KEY = 'trademax.drawDock.v1';
    type DockPos = { side: 'left' | 'right' | 'top' | 'bottom' | 'float'; x: number; y: number; collapsed: boolean };
    let pos: DockPos = { side: 'left', x: 6, y: 0, collapsed: false };
    try {
      pos = { ...pos, ...(JSON.parse(store()?.getItem(KEY) ?? '{}') as Partial<DockPos>) };
    } catch {
      /* defaults */
    }
    const dock = document.createElement('div');
    dock.className = 'dt-dock';
    const groups = GROUPS.map((g) => {
      const def = TOOL_BY_KIND.get(this.lastByGroup[g.id] ?? TOOLS.find((t) => t.group === g.id)!.kind)!;
      return `<div class="dt-dock-g"><button data-group-main="${g.id}" data-tool="${def.kind}" title="${esc(def.label)}"><span>${def.icon}</span></button><button class="dt-dock-caret" data-caret="${g.id}" title="${esc(g.label)} tools">▸</button></div>`;
    }).join('');
    const opt = (k: string, icon: string, title: string) => `<button data-opt="${k}" title="${title}"><span>${icon}</span></button>`;
    dock.innerHTML =
      `<div class="dt-dock-grip" title="Drag to move (snaps to any side) · double-click to collapse">⋮⋮</div><div class="dt-dock-body">${groups}<i class="dt-dock-sep"></i>` +
      opt('magnet', '🧲', 'Magnet: snap to bar OHLC') +
      opt('keep', '✎', 'Keep drawing') +
      opt('lock', '🔒', 'Lock all drawings') +
      opt('hide', '👁', 'Hide all drawings') +
      opt('undo', '↶', 'Undo (Ctrl+Z)') +
      opt('redo', '↷', 'Redo (Ctrl+Y)') +
      opt('clear', '🗑', 'Remove all drawings') +
      opt('tree', '☰', 'Object tree') +
      '</div>';
    document.body.appendChild(dock);
    this.dockEl = dock;

    const save = () => {
      try {
        store()?.setItem(KEY, JSON.stringify(pos));
      } catch {
        /* per-viewer convenience only */
      }
    };
    // Docked on an edge, the toolbar gets its own strip: the main layout is padded on that side so the chart
    // shifts over instead of being covered. Floating, it sits on top of the chart.
    const layout = document.querySelector<HTMLElement>('main.layout');
    let lastPad = '';
    const reserve = (side: DockPos['side'], size: number) => {
      if (!layout) return;
      const pad = side === 'float' ? '' : `${side}:${Math.ceil(size)}`;
      if (pad === lastPad) return;
      lastPad = pad;
      layout.style.paddingLeft = side === 'left' ? `${Math.ceil(size)}px` : '';
      layout.style.paddingRight = side === 'right' ? `${Math.ceil(size)}px` : '';
      layout.style.paddingTop = side === 'top' ? `${Math.ceil(size)}px` : '';
      layout.style.paddingBottom = side === 'bottom' ? `${Math.ceil(size)}px` : '';
      // Same strip as CSS variables, for layouts that position the chart absolutely (mobile.css ignores padding there).
      for (const s of ['left', 'right', 'top', 'bottom'] as const) layout.style.setProperty(`--dt-pad-${s}`, side === s ? `${Math.ceil(size)}px` : '0px');
      dispatchEvent(new Event('resize')); // the chart re-measures its canvas
    };
    const body = dock.querySelector<HTMLElement>('.dt-dock-body')!;
    const place = () => {
      dock.dataset.side = pos.side;
      dock.classList.toggle('collapsed', pos.collapsed);
      dock.style.width = dock.style.height = body.style.maxHeight = body.style.maxWidth = '';
      const L = (layout ?? document.body).getBoundingClientRect();
      if (pos.side === 'left' || pos.side === 'right') {
        // Full height of the chart area, stuck to the top of it.
        dock.style.top = `${L.top}px`;
        dock.style.height = `${L.height}px`;
        body.style.maxHeight = `${L.height - 22}px`;
        const w = dock.offsetWidth;
        dock.style.left = pos.side === 'left' ? `${L.left}px` : `${L.right - w}px`;
        reserve(pos.side, w);
        return;
      }
      if (pos.side === 'top' || pos.side === 'bottom') {
        dock.style.left = `${L.left}px`;
        dock.style.width = `${L.width}px`;
        body.style.maxWidth = `${L.width - 30}px`;
        const h = dock.offsetHeight;
        dock.style.top = pos.side === 'top' ? `${L.top}px` : `${L.bottom - h}px`;
        reserve(pos.side, h);
        return;
      }
      reserve('float', 0);
      const w = dock.offsetWidth;
      const h = dock.offsetHeight;
      dock.style.left = `${Math.max(4, Math.min(innerWidth - w - 4, pos.x))}px`;
      dock.style.top = `${Math.max(4, Math.min(innerHeight - h - 4, pos.y))}px`;
    };

    // Drag by the grip; snap to the nearest side on release.
    const grip = dock.querySelector<HTMLElement>('.dt-dock-grip')!;
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const r = dock.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      dock.classList.add('dragging');
      reserve('float', 0);
      const move = (ev: PointerEvent) => {
        dock.dataset.side = 'float';
        dock.style.left = `${Math.max(0, Math.min(innerWidth - 40, ev.clientX - dx))}px`;
        dock.style.top = `${Math.max(0, Math.min(innerHeight - 30, ev.clientY - dy))}px`;
      };
      const up = (ev: PointerEvent) => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        dock.classList.remove('dragging');
        const edge = 70;
        const c = (layout ?? document.body).getBoundingClientRect();
        const nx = parseFloat(dock.style.left);
        const ny = parseFloat(dock.style.top);
        if (ev.clientX < c.left + edge) pos = { ...pos, side: 'left', x: 0, y: ny };
        else if (ev.clientX > innerWidth - edge) pos = { ...pos, side: 'right', x: 0, y: ny };
        else if (ev.clientY > innerHeight - edge) pos = { ...pos, side: 'bottom', x: nx, y: 0 };
        else if (ev.clientY < c.top + edge) pos = { ...pos, side: 'top', x: nx, y: 0 };
        else pos = { ...pos, side: 'float', x: nx, y: ny };
        save();
        place();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
    });
    grip.addEventListener('dblclick', () => {
      pos.collapsed = !pos.collapsed;
      save();
      place();
    });

    dock.addEventListener('mousedown', (e) => e.stopPropagation());
    dock.addEventListener('click', (e) => {
      const el = e.target as HTMLElement;
      const caret = el.closest<HTMLElement>('[data-caret]');
      if (caret) {
        e.stopPropagation();
        this.openToolList(caret.dataset.caret as ToolGroup, caret);
        // Open the tool list beside the dock instead of under the ribbon.
        const r = caret.getBoundingClientRect();
        const m = this.menuEl;
        if (m) {
          const side = dock.dataset.side;
          if (side === 'right') placeNear(m, r.left - m.offsetWidth - 4, r.top);
          else if (side === 'bottom') placeNear(m, r.left, r.top - m.offsetHeight - 4);
          else if (side === 'top') placeNear(m, r.left, r.bottom + 4);
          else placeNear(m, r.right + 4, r.top);
        }
        return;
      }
      const main = el.closest<HTMLButtonElement>('[data-group-main]');
      if (main) {
        const kind = main.dataset.tool as ToolKind;
        this.setTool(this.tool === kind ? undefined : kind);
        return;
      }
      // Options run through the ribbon's handler so both toolbars stay in step.
      const o = el.closest<HTMLElement>('[data-opt]');
      if (o) this.toolbarEl?.querySelector<HTMLElement>(`.rgroup [data-opt="${o.dataset.opt}"]`)?.click();
    });
    addEventListener('resize', place);
    // The ribbon above changes height (tab switch, wrap on narrow screens, collapse): the chart area moves but a
    // fixed dock does not, so follow the layout's box whenever it moves or resizes.
    let lastBox = '';
    const follow = () => {
      if (!layout) return;
      const r = layout.getBoundingClientRect();
      const k = `${Math.round(r.top)}|${Math.round(r.left)}|${Math.round(r.width)}|${Math.round(r.height)}`;
      if (k === lastBox) return;
      lastBox = k;
      place();
    };
    if (layout && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(follow);
      ro.observe(layout);
      for (const el of Array.from(document.body.children)) if (el instanceof HTMLElement && el !== layout && el !== dock) ro.observe(el);
    }
    setInterval(follow, 600);
    requestAnimationFrame(place);
    setTimeout(place, 600); // after the chart layout settles
  }

  private openToolList(group: ToolGroup, anchor: HTMLElement): void {
    this.closePopups();
    const m = document.createElement('div');
    m.className = 'dt-menu';
    const list: ToolDef[] = TOOLS.filter((t) => t.group === group);
    m.innerHTML = list.map((t) => `<button data-kind="${t.kind}" class="${this.tool === t.kind ? 'on' : ''}"><span class="dt-ic">${t.icon}</span>${esc(t.label)}</button>`).join('');
    if (group === 'fib') {
      // Gann tools live in their own ribbon group; offer them here too (they click the existing buttons).
      const gb = [...document.querySelectorAll<HTMLButtonElement>('[data-gann]')];
      if (gb.length) m.innerHTML += '<hr>' + gb.map((b) => `<button data-gann-proxy="${b.dataset.gann}"><span class="dt-ic">◬</span>${esc(b.title || b.textContent || '')}</button>`).join('');
    }
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    const dock = anchor.closest<HTMLElement>('.dt-dock');
    if (dock) {
      // From the drawing toolbar: open beside it (right of a left bar, left of a right bar, under / over a top / bottom bar).
      const d = dock.getBoundingClientRect();
      const side = dock.dataset.side;
      if (side === 'right') placeNear(m, d.left - m.offsetWidth - 4, r.top - 4);
      else if (side === 'top') placeNear(m, r.left, d.bottom + 4);
      else if (side === 'bottom') placeNear(m, r.left, d.top - m.offsetHeight - 4);
      else placeNear(m, d.right + 4, r.top - 4);
    } else placeNear(m, r.left - 60, r.bottom + 2);
    m.addEventListener('mousedown', (e) => e.stopPropagation());
    m.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('button');
      if (!b) return;
      this.closePopups();
      if (b.dataset.gannProxy) {
        if (this.tool) this.setTool(undefined);
        document.querySelector<HTMLButtonElement>(`[data-gann="${b.dataset.gannProxy}"]`)?.click();
        return;
      }
      const kind = b.dataset.kind as ToolKind;
      this.lastByGroup[group] = kind;
      this.setTool(kind);
    });
    this.menuEl = m;
  }

  renderToolbarState(): void {
    for (const pane of [this.toolbarEl, this.dockEl]) if (pane) this.renderToolbarIn(pane);
  }

  private renderToolbarIn(pane: HTMLElement): void {
    for (const g of GROUPS) {
      const main = pane.querySelector<HTMLButtonElement>(`[data-group-main="${g.id}"]`);
      if (!main) continue;
      const kind = this.tool && TOOL_BY_KIND.get(this.tool)?.group === g.id ? this.tool : this.lastByGroup[g.id] ?? TOOLS.find((t) => t.group === g.id)!.kind;
      const def = TOOL_BY_KIND.get(kind)!;
      main.dataset.tool = kind;
      main.title = def.label;
      main.querySelector('span')!.textContent = def.icon;
      main.classList.toggle('active', this.tool === kind);
    }
    const set = (opt: string, on: boolean, label?: string) => {
      const b = pane.querySelector<HTMLElement>(`[data-opt="${opt}"]`);
      if (!b) return;
      b.classList.toggle('active', on);
      const em = b.querySelector('em');
      if (label !== undefined && em) em.textContent = label;
      if (label !== undefined && !em) b.title = `Magnet: ${label}`;
    };
    set('magnet', this.magnet !== 'off', this.magnet === 'off' ? 'Magnet' : this.magnet === 'weak' ? 'Weak' : 'Strong');
    set('keep', this.keepDrawing);
    set('lock', this.lockAll);
    set('hide', this.hideAll);
    set('tree', !!this.treeEl);
  }

  private loadPrefs(): void {
    try {
      const p = JSON.parse(store()?.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>;
      if (p.magnet === 'weak' || p.magnet === 'strong') this.magnet = p.magnet;
      this.keepDrawing = !!p.keep;
      for (const [g, k] of Object.entries(p.lastByGroup ?? {})) if (TOOL_BY_KIND.get(k as ToolKind)?.group === g) this.lastByGroup[g as ToolGroup] = k as ToolKind;
    } catch {
      /* ignore */
    }
  }

  private savePrefs(): void {
    try {
      store()?.setItem(PREFS_KEY, JSON.stringify({ magnet: this.magnet, keep: this.keepDrawing, lastByGroup: this.lastByGroup } satisfies Prefs));
    } catch {
      /* ignore */
    }
  }

  // ── Object tree ────────────────────────────────────────────────────────
  toggleTree(): void {
    if (this.treeEl) {
      this.treeEl.remove();
      this.treeEl = undefined;
      this.renderToolbarState();
      return;
    }
    const el = document.createElement('div');
    el.className = 'dt-tree';
    document.body.appendChild(el);
    this.treeEl = el;
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => this.onTreeClick(e));
    el.addEventListener('dblclick', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-row]');
      if (row && (e.target as HTMLElement).closest('.dt-name')) void this.rename(row.dataset.row!, row.dataset.src as 'd' | 'g');
    });
    this.renderTree();
    this.renderToolbarState();
  }

  private gannItems(): Array<GannItem & { name?: string }> {
    return (this.o.gann?.items ?? []) as Array<GannItem & { name?: string }>;
  }

  renderTree(): void {
    const el = this.treeEl;
    if (!el) return;
    const alertIds = new Set(this.alerts.rules.filter((r) => r.enabled).map((r) => r.drawingId));
    const selIds = this.selIds();
    const btn = (act: string, label: string, title: string, on = false) => `<button data-act="${act}" title="${title}" class="${on ? 'on' : ''}">${label}</button>`;
    const rows = [...this.objs]
      .reverse()
      .map(
        (d) => `<div class="dt-trow${selIds.has(d.id) ? ' sel' : ''}" data-row="${d.id}" data-src="d" title="Click: select · Ctrl+click: add / remove · double-click: rename">
          <span class="dt-ic" style="color:${esc(d.style.color)}">${TOOL_BY_KIND.get(d.kind)?.icon ?? '?'}</span>
          <span class="dt-name" title="Double-click to rename">${esc(displayName(d))}${alertIds.has(d.id) ? ' 🔔' : ''}</span>
          ${btn('hide', d.hidden ? '🙈' : '👁', 'Show / hide', !!d.hidden)}${btn('lock', d.locked ? '🔒' : '🔓', 'Lock', !!d.locked)}${btn('up', '▲', 'Bring forward')}${btn('down', '▼', 'Send backward')}${btn('del', '✕', 'Delete')}
        </div>`,
      )
      .join('');
    const gl: Record<string, string> = { fan: 'Gann fan', box: 'Gann box', sq9: 'Square of 9', cycles: 'Gann cycles' };
    const grows = [...this.gannItems()]
      .reverse()
      .map(
        (g) => `<div class="dt-trow${g.id === this.o.gann?.selected ? ' sel' : ''}" data-row="${g.id}" data-src="g">
          <span class="dt-ic" style="color:#ba68c8">◬</span><span class="dt-name" title="Double-click to rename">${esc(g.name || gl[g.kind] || g.kind)}</span>
          ${btn('hide', g.hidden ? '🙈' : '👁', 'Show / hide', !!g.hidden)}${btn('up', '▲', 'Bring forward')}${btn('down', '▼', 'Send backward')}${btn('del', '✕', 'Delete')}
        </div>`,
      )
      .join('');
    el.innerHTML = `<div class="dt-head"><b>Object tree · ${esc(this.symbol)}</b><button data-act="close" title="Close">✕</button></div>
      <div class="dt-tsec">Drawings (${this.objs.length})</div>${rows || '<div class="dt-empty">No drawings</div>'}
      ${this.o.gann ? `<div class="dt-tsec">Gann (${this.gannItems().length})</div>${grows || '<div class="dt-empty">No Gann items</div>'}` : ''}
      <div class="dt-tsec">Alerts (${this.alerts.rules.length})</div>${
        this.alerts.rules
          .map((r) => `<div class="dt-trow" data-alert="${r.id}"><span class="dt-name">${esc(r.label ?? r.drawingId)} · ${r.condition}${r.enabled ? '' : ' (off)'}</span>${btn('alert-toggle', r.enabled ? '⏸' : '▶', 'Enable / disable')}${btn('alert-del', '✕', 'Remove alert')}</div>`)
          .join('') || '<div class="dt-empty">Right-click a line or zone → Alert</div>'
      }`;
  }

  private onTreeClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'close') return this.toggleTree();
    const arow = target.closest<HTMLElement>('[data-alert]');
    if (arow) {
      const r = this.alerts.rules.find((x) => x.id === arow.dataset.alert);
      if (!r) return;
      if (act === 'alert-del') this.alerts.remove(r.id);
      if (act === 'alert-toggle') r.enabled = !r.enabled;
      this.persistAlerts();
      this.renderTree();
      this.dirty();
      return;
    }
    const row = target.closest<HTMLElement>('[data-row]');
    if (!row) return;
    const id = row.dataset.row!;
    if (row.dataset.src === 'g') return this.onGannTree(id, act);
    switch (act) {
      case 'hide':
        return this.update(id, (d) => ({ ...d, hidden: !d.hidden }), 'Hide');
      case 'lock':
        return this.update(id, (d) => ({ ...d, locked: !d.locked }), 'Lock');
      case 'up':
        return this.reorder(id, 'up');
      case 'down':
        return this.reorder(id, 'down');
      case 'del': {
        const d = this.objs.find((x) => x.id === id);
        if (d?.locked) return this.o.notify('Drawing is locked — unlock it first.');
        return this.commit('Delete', this.objs.filter((x) => x.id !== id));
      }
      default:
        if (e.ctrlKey || e.metaKey) return this.toggleSel(id);
        this.select(id);
        this.renderTree();
        this.dirty();
    }
  }

  private onGannTree(id: string, act: string | undefined): void {
    const gann = this.o.gann;
    if (!gann) return;
    const i = gann.items.findIndex((x) => x.id === id);
    if (i < 0) return;
    switch (act) {
      case 'hide':
        gann.items[i] = { ...gann.items[i], hidden: !gann.items[i].hidden };
        gann.save();
        break;
      case 'up':
      case 'down': {
        const j = act === 'up' ? i + 1 : i - 1;
        if (j < 0 || j >= gann.items.length) break;
        const arr = [...gann.items];
        [arr[i], arr[j]] = [arr[j], arr[i]];
        gann.items = arr;
        gann.save();
        break;
      }
      case 'del':
        gann.remove(id);
        break;
      default:
        gann.selected = id;
        this.selectedId = undefined;
    }
    this.renderTree();
    this.dirty();
  }

  private async rename(id: string, src: 'd' | 'g'): Promise<void> {
    const cur = src === 'd' ? this.objs.find((d) => d.id === id)?.name : this.gannItems().find((g) => g.id === id)?.name;
    const name = await askText('Name', cur ?? '', { okLabel: 'Rename' });
    if (name === null) return;
    if (src === 'd') this.update(id, (d) => ({ ...d, name: name || undefined }), 'Rename');
    else if (this.o.gann) {
      this.o.gann.items = this.o.gann.items.map((g) => (g.id === id ? ({ ...g, name: name || undefined } as unknown as GannItem) : g));
      this.o.gann.save();
      this.renderTree();
    }
  }
}

// ── Canvas helpers ───────────────────────────────────────────────────────────

function dashOf(d: DObj['style']['dash'], w: number): number[] {
  return d === 'dash' ? [6 + w, 4 + w] : d === 'dot' ? [1.5 * w, 2 + w] : [];
}

function handle(g: CanvasRenderingContext2D, x: number, y: number, color: string): void {
  g.setLineDash([]);
  g.globalAlpha = 1;
  g.fillStyle = '#0e0a09';
  g.strokeStyle = color;
  g.lineWidth = 1.5;
  g.beginPath();
  g.arc(x, y, 4.5, 0, Math.PI * 2);
  g.fill();
  g.stroke();
}

function withAlpha(color: string, a: number): string {
  const h = toHex(color);
  const n = parseInt(h.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** CSS colour → #rrggbb when possible (input[type=color] needs it). */
function toHex(c: string): string {
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  if (/^#[0-9a-f]{3}$/i.test(c)) return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
  const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (m) return `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`;
  return '#ffd54f';
}

export function renderPrims(g: CanvasRenderingContext2D, prims: Prim[], d: DObj, sel: boolean): void {
  const s = d.style;
  for (const p of prims) {
    const color = p.c ?? s.color;
    const w = (p.w ?? s.width) + (sel && p.k !== 'text' ? 0.5 : 0);
    g.globalAlpha = p.alpha ?? 1;
    g.strokeStyle = color;
    g.lineWidth = w;
    g.lineCap = d.kind === 'highlighter' || d.kind === 'brush' ? 'round' : 'butt';
    g.lineJoin = 'round';
    g.setLineDash(dashOf(p.dash ?? s.dash, w));
    switch (p.k) {
      case 'seg':
        g.beginPath();
        g.moveTo(p.x0, p.y0);
        g.lineTo(p.x1, p.y1);
        g.stroke();
        if (p.head) {
          const a = Math.atan2(p.y1 - p.y0, p.x1 - p.x0);
          const L = 8 + w * 2;
          g.setLineDash([]);
          g.fillStyle = color;
          g.beginPath();
          g.moveTo(p.x1, p.y1);
          g.lineTo(p.x1 - L * Math.cos(a - 0.4), p.y1 - L * Math.sin(a - 0.4));
          g.lineTo(p.x1 - L * Math.cos(a + 0.4), p.y1 - L * Math.sin(a + 0.4));
          g.closePath();
          g.fill();
        }
        break;
      case 'poly': {
        if (p.pts.length < 2) break;
        g.beginPath();
        g.moveTo(p.pts[0], p.pts[1]);
        for (let i = 2; i < p.pts.length; i += 2) g.lineTo(p.pts[i], p.pts[i + 1]);
        if (p.closed) g.closePath();
        if (p.fill) {
          g.fillStyle = withAlpha(p.fill, p.fillAlpha ?? 0.1);
          const ga = g.globalAlpha;
          g.globalAlpha = 1;
          g.fill();
          g.globalAlpha = ga;
        }
        if (!p.noStroke) g.stroke();
        break;
      }
      case 'ell':
        g.beginPath();
        g.ellipse(p.cx, p.cy, Math.max(0, p.rx), Math.max(0, p.ry), p.rot, p.a0, p.a1);
        if (p.fill) {
          g.fillStyle = withAlpha(p.fill, p.fillAlpha ?? 0.1);
          g.fill();
        }
        g.stroke();
        break;
      case 'quad':
        g.beginPath();
        g.moveTo(p.x0, p.y0);
        g.quadraticCurveTo(p.cx, p.cy, p.x1, p.y1);
        g.stroke();
        break;
      case 'text': {
        const size = p.size ?? 10;
        g.font = `${s.italic ? 'italic ' : ''}${s.bold ? 'bold ' : ''}${size}px system-ui, sans-serif`;
        const b = textBox(p);
        if (p.bg) {
          g.globalAlpha = 0.9;
          g.fillStyle = p.bg;
          g.fillRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
          g.globalAlpha = p.alpha ?? 1;
          if (sel) {
            g.setLineDash([]);
            g.strokeStyle = '#ffffff';
            g.lineWidth = 1;
            g.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
          }
        } else if (sel && p.hit) {
          g.setLineDash([2, 2]);
          g.lineWidth = 1;
          g.strokeRect(b.x0 - 2, b.y0 - 2, b.x1 - b.x0 + 4, b.y1 - b.y0 + 4);
        }
        g.fillStyle = color;
        g.textAlign = 'left';
        g.textBaseline = 'top';
        const lines = p.text.split('\n');
        lines.forEach((ln, i) => g.fillText(ln, b.x0 + (p.bg ? 4 : 0), b.y0 + (p.bg ? 2 : 0) + i * size * 1.25));
        break;
      }
    }
  }
  g.globalAlpha = 1;
  g.setLineDash([]);
  g.lineCap = 'butt';
}

function dedupeTail(pts: TP[], t: ChartTransform): TP[] {
  const out = [...pts];
  while (out.length >= 2) {
    const a = out[out.length - 1], b = out[out.length - 2];
    if (Math.hypot(t.tsToX(a.t) - t.tsToX(b.t), t.pToY(a.p) - t.pToY(b.p)) <= 4) out.pop();
    else break;
  }
  return out;
}

function placeNear(el: HTMLElement, x: number, y: number): void {
  el.style.left = `${Math.max(4, Math.min(window.innerWidth - el.offsetWidth - 4, x))}px`;
  el.style.top = `${Math.max(4, Math.min(window.innerHeight - el.offsetHeight - 4, y))}px`;
}

let cssDone = false;
function injectCss(): void {
  if (cssDone || typeof document === 'undefined') return;
  cssDone = true;
  const st = document.createElement('style');
  st.textContent = `
.dt-dock{position:fixed;z-index:40;display:flex;flex-direction:column;align-items:center;gap:2px;padding:3px;background:rgba(21,16,14,.94);border:1px solid var(--border,#3a2a20);border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.45);user-select:none}
.dt-dock[data-side=top],.dt-dock[data-side=bottom]{flex-direction:row}
.dt-dock[data-side=left],.dt-dock[data-side=right],.dt-dock[data-side=top],.dt-dock[data-side=bottom]{border-radius:0;box-shadow:none;justify-content:flex-start}
.dt-dock[data-side=left]{border-width:0 1px 0 0}.dt-dock[data-side=right]{border-width:0 0 0 1px}
.dt-dock[data-side=top]{border-width:0 0 1px 0}.dt-dock[data-side=bottom]{border-width:1px 0 0 0}
.dt-dock-body{display:flex;flex-direction:column;flex-wrap:nowrap;align-items:center;gap:1px;max-height:calc(100vh - 150px);overflow-y:auto;overflow-x:hidden;scrollbar-width:none}
.dt-dock-body::-webkit-scrollbar{display:none}
.dt-dock[data-side=top] .dt-dock-body,.dt-dock[data-side=bottom] .dt-dock-body{max-height:none;max-width:calc(100vw - 60px);overflow-x:auto;overflow-y:hidden}
.dt-dock[data-side=top] .dt-dock-body,.dt-dock[data-side=bottom] .dt-dock-body{flex-direction:row}
.dt-dock.collapsed .dt-dock-body{display:none}
.dt-dock-grip{cursor:grab;color:var(--muted,#a8957d);font-size:11px;letter-spacing:-2px;padding:2px 4px;line-height:1;touch-action:none}
.dt-dock.dragging .dt-dock-grip{cursor:grabbing}
.dt-dock-g{position:relative;display:flex}
.dt-dock button{flex:none;width:28px;height:28px;display:flex;align-items:center;justify-content:center;background:transparent;border:1px solid transparent;border-radius:5px;color:var(--text,#eadfce);font-size:15px;cursor:pointer;padding:0}
.dt-dock button:hover{background:rgba(242,183,5,.12)}
.dt-dock button.active{background:var(--accent,#f2b705);color:#1a1000}
.dt-dock .dt-dock-caret{position:absolute;right:0;bottom:0;width:11px;height:11px;font-size:9px;line-height:1;color:var(--text,#eadfce);opacity:.75;border:0;border-radius:2px}
.dt-dock .dt-dock-caret:hover{opacity:1;background:rgba(242,183,5,.25)}
.dt-dock-sep{display:block;width:22px;height:1px;background:var(--border,#3a2a20);margin:2px 0}
.dt-dock[data-side=top] .dt-dock-sep,.dt-dock[data-side=bottom] .dt-dock-sep{width:1px;height:22px;margin:0 2px}
  .dt-toolbar .rrow, .dt-opts .rrow { gap: 2px; }
  .dt-group { display: inline-flex; align-items: stretch; }
  .dt-group .rbig { min-width: 58px; border-top-right-radius: 0; border-bottom-right-radius: 0; }
  .dt-caret { width: 14px; padding: 0; font-size: 10px; background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 0 4px 4px 0; cursor: pointer; }
  .dt-caret:hover { background: #2c1d14; color: var(--text); }
  .dt-opts .rbig em { font-style: normal; }
  .dt-menu, .dt-pop, .dt-tree { position: fixed; z-index: 1000; background: var(--panel, #15100e); color: var(--text, #eadfce); border: 1px solid var(--border, #3a2a20);
    border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,.5); font: 12px system-ui, sans-serif; }
  .dt-menu { padding: 4px; min-width: 210px; max-height: 70vh; overflow: auto; display: flex; flex-direction: column; }
  .dt-menu button { text-align: left; background: transparent; border: 0; color: inherit; padding: 5px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
  .dt-menu button:hover, .dt-menu button.on { background: #2c1d14; }
  .dt-menu hr { border: 0; border-top: 1px solid var(--border, #3a2a20); margin: 3px 0; }
  .dt-ic { display: inline-block; width: 20px; text-align: center; margin-right: 4px; }
  .dt-pop { width: 290px; padding: 8px 10px; }
  .dt-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
  .dt-head button { background: transparent; border: 0; color: var(--muted); cursor: pointer; font-size: 13px; }
  .dt-row { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
  .dt-row > span:first-child { width: 86px; color: var(--muted, #a8957d); flex: none; }
  .dt-row input[type=text], .dt-row textarea, .dt-row select, .dt-row input[type=number] { flex: 1; min-width: 0; background: #0e0a09; color: inherit; border: 1px solid var(--border, #3a2a20); border-radius: 4px; padding: 3px 5px; }
  .dt-row input[type=color] { width: 34px; height: 22px; padding: 0; border: 0; background: transparent; }
  .dt-row input[type=range] { flex: 1; }
  .dt-stats { margin: 6px 0; padding: 6px; background: #0e0a09; border-radius: 4px; }
  .dt-foot { display: flex; gap: 6px; align-items: center; margin-top: 8px; }
  .dt-foot button { padding: 3px 10px; }
  .dt-tree { right: 16px; top: 150px; width: 300px; max-height: 60vh; overflow: auto; padding: 8px; }
  .dt-tsec { margin: 8px 0 3px; color: var(--muted, #a8957d); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
  .dt-trow { display: flex; align-items: center; gap: 2px; padding: 2px 4px; border-radius: 4px; cursor: pointer; }
  .dt-trow:hover { background: #121c2b; }
  .dt-trow.sel { background: #2c1d14; }
  .dt-trow .dt-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dt-trow button { background: transparent; border: 0; color: var(--muted, #a8957d); cursor: pointer; padding: 1px 3px; font-size: 11px; }
  .dt-trow button:hover, .dt-trow button.on { color: var(--text, #eadfce); }
  .dt-dlg { width: 340px; padding: 0; }
  .dt-dlg .dt-head { padding: 8px 10px 4px; margin: 0; cursor: move; }
  .dt-tabs { display: flex; gap: 2px; padding: 0 8px; border-bottom: 1px solid var(--border, #3a2a20); }
  .dt-tabs button { background: transparent; border: 0; border-bottom: 2px solid transparent; color: var(--muted, #a8957d); padding: 5px 9px; cursor: pointer; border-radius: 0; }
  .dt-tabs button.on { color: var(--accent, #f2b705); border-bottom-color: var(--accent, #f2b705); }
  .dt-body { padding: 6px 10px; max-height: 52vh; overflow: auto; }
  .dt-dlg .dt-foot { padding: 8px 10px; border-top: 1px solid var(--border, #3a2a20); margin: 0; }
  .dt-sub { margin: 8px 0 2px; color: var(--accent, #f2b705); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
  .dt-inl { display: inline-flex; align-items: center; gap: 3px; width: auto !important; color: inherit !important; }
  .dt-row select { flex: none; width: auto; }
  .dt-text { width: 100%; box-sizing: border-box; background: #0e0a09; color: inherit; border: 1px solid var(--border, #3a2a20); border-radius: 4px; padding: 5px; resize: vertical; }
  .dt-tog { min-width: 26px; padding: 2px 6px; background: #0e0a09; color: inherit; border: 1px solid var(--border, #3a2a20); border-radius: 4px; cursor: pointer; }
  .dt-tog.on { background: var(--accent, #f2b705); color: #1a1000; }
  .dt-levels { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .dt-lv { display: inline-flex; }
  .dt-lv input { width: 62px; background: #0e0a09; color: inherit; border: 1px solid var(--border, #3a2a20); border-radius: 4px 0 0 4px; padding: 2px 4px; }
  .dt-lv button { background: #0e0a09; border: 1px solid var(--border, #3a2a20); border-left: 0; color: var(--muted, #a8957d); border-radius: 0 4px 4px 0; cursor: pointer; padding: 0 5px; }
  .dt-vis { display: flex; align-items: center; gap: 6px; margin: 4px 0; }
  .dt-vis .dt-inl { width: 92px !important; }
  .dt-vis input[type=number] { width: 56px; background: #0e0a09; color: inherit; border: 1px solid var(--border, #3a2a20); border-radius: 4px; padding: 2px 4px; }
  .dt-hint { color: var(--muted, #a8957d); font-size: 11px; margin-top: 6px; }
  .dt-mrow { display: flex; }
  .dt-mrow button:first-child { flex: 1; }
  .dt-fbar { position: fixed; z-index: 950; display: flex; align-items: center; gap: 2px; padding: 3px 4px; background: rgba(21,16,14,.97); border: 1px solid var(--border, #3a2a20); border-radius: 6px; box-shadow: 0 6px 18px rgba(0,0,0,.5); font: 12px system-ui, sans-serif; color: var(--text, #eadfce); user-select: none; }
  .dt-fbar button, .dt-fbar select { background: transparent; border: 1px solid transparent; color: inherit; border-radius: 4px; padding: 2px 5px; cursor: pointer; font-size: 13px; min-height: 24px; }
  .dt-fbar select { background: #0e0a09; border-color: var(--border, #3a2a20); font-size: 12px; }
  .dt-fbar button:hover { background: rgba(242,183,5,.12); }
  .dt-fbar button.on { color: var(--accent, #f2b705); }
  .dt-fgrip { cursor: grab; color: var(--muted, #a8957d); padding: 0 3px; letter-spacing: -1px; }
  .dt-fcount { color: var(--accent, #f2b705); padding: 0 6px; white-space: nowrap; }
  .dt-fsep { width: 1px; height: 18px; background: var(--border, #3a2a20); margin: 0 3px; }
  .dt-fsw { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 4px; cursor: pointer; }
  .dt-fsw:hover { background: rgba(242,183,5,.12); }
  .dt-fsw i { display: block; width: 14px; height: 14px; border-radius: 3px; border: 1px solid rgba(255,255,255,.35); font-style: normal; }
  .dt-fsw i.fill { border-radius: 50%; }
  .dt-fsw i.txt { background: none !important; border: 0; font-weight: 700; font-size: 14px; line-height: 14px; text-align: center; }
  .dt-fsw input { position: absolute; inset: 0; opacity: 0; cursor: pointer; width: 100%; height: 100%; padding: 0; border: 0; }
  .dt-empty { color: var(--muted, #a8957d); padding: 2px 4px; font-style: italic; }
  `;
  document.head.appendChild(st);
}
