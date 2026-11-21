/**
 * In-app replacement for window.prompt(): Electron does not implement prompt() (it returns nothing), so every
 * "type a name" step that used it silently did nothing in the desktop app (Save workspace, drawing templates …).
 * Resolves to the text (trimmed only by the caller), or null when cancelled — the same contract as prompt().
 */
export function askText(title: string, value = '', opts: { okLabel?: string; placeholder?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.style.cssText = 'position:fixed;inset:0;z-index:5000;background:rgba(0,0,0,.45);display:grid;place-items:center';
    const box = document.createElement('form');
    box.style.cssText =
      "background:#111824;border:1px solid #2f3b50;border-radius:10px;padding:14px 16px;width:min(380px,calc(100vw - 32px));color:#f1e6d6;font:13px 'Segoe UI',system-ui,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.6)";
    const label = document.createElement('div');
    label.textContent = title;
    label.style.cssText = 'margin-bottom:8px;line-height:1.35';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.placeholder = opts.placeholder ?? '';
    input.style.cssText = 'width:100%;box-sizing:border-box;height:30px;background:#0b1018;border:1px solid #2f3b50;color:#f1e6d6;border-radius:6px;padding:0 8px;font:inherit';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:6px;margin-top:12px';
    const btn = (text: string, primary: boolean, type: 'submit' | 'button') => {
      const b = document.createElement('button');
      b.type = type;
      b.textContent = text;
      b.style.cssText = `height:28px;padding:0 14px;border-radius:6px;cursor:pointer;font:inherit;color:#f1e6d6;border:1px solid ${primary ? '#42a5f5' : '#2f3b50'};background:${primary ? '#1e4f8a' : '#1b2433'}`;
      return b;
    };
    const cancel = btn('Cancel', false, 'button');
    const ok = btn(opts.okLabel ?? 'OK', true, 'submit');
    row.append(cancel, ok);
    box.append(label, input, row);
    back.append(box);
    document.body.append(back);
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      back.remove();
      resolve(v);
    };
    box.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(input.value);
    });
    cancel.addEventListener('click', () => finish(null));
    back.addEventListener('pointerdown', (e) => {
      if (e.target === back) finish(null);
    });
    // Keys stay inside the dialog (no chart shortcuts while typing).
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') finish(null);
    });
    input.focus();
    input.select();
  });
}
