import { state, pageSizeFor } from './state';

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastRemaining = 0;
let toastDeadline = 0;
let toastBound = false;

function hideToast(t: HTMLElement) {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  toastRemaining = 0;
  t.className = '';
}

function scheduleToastHide(t: HTMLElement, ms: number) {
  if (toastTimer) clearTimeout(toastTimer);
  toastRemaining = ms;
  toastDeadline = Date.now() + ms;
  toastTimer = setTimeout(() => hideToast(t), ms);
}

export function showToast(msg: unknown, type: unknown) {
  const t = document.getElementById('toast')!;
  if (!t) return;
  const text = String(msg);
  t.textContent = text;
  t.className = 'show ' + (type === 'error' ? 'error' : 'ok');
  t.title = '点击关闭';
  if (!toastBound) {
    toastBound = true;
    t.addEventListener('mouseenter', () => {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
        toastRemaining = Math.max(0, toastDeadline - Date.now());
      }
    });
    t.addEventListener('mouseleave', () => {
      if (!t.classList.contains('show')) return;
      if (toastRemaining > 0) scheduleToastHide(t, toastRemaining);
    });
    t.addEventListener('click', () => hideToast(t));
  }
  const base = type === 'error' ? 5000 : 3000;
  const ms = Math.min(30000, Math.max(base, text.length * 150));
  scheduleToastHide(t, ms);
}

export function pager(id: string, total: number, page: number, onChange: (p: number) => void, size: number | null = null, sizeKey: string | null = null) {
  const ps = sizeKey ? pageSizeFor(sizeKey) : (size || state.PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / ps));
  const safePage = Math.max(1, Math.min(Math.max(1, Number(page) || 1), pages));
  const el = document.getElementById(id);
  if (!el) return;
  let html = '第 ' + safePage + ' / ' + pages + ' 页 ';
  if (pages > 1) {
    html += '<button data-p="first"' + (safePage <= 1 ? ' disabled' : '') + '>首页</button> <button data-p="prev"' + (safePage <= 1 ? ' disabled' : '') + '>上一页</button> ';
    html += '<button data-p="next"' + (safePage >= pages ? ' disabled' : '') + '>下一页</button> <button data-p="last"' + (safePage >= pages ? ' disabled' : '') + '>尾页</button> ';
  }
  if (pages > 1) {
    html += '<span class="pager-jump">跳转到 <input type="text" inputmode="numeric" value="' + safePage + '" data-jump="1"/> <button data-p="jump">前往</button></span>';
    if (sizeKey) {
      html += ' 每页 <select data-pagesize="1">' + [10, 20, 50, 100].map(v => '<option value="' + v + '"' + (v === ps ? ' selected' : '') + '>' + v + '</option>').join('') + '</select>';
    }
  }
  el.innerHTML = html;
  el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    if ((b as HTMLButtonElement).disabled) return;
    const p = b.dataset.p;
    if (p === 'first') onChange(1);
    else if (p === 'last') onChange(pages);
    else if (p === 'prev') onChange(Math.max(1, safePage - 1));
    else if (p === 'next') onChange(Math.min(pages, safePage + 1));
    else if (p === 'jump') {
      const inp = el.querySelector('input[data-jump]');
      let v = parseInt(String(inp && (inp as HTMLInputElement).value), 10);
      if (!Number.isFinite(v)) v = safePage;
      v = Math.max(1, Math.min(pages, v));
      onChange(v);
    }
  }));
  const sizeSel = el.querySelector('select[data-pagesize]');
  if (sizeSel) sizeSel.addEventListener('change', () => { state.pageSizes[sizeKey as string] = parseInt((sizeSel as HTMLSelectElement).value, 10) || 10; onChange(1); });
  const inp = el.querySelector('input[data-jump]');
  if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const btn = el.querySelector('button[data-p="jump"]'); if (btn) btn.click(); } });
}
