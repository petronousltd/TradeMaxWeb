import { describe, expect, it } from 'vitest';
import {
  addLayer,
  addScene,
  defaultDoc,
  duplicateLayer,
  hitTest,
  makeLayer,
  moveLayer,
  moveScene,
  normalizeDoc,
  outputSize,
  removeLayer,
  removeScene,
  renameScene,
  sceneById,
  snap,
  timerText,
  transitionStyle,
  updateLayer,
} from '../src/studio/studioModel';

describe('studio document', () => {
  it('starts with three ready scenes, the first on air and in preview', () => {
    const d = defaultDoc();
    expect(d.scenes.map((s) => s.name)).toEqual(['Chart + Cam', 'Full Cam', 'Starting soon']);
    expect(d.programId).toBe(d.scenes[0].id);
    expect(d.editId).toBe(d.scenes[0].id);
    expect(d.scenes[0].layers.map((l) => l.kind)).toEqual(['chart', 'ticker', 'lowerThird', 'camera']);
  });

  it('operations never change the original (undo = keep the old object)', () => {
    const d = defaultDoc();
    const before = JSON.stringify(d);
    const s = d.scenes[0];
    const l = makeLayer('text');
    const d2 = addLayer(d, s.id, l);
    const d3 = updateLayer(d2, s.id, l.id, { x: 0.5, p: { text: 'Hello' } });
    const d4 = moveLayer(d3, s.id, l.id, 'bottom');
    const d5 = removeLayer(d4, s.id, s.layers[0].id);
    expect(JSON.stringify(d)).toBe(before);
    expect(sceneById(d3, s.id)!.layers.at(-1)).toMatchObject({ x: 0.5, p: { text: 'Hello', size: 64 } });
    expect(sceneById(d4, s.id)!.layers[0].id).toBe(l.id);
    expect(sceneById(d5, s.id)!.layers).toHaveLength(4);
    // Untouched scenes are shared, not copied.
    expect(d5.scenes[1]).toBe(d.scenes[1]);
  });

  it('reorders layers up / down / top / bottom', () => {
    const d = defaultDoc();
    const s = d.scenes[0];
    const ids = s.layers.map((l) => l.id);
    const order = (doc: typeof d) => sceneById(doc, s.id)!.layers.map((l) => ids.indexOf(l.id));
    expect(order(moveLayer(d, s.id, ids[0], 'up'))).toEqual([1, 0, 2, 3]);
    expect(order(moveLayer(d, s.id, ids[0], 'top'))).toEqual([1, 2, 3, 0]);
    expect(order(moveLayer(d, s.id, ids[3], 'down'))).toEqual([0, 1, 3, 2]);
    expect(order(moveLayer(d, s.id, ids[3], 'bottom'))).toEqual([3, 0, 1, 2]);
    expect(order(moveLayer(d, s.id, ids[0], 'down'))).toEqual([0, 1, 2, 3]);
  });

  it('duplicates layers and scenes with fresh ids right after the original', () => {
    const d = defaultDoc();
    const s = d.scenes[0];
    const r = duplicateLayer(d, s.id, s.layers[1].id);
    const layers = sceneById(r.doc, s.id)!.layers;
    expect(layers[2].id).toBe(r.id);
    expect(layers[2].name).toBe('Price ticker copy');
    expect(layers[2].x).toBeCloseTo(s.layers[1].x + 0.02);
    const sc = addScene(d, 'Copy', s.id);
    expect(sc.doc.scenes[1].id).toBe(sc.id);
    expect(sc.doc.scenes[1].layers.map((l) => l.kind)).toEqual(s.layers.map((l) => l.kind));
    expect(sc.doc.scenes[1].layers.some((l, i) => l.id === s.layers[i].id)).toBe(false);
  });

  it('removing the live / edited scene moves them to a neighbour; the last scene stays', () => {
    const d = defaultDoc();
    const r = removeScene(d, d.scenes[0].id);
    expect(r.scenes).toHaveLength(2);
    expect(r.programId).toBe(r.scenes[0].id);
    expect(r.editId).toBe(r.scenes[0].id);
    const one = removeScene(r, r.scenes[0].id);
    expect(removeScene(one, one.scenes[0].id)).toBe(one);
    expect(renameScene(d, d.scenes[1].id, 'Cam').scenes[1].name).toBe('Cam');
    expect(moveScene(d, d.scenes[1].id, -1).scenes[0].id).toBe(d.scenes[1].id);
    expect(moveScene(d, d.scenes[0].id, -1)).toBe(d);
  });

  it('hit-tests the topmost visible unlocked layer', () => {
    const d = defaultDoc();
    const s = d.scenes[0];
    // The camera (top) sits bottom-right; the chart fills everything.
    expect(hitTest(s, 0.8, 0.8)?.kind).toBe('camera');
    expect(hitTest(s, 0.5, 0.5)?.kind).toBe('chart');
    const locked = updateLayer(d, s.id, s.layers[3].id, { locked: true });
    expect(hitTest(sceneById(locked, s.id)!, 0.8, 0.8)?.kind).toBe('chart');
    expect(hitTest(sceneById(locked, s.id)!, 0.8, 0.8, true)?.kind).toBe('camera');
  });

  it('normalises stored / imported documents', () => {
    expect(normalizeDoc(null)).toBeUndefined();
    expect(normalizeDoc({ scenes: [] })).toBeUndefined();
    const n = normalizeDoc({
      scenes: [
        { id: 'a', name: 'A', bg: 'red', layers: [{ kind: 'text', x: 9, w: -1, p: { text: 'Hi', size: 'big', color: '#ABCDEF', align: 'middle' } }, { kind: 'evil' }] },
        { id: 'a', layers: 'x' },
      ],
      programId: 'zzz',
      format: '8k',
      fps: 999,
      transition: { kind: 'spin', ms: 99999 },
    })!;
    expect(n.scenes).toHaveLength(2);
    expect(n.scenes[1].id).not.toBe('a'); // duplicate id replaced
    expect(n.scenes[0].bg).toBe('#0b1018');
    expect(n.scenes[0].layers).toHaveLength(1);
    expect(n.scenes[0].layers[0]).toMatchObject({ kind: 'text', x: 2, w: 0.01, p: { text: 'Hi', size: 64, color: '#ABCDEF', align: 'center' } });
    expect(n.programId).toBe('a');
    expect(n.format).toBe('1080p');
    expect(n.fps).toBe(30);
    expect(n.transition).toEqual({ kind: 'fade', ms: 3000 });
    // Ids that could break out of an HTML attribute are regenerated; plain tokens are kept.
    const bad = normalizeDoc({ scenes: [{ id: '"><img src=x onerror=alert(1)>', layers: [{ kind: 'text', id: 'x" onmouseover="y' }, { kind: 'text', id: 'ok_id-1' }] }] })!;
    expect(bad.scenes[0].id).toMatch(/^[\w-]{1,40}$/);
    expect(bad.scenes[0].layers[0].id).toMatch(/^[\w-]{1,40}$/);
    expect(bad.scenes[0].layers[1].id).toBe('ok_id-1');
    // Only real image data URLs are kept.
    const img = normalizeDoc({ scenes: [{ layers: [{ kind: 'image', p: { src: 'javascript:alert(1)' } }, { kind: 'image', p: { src: 'data:image/png;base64,AAAA' } }] }] })!;
    expect(img.scenes[0].layers.map((l) => (l.p as { src: string }).src)).toEqual(['', 'data:image/png;base64,AAAA']);
    // A round trip keeps a document as it was.
    const d = defaultDoc();
    expect(normalizeDoc(JSON.parse(JSON.stringify(d)))).toEqual(d);
  });
});

