// Runs inside the F&O page. Returns the visible controls as a numbered list.
// Kept as a string so it can be injected as-is.
export const SNAPSHOT_SRC = String.raw`function poSnapshot() {
  const MAX = 160;
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim().slice(0, 90);

  document.querySelectorAll('[data-po-id]').forEach((n) => n.removeAttribute('data-po-id'));

  const dialogs = Array.from(
    document.querySelectorAll('[role="dialog"], .dialog-container, .dialog-popup, .flyout-container'),
  ).filter(vis);
  const root = dialogs.length ? dialogs[dialogs.length - 1] : document.body;

  const SEL = [
    'button', 'a[href]', 'input:not([type="hidden"])', 'select', 'textarea',
    '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="option"]',
    '[role="checkbox"]', '[role="combobox"]', '[role="row"]',
    '[data-dyn-role="Button"]', '[data-dyn-role="CommandButton"]', '[data-dyn-role="MenuItemButton"]',
    '[data-dyn-role="DropDialogButton"]', '[data-dyn-role="TabPage"]', '[data-dyn-role="Tab"]',
  ].join(',');

  const nameOf = (el) => {
    if (el.getAttribute('role') === 'row') return clean(el.innerText);
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (el.labels && el.labels[0]) return clean(el.labels[0].innerText);
    const ctl = el.closest('[data-dyn-controlname]');
    const lbl = ctl && ctl.querySelector('label, .dyn-label-wrapper, .dyn-label');
    if (lbl && lbl.innerText) return clean(lbl.innerText);
    if (el.title) return clean(el.title);
    const txt = clean(el.innerText);
    if (txt) return txt;
    if (el.placeholder) return clean(el.placeholder);
    return ctl ? clean(ctl.getAttribute('data-dyn-controlname')) : '';
  };

  const all = Array.from(root.querySelectorAll(SEL)).filter(vis);
  const nodes = all.slice(0, MAX);
  const elements = nodes.map((el, i) => {
    const id = i + 1;
    const tag = el.tagName.toLowerCase();
    const ctl = el.closest('[data-dyn-controlname]');
    const item = {
      id,
      role: el.getAttribute('role') || (ctl && ctl.getAttribute('data-dyn-role')) || (tag === 'input' ? el.type || 'text' : tag),
      name: nameOf(el),
      tag,
    };
    if (ctl) item.control = ctl.getAttribute('data-dyn-controlname');
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.type === 'checkbox' || el.type === 'radio') item.checked = el.checked;
      else item.value = clean(el.value);
    }
    if (el.getAttribute('aria-checked') !== null) item.checked = el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    el.setAttribute('data-po-id', String(id));
    return item;
  });

  const messages = [];
  document
    .querySelectorAll('[role="alert"], [class*="messageBar"], [class*="message-bar"], [class*="infolog"]')
    .forEach((n) => {
      if (!vis(n)) return;
      const t = clean(n.innerText);
      if (t && !messages.includes(t) && messages.length < 5) messages.push(t);
    });

  return {
    url: location.href.slice(0, 300),
    title: clean(document.title),
    dialog: dialogs.length > 0,
    messages,
    elements,
    truncated: all.length > MAX,
  };
}`;
