// 解析下载响应头中的文件名：优先 RFC 5987 filename*，兼容普通 filename= 与引号内转义。
export function parseContentDispositionFilename(header: string | null | undefined, fallback: string): string {
  const value = String(header || '');
  const safeFallback = sanitizeDownloadName(fallback) || 'artifact';
  const extended = value.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|UTF8'')([^;]+)/i);
  if (extended && extended[1]) {
    const raw = extended[1].trim().replace(/^"(.*)"$/, '$1');
    try {
      const decoded = sanitizeDownloadName(decodeURIComponent(raw));
      if (decoded) return decoded;
    } catch {
      // 编码异常时继续尝试普通 filename=。
    }
  }
  const quoted = value.match(/(?:^|;)\s*filename\s*=\s*"((?:\\.|[^"])*)"/i);
  if (quoted && quoted[1] !== undefined) {
    const decoded = sanitizeDownloadName(quoted[1].replace(/\\(.)/g, '$1'));
    if (decoded) return decoded;
  }
  const plain = value.match(/(?:^|;)\s*filename\s*=\s*([^;]+)/i);
  if (plain && plain[1]) {
    const decoded = sanitizeDownloadName(plain[1].trim().replace(/^"(.*)"$/, '$1'));
    if (decoded) return decoded;
  }
  return safeFallback;
}

function sanitizeDownloadName(value: string): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
}
