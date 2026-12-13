// Plain HTTP on a LAN usually has no Async Clipboard API. Keep the fallback
// synchronous with the click, and inside the modal (the rest of the page is inert).
function copySelection(panel, text) {
  const doc = panel.ownerDocument;
  if (typeof doc.execCommand !== 'function') return false;
  const previous = doc.activeElement;
  const field = doc.createElement('textarea');
  field.className = 'token-copy-buffer';
  field.tabIndex = -1;
  field.readOnly = true;
  field.value = text;
  try {
    panel.append(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    field.value = '';
    field.remove();
    previous?.focus({ preventScroll: true });
  }
}

export async function copyToken({ panel, input, nativeCopy, browser = window }) {
  const text = input.value;
  if (!text || panel.hidden) return false;
  if (nativeCopy) {
    try { if (await nativeCopy(text) === 'copied') return true; }
    catch { /* Older apps can still use the web fallback. */ }
  }
  if (panel.hidden || input.value !== text) return false;
  if (browser.isSecureContext) {
    try {
      if (browser.navigator.clipboard?.writeText) {
        await browser.navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* A site permission or WebView policy may deny writeText. */ }
  }
  return !panel.hidden && input.value === text && copySelection(panel, text);
}

export function setupTokenPanel({ panel, dialog, icon, nativeCopy }) {
  const input = panel.querySelector('#new-token');
  const toggle = panel.querySelector('#toggle-token');
  const copy = panel.querySelector('#copy-token');
  const status = panel.querySelector('#token-copy-status');
  let currentId;
  function reveal(visible) {
    input.type = visible ? 'text' : 'password';
    toggle.title = visible ? '隐藏令牌' : '显示令牌';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.innerHTML = icon(visible ? 'eyeOff' : 'eye');
    status.textContent = '';
  }
  function clear() {
    currentId = null;
    input.value = '';
    panel.hidden = true;
    reveal(false);
  }
  function show(text, id) {
    clear();
    if (!dialog.open || !text) return;
    currentId = id;
    input.value = text;
    copy.disabled = false;
    panel.hidden = false;
  }
  toggle.addEventListener('click', () => reveal(input.type === 'password'));
  panel.querySelector('#select-token').addEventListener('click', () => {
    reveal(true);
    input.focus({ preventScroll: true });
    input.select();
    input.setSelectionRange(0, input.value.length);
    status.textContent = '已全选，按 Ctrl+C（Mac 用 ⌘C）或长按选择“复制”。';
  });
  copy.addEventListener('click', async () => {
    if (!input.value || copy.disabled) return;
    const id = currentId;
    copy.disabled = true;
    try {
      const copied = await copyToken({ panel, input, nativeCopy });
      if (id !== currentId) return;
      if (copied) reveal(false);
      status.textContent = copied ? '令牌已复制，请妥善保管。' : '自动复制未成功，请点“显示并全选”后手动复制。';
    } finally { copy.disabled = false; }
  });
  panel.querySelector('#hide-token').addEventListener('click', clear);
  dialog.addEventListener('close', clear);
  window.addEventListener('pagehide', clear);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !panel.hidden) reveal(false);
  });
  clear();
  return { show, clear, mask: () => reveal(false), revoked: id => { if (id === currentId) clear(); } };
}