describe('studio helpers', () => {
  it('output sizes', () => {
    expect(outputSize('1080p')).toEqual({ w: 1920, h: 1080 });
    expect(outputSize('4k')).toEqual({ w: 3840, h: 2160 });
    expect(outputSize('vertical')).toEqual({ w: 1080, h: 1920 });
  });

  it('snaps to edges, thirds and the middle', () => {
    expect(snap(0.495)).toBe(0.5);
    expect(snap(0.005)).toBe(0);
    expect(snap(0.34)).toBeCloseTo(1 / 3);
    expect(snap(0.42)).toBe(0.42);
  });

  it('transitions start on the old scene and end on the new one', () => {
    for (const k of ['cut', 'fade', 'slide', 'zoom', 'wipe'] as const) {
      const end = transitionStyle(k, 1);
      expect(end.bAlpha).toBe(1);
      expect(end.bDx).toBe(0);
      expect(end.bScale).toBe(1);
      expect(end.bClip).toBe(1);
    }
    expect(transitionStyle('fade', 0).bAlpha).toBe(0);
    expect(transitionStyle('slide', 0).bDx).toBe(1);
    expect(transitionStyle('wipe', 0.5).bClip).toBeCloseTo(0.5);
    expect(transitionStyle('cut', 0.5)).toMatchObject({ aAlpha: 1, bAlpha: 0 });
  });

  it('countdown, stopwatch and clock text', () => {
    const p = { mode: 'countdown' as const, minutes: 5, label: '', size: 96, color: '#fff', bg: '#000', bgOpacity: 0 };
    expect(timerText(p, 0, 0)).toBe('05:00');
    expect(timerText(p, 0, 61_500)).toBe('03:58');
    expect(timerText(p, 0, 999_999)).toBe('00:00');
    expect(timerText({ ...p, mode: 'stopwatch' }, 0, 3_725_000)).toBe('1:02:05');
    expect(timerText({ ...p, mode: 'clock' }, 0, new Date(2026, 0, 1, 9, 5, 7).getTime())).toBe('09:05:07');
  });
});
