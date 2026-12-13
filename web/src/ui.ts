import { state, pageSizeFor } from './state';

export function showToast(msg: unknown, type: unknown) {
  const t = document.getElementById('toast')!;
  if (!t) return;
  t.textContent = String(msg);
  t.className = 'show ' + (type === 'error' ? 'error' : 'ok');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 3000);
}

export function pager(id: string, total: number, page: number, onChange: (p: number) => void, size: number | null = null, sizeKey: string | null = null) {
  const ps = sizeKey ? pageSizeFor(sizeKey) : (size || state.PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / ps));
  const el = document.getElementById(id);
  if (!el) return;
  let html = '第 ' + page + '/' + pages + ' 页 ';
  if (pages > 1) {
    html += '<button data-p="first"' + (page <= 1 ? ' disabled' : '') + '>首页</button> <button data-p="prev"' + (page <= 1 ? ' disabled' : '') + '>上一页</button> ';
    html += '<button data-p="next"' + (page >= pages ? ' disabled' : '') + '>下一页</button> <button data-p="last"' + (page >= pages ? ' disabled' : '') + '>尾页</button> ';
  }
  if (pages > 1) {
    html += '<span class="pager-jump">跳转到 <input type="text" inputmode="numeric" value="' + page + '" data-jump="1"/> <button data-p="jump">GO</button></span>';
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
    else if (p === 'prev') onChange(Math.max(1, page - 1));
    else if (p === 'next') onChange(Math.min(pages, page + 1));
    else if (p === 'jump') {
      const inp = el.querySelector('input[data-jump]');
      let v = parseInt(String(inp && (inp as HTMLInputElement).value), 10);
      if (!Number.isFinite(v)) v = page;
      v = Math.max(1, Math.min(pages, v));
      onChange(v);
    }
  }));
  const sizeSel = el.querySelector('select[data-pagesize]');
  if (sizeSel) sizeSel.addEventListener('change', () => { state.pageSizes[sizeKey as string] = parseInt((sizeSel as HTMLSelectElement).value, 10) || 10; onChange(1); });
  const inp = el.querySelector('input[data-jump]');
  if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const btn = el.querySelector('button[data-p="jump"]'); if (btn) btn.click(); } });
}
