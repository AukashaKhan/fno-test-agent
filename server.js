// FNO Test Agent: a local website with a live view of Dynamics 365 F&O, a chat
// that asks Claude to run a test in that view, and a written test case at the end.
// Nothing typed in the settings panel is written to disk or logged.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { SNAPSHOT_SRC } from './snapshot.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);
const ANTHROPIC_BASE = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const HEADLESS = process.env.HEADLESS !== 'false';
const VIEW = { width: 1280, height: 800 };
const MAX_STEPS = Number(process.env.MAX_AGENT_STEPS || 60);

// Hosted mode (HOSTED=1): the site runs on a server for several people at once.
// Each visitor gets a private session, an access code is required, and the web view
// may only open Dynamics addresses.
const HOSTED = process.env.HOSTED === '1';
const MAX_BROWSERS = Number(process.env.MAX_BROWSERS || (HOSTED ? 2 : 5));
const IDLE_MINUTES = Number(process.env.IDLE_MINUTES || 30);
const ALLOWED_D365_HOSTS = (process.env.ALLOWED_D365_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
let ACCESS_CODE = process.env.ACCESS_CODE || '';
if (HOSTED && !ACCESS_CODE) {
  ACCESS_CODE = crypto.randomBytes(9).toString('base64url');
  console.log(`No ACCESS_CODE was set, so one was generated for this run: ${ACCESS_CODE}`);
}
const d365HostOk = (hostname) => !HOSTED || hostname.endsWith('.dynamics.com') || ALLOWED_D365_HOSTS.includes(hostname);

const SIGNIN_SUFFIXES = [
  'dynamics.com', 'microsoftonline.com', 'microsoftonline-p.com', 'microsoft.com', 'live.com',
  'msauth.net', 'msftauth.net', 'office.com', 'windows.net',
  ...(process.env.EXTRA_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
];

// ------------------------------------------------------------------ state

// One private state per visitor (browser cookie). `S` always means "the current visitor's state".
const sessions = new Map();
const als = new AsyncLocalStorage();
function newSession() {
  return {
    id: crypto.randomBytes(24).toString('hex'), authed: false, loginFails: 0, lastSeen: Date.now(),
    browser: null, context: null, page: null,
    d365Origin: '', d365Host: '',
    busy: false, stop: false,
    messages: [],            // conversation with Claude
    events: [], listeners: new Set(),
    pending: new Map(),      // approval id -> resolve(boolean)
    elements: new Map(),     // control number -> {name, control, ...} from the latest page state
    testCase: null, testCaseFile: '',
    recording: [], lastMessages: [],   // successful web view actions, for the Playwright script
    mcp: null,               // { url, token, sessionId, tools: [] }
    note: '',
  };
}
const S = new Proxy({}, {
  get: (_t, k) => als.getStore()[k],
  set: (_t, k, v) => { als.getStore()[k] = v; return true; },
});

function emit(type, data) {
  const ev = { seq: S.events.length + 1, type, data };
  S.events.push(ev);
  for (const res of S.listeners) writeEvent(res, ev);
}
function writeEvent(res, ev) {
  res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
}
const short = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 300);

// ---------------------------------------------------------------- browser

async function launchBrowser() {
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    ({ chromium } = await import('playwright')); // fallback if the full package is installed instead
  }
  const attempts = [];
  if (process.env.BROWSER_PATH) attempts.push({ executablePath: process.env.BROWSER_PATH });
  attempts.push({ channel: 'msedge' }, { channel: 'chrome' }, {});
  let last;
  for (const opt of attempts) {
    try {
      return await chromium.launch({ headless: HEADLESS, args: process.env.NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions'] : [], ...opt });
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Could not start Edge or Chrome. Install one of them, or set BROWSER_PATH. (${short(last)})`);
}

function hostAllowed(hostname, s) {
  if (hostname === s.d365Host) return true;
  return SIGNIN_SUFFIXES.some((s) => hostname === s || hostname.endsWith('.' + s));
}

async function startBrowser({ d365Url, username, password }) {
  let url;
  try {
    url = new URL(String(d365Url).trim());
  } catch {
    throw new Error('Enter your D365 address, for example https://yourenv.sandbox.operations.dynamics.com');
  }
  const local = !HOSTED && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !local) throw new Error('The D365 address must start with https://');
  if (!d365HostOk(url.hostname)) throw new Error('Only Dynamics 365 addresses (ending in .dynamics.com) can be opened here.');
  await stopBrowser();
  const s = als.getStore();
  if ([...sessions.values()].filter((x) => x.browser && x !== s).length >= MAX_BROWSERS) {
    throw new Error('All web views are in use by other people right now. Try again in a few minutes.');
  }
  S.d365Origin = url.origin;
  S.d365Host = url.hostname;
  S.browser = await launchBrowser();
  const launched = S.browser;
  launched.on('disconnected', () => { if (s.browser === launched) s.browser = s.context = s.page = null; });
  S.context = await S.browser.newContext({ viewport: VIEW, locale: 'en-US', acceptDownloads: false });
  // The view can only go to D365 and Microsoft sign-in pages.
  await S.context.route('**/*', (route) => {
    const req = route.request();
    if (req.isNavigationRequest()) {
      let host = '';
      try { host = new URL(req.url()).hostname; } catch { /* abort below */ }
      if (!host || !hostAllowed(host, s)) return route.abort();
    }
    return route.continue();
  });
  S.page = await S.context.newPage();
  S.note = '';
  S.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    .then(() => (username && password ? autoSignIn(S.page, String(username), String(password)) : null))
    .catch((e) => { s.note = `Could not open D365: ${short(e)}`; });
}

/** Fills the Microsoft sign-in page. The password is used once here and not kept. */
async function autoSignIn(page, username, password) {
  try {
    const email = page.locator('input[type="email"], input[name="loginfmt"]').first();
    await email.waitFor({ state: 'visible', timeout: 20_000 });
    await email.fill(username);
    await page.keyboard.press('Enter');
    const pw = page.locator('input[type="password"], input[name="passwd"]').first();
    await pw.waitFor({ state: 'visible', timeout: 20_000 });
    await pw.fill(password);
    await page.keyboard.press('Enter');
    const stay = page.getByText('Stay signed in?').first();
    await stay.waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#idSIButton9').first().click({ timeout: 5000 });
  } catch {
    if (!onD365()) S.note = 'Automatic sign-in did not finish (for example a verification prompt). Finish it in the web view: click a field and type.';
  }
}

async function stopBrowser() {
  const b = S.browser;
  S.browser = S.context = S.page = null;
  await b?.close().catch(() => {});
}

function onD365() {
  try { return !!S.page && new URL(S.page.url()).hostname === S.d365Host; } catch { return false; }
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(600);
}
const snapshot = (page) => page.evaluate(`(${SNAPSHOT_SRC})()`);

async function control(page, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) throw new Error('Invalid control number.');
  const loc = page.locator(`[data-po-id="${n}"]`);
  if ((await loc.count()) === 0) throw new Error(`Control ${n} no longer exists. Read the page state again.`);
  return loc.first();
}

async function browserAction(name, a) {
  if (!S.page) throw new Error('The web view is not started. Press "Open D365" on the left.');
  if (!onD365()) throw new Error('The web view is not on D365 yet (probably the sign-in page). Sign in first.');
  const page = S.page;
  try {
    switch (name) {
      case 'd365_open_page': {
        if (!/^[A-Za-z0-9_]{1,80}$/.test(String(a.menu_item || ''))) throw new Error('Invalid menu_item.');
        const q = new URLSearchParams();
        if (a.company) {
          if (!/^[A-Za-z0-9]{1,10}$/.test(String(a.company))) throw new Error('Invalid company.');
          q.set('cmp', a.company);
        }
        q.set('mi', a.menu_item);
        await page.goto(`${S.d365Origin}/?${q}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await settle(page);
        let snap = await snapshot(page);
        for (let i = 0; i < 3 && (snap.elements?.length ?? 0) < 5; i++) {
          await page.waitForTimeout(1500);
          snap = await snapshot(page);
        }
        return snap;
      }
      case 'd365_snapshot':
        return await snapshot(page);
      case 'd365_click':
        await (await control(page, a.id)).click({ timeout: 5000 });
        break;
      case 'd365_set_value': {
        const loc = await control(page, a.id);
        const info = await loc.evaluate((el) => ({ tag: el.tagName, type: el.type || '', ro: !!(el.readOnly || el.disabled) }));
        if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(info.tag)) throw new Error(`Control ${a.id} is not a text field. Use click instead.`);
        if (info.type === 'checkbox' || info.type === 'radio') throw new Error('Use click for checkboxes and radio buttons.');
        if (info.ro) throw new Error(`Control ${a.id} is read-only or disabled.`);
        const value = String(a.value ?? '').slice(0, 500);
        if (info.tag === 'SELECT') {
          await loc.selectOption({ label: value }, { timeout: 5000 }).catch(() => loc.selectOption(value, { timeout: 5000 }));
        } else {
          await loc.click({ timeout: 5000 });
          await page.keyboard.press('Control+A');
          await page.keyboard.type(value, { delay: 20 }); // real keystrokes, so lookups and validation react
        }
        if (a.commit !== false) await page.keyboard.press('Tab');
        break;
      }
      case 'd365_press_key': {
        if (!['Tab', 'Enter', 'Escape', 'ArrowDown', 'ArrowUp'].includes(a.key)) throw new Error('Unsupported key.');
        if (a.id !== undefined && a.id !== null) await (await control(page, a.id)).focus({ timeout: 5000 });
        await page.keyboard.press(a.key);
        break;
      }
      case 'd365_wait':
        await page.waitForTimeout(Math.min(Math.max(Number(a.ms) || 1000, 200), 8000));
        break;
      default:
        throw new Error(`Unknown action ${name}`);
    }
    await settle(page);
    return await snapshot(page);
  } catch (e) {
    throw new Error(short(e));
  }
}

function formatSnapshot(snap) {
  if (!snap) return '(no page state)';
  const els = Array.isArray(snap.elements) ? snap.elements : [];
  S.elements = new Map(els.map((e) => [e.id, e]));
  const lines = [`URL: ${snap.url}`, `Title: ${snap.title}`];
  if (snap.messages?.length) lines.push(`Messages: ${snap.messages.join(' | ')}`);
  if (snap.dialog) lines.push('A dialog is open; only its controls are listed.');
  for (const e of els) {
    let line = `[${e.id}] ${e.role}${e.disabled ? ' (disabled)' : ''} "${e.name}"`;
    if (e.control) line += ` <${e.control}>`;
    if (e.value !== undefined && e.value !== '') line += ` = "${e.value}"`;
    if (e.checked !== undefined) line += ` checked=${e.checked}`;
    lines.push(line);
  }
  if (snap.truncated) lines.push('(list truncated)');
  return lines.join('\n').slice(0, 12_000);
}

// -------------------------------------------------------------------- MCP
// Minimal MCP client (streamable HTTP) for the D365 ERP MCP server.

async function mcpRpc(method, params, isNotification = false) {
  const m = S.mcp;
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
  if (!isNotification) body.id = crypto.randomUUID();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${m.token}`,
  };
  if (m.sessionId) headers['Mcp-Session-Id'] = m.sessionId;
  if (m.protocol) headers['MCP-Protocol-Version'] = m.protocol;
  const res = await fetch(m.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) m.sessionId = sid;
  if (isNotification) return null;
  if (!res.ok) throw new Error(`MCP server answered ${res.status} ${res.statusText}`);
  const text = await res.text();
  let msg;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try {
        const j = JSON.parse(line.slice(5));
        if (j.id === body.id) msg = j;
      } catch { /* not JSON */ }
    }
  } else {
    msg = JSON.parse(text);
  }
  if (!msg) throw new Error('MCP server sent no answer.');
  if (msg.error) throw new Error(`MCP error: ${msg.error.message}`);
  return msg.result;
}

async function connectMcp(url, token) {
  S.mcp = { url, token, sessionId: '', protocol: '', tools: [] };
  try {
    const init = await mcpRpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fno-test-agent', version: '0.1.0' },
    });
    S.mcp.protocol = init?.protocolVersion || '2025-06-18';
    await mcpRpc('notifications/initialized', undefined, true);
    const listed = await mcpRpc('tools/list', {});
    S.mcp.tools = (listed?.tools || []).filter((t) => /^[A-Za-z0-9_-]{1,64}$/.test(t.name) && !t.name.startsWith('d365_') && t.name !== 'write_test_case');
    emit('mcp', { connected: true, tools: S.mcp.tools.length });
  } catch (e) {
    S.mcp = null;
    emit('mcp', { connected: false, error: short(e) });
    throw e;
  }
}

/** Microsoft sign-in by device code: no password or secret passes through this app. */
async function startDeviceCode({ tenantId, clientId, mcpUrl, scope }) {
  if (!/^[A-Za-z0-9.-]{1,80}$/.test(tenantId || '') || !/^[A-Za-z0-9-]{1,80}$/.test(clientId || '')) {
    throw new Error('Enter the Entra tenant ID and the application (client) ID.');
  }
  const base = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0`;
  const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
  const dc = await (await fetch(`${base}/devicecode`, form({ client_id: clientId, scope }))).json();
  if (!dc.device_code) throw new Error(dc.error_description?.split('\n')[0] || 'Microsoft did not return a sign-in code.');
  (async () => {
    const deadline = Date.now() + (dc.expires_in || 900) * 1000;
    let wait = (dc.interval || 5) * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, wait));
      const t = await (await fetch(`${base}/token`, form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: dc.device_code,
      }))).json().catch(() => ({}));
      if (t.access_token) return connectMcp(mcpUrl, t.access_token).catch(() => {});
      if (t.error === 'slow_down') wait += 5000;
      else if (t.error !== 'authorization_pending') return emit('mcp', { connected: false, error: t.error_description?.split('\n')[0] || 'Sign-in failed.' });
    }
    emit('mcp', { connected: false, error: 'The sign-in code expired.' });
  })();
  return { userCode: dc.user_code, verificationUri: dc.verification_uri };
}

// ------------------------------------------------------------------ agent

const SYSTEM = `You are a QA engineer for Microsoft Dynamics 365 Finance and Operations. The user asks for a test case (for example "purchase order end to end"). You run it in the F&O web view they are watching, then write the test case from what actually happened.

How to work in the web view (d365_* tools):
- You see each page as a numbered list of controls. Numbers change after every action, so always use the numbers from the latest result.
- Open pages by menu item name with d365_open_page (for example PurchTableListPage for all purchase orders, VendTableListPage for vendors, EcoResProductListPage for released products). Use menus only as a last resort.
- After typing into a lookup field (vendor, item, site, warehouse), check the page for errors or a changed value. Read the "Messages" line after every action.
- Clicks that save, confirm, post or submit are shown to the user for approval first. Never delete anything.
- When the run is finished, a Playwright TypeScript script is generated automatically from the actions that worked, so do not write that code yourself.
- Use test data the user gave. If they gave none, look up an existing vendor and item in the system and say which you used. Never invent record IDs.
- If you are blocked (no access, an error you cannot fix, missing data), stop and say so.

If D365 MCP tools are listed (names not starting with d365_), prefer them for looking up and checking data (for example verifying the purchase order exists after creating it), and use the web view for the steps the user wants to watch.

Finish by calling write_test_case exactly once: numbered steps with the action, the test data, the expected result, the actual result you observed, and Pass / Fail / Not run for each. Do not mark a step Pass unless the page or a tool result showed it. If the user only wants the document and not a run, write it with every step "Not run". After write_test_case, reply with two or three sentences: the overall result and any document numbers created.`;

const BROWSER_TOOLS = [
  { name: 'd365_open_page', description: 'Open an F&O page in the web view by menu item name (the "mi" URL parameter), optionally in a legal entity. Returns the page state.',
    input_schema: { type: 'object', properties: { menu_item: { type: 'string' }, company: { type: 'string', description: 'Legal entity, e.g. usmf' } }, required: ['menu_item'] } },
  { name: 'd365_snapshot', description: 'Read the current page state (numbered controls) without doing anything.', input_schema: { type: 'object', properties: {} } },
  { name: 'd365_click', description: 'Click a control by its number from the latest page state. Returns the new page state.',
    input_schema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } },
  { name: 'd365_set_value', description: 'Type a value into an input, combo box or text area by control number. With commit true (default) Tab is pressed afterwards so F&O validates it.',
    input_schema: { type: 'object', properties: { id: { type: 'integer' }, value: { type: 'string' }, commit: { type: 'boolean' } }, required: ['id', 'value'] } },
  { name: 'd365_press_key', description: 'Press a key on a control, or on the focused element if id is omitted.',
    input_schema: { type: 'object', properties: { key: { type: 'string', enum: ['Tab', 'Enter', 'Escape', 'ArrowDown', 'ArrowUp'] }, id: { type: 'integer' } }, required: ['key'] } },
  { name: 'd365_wait', description: 'Wait for the page to finish loading (200 to 8000 ms), then return the page state.',
    input_schema: { type: 'object', properties: { ms: { type: 'integer' } }, required: ['ms'] } },
];

const TEST_CASE_TOOL = {
  name: 'write_test_case',
  description: 'Write the final test case document for the user.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      objective: { type: 'string' },
      preconditions: { type: 'array', items: { type: 'string' } },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            n: { type: 'integer' }, action: { type: 'string' }, test_data: { type: 'string' },
            expected: { type: 'string' }, actual: { type: 'string' },
            status: { type: 'string', enum: ['Pass', 'Fail', 'Not run'] },
          },
          required: ['n', 'action', 'expected', 'status'],
        },
      },
      overall_result: { type: 'string', enum: ['Pass', 'Fail', 'Not run'] },
      notes: { type: 'string' },
    },
    required: ['title', 'objective', 'steps', 'overall_result'],
  },
};

const COMMIT_RE = /\b(save|confirm|confirmation|post|submit|approve|reject|send|generate|ok|yes|invoice|receive|receipt|update|release|finali[sz]e|complete|cancel|workflow|apply)\b/i;
const DELETE_RE = /\b(delete|remove)\b/i;
const MCP_READ_RE = /^(data_find|data_get|form_find|form_open|form_filter|form_select|form_sort|form_close|api_find)/;

function label(el) {
  if (!el) return '(unknown control)';
  const control = (el.control || '').replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return `${el.name} ${control}`.trim();
}

function describe(name, a) {
  const el = S.elements.get(Number(a.id));
  switch (name) {
    case 'd365_open_page': return `Open page ${a.menu_item}${a.company ? ` in ${a.company}` : ''}`;
    case 'd365_snapshot': return 'Read the page';
    case 'd365_click': return `Click "${el?.name ?? '?'}"`;
    case 'd365_set_value': return `Type "${a.value}" into "${el?.name ?? '?'}"`;
    case 'd365_press_key': return `Press ${a.key}`;
    case 'd365_wait': return `Wait ${a.ms} ms`;
    default: return `MCP: ${name}`;
  }
}

function askApproval(id, text, detail) {
  emit('approval_required', { id, text, detail });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { S.pending.delete(id); resolve(false); }, 10 * 60_000);
    S.pending.set(id, (ok) => { clearTimeout(timer); S.pending.delete(id); emit('approval_result', { id, approved: ok }); resolve(ok); });
  });
}

// ---------------------------------------------------- Playwright script
// Built from the actions that actually succeeded in the web view, not written by the model.

function locatorFor(el) {
  const q = (s) => JSON.stringify(String(s ?? ''));
  if (!el) return null;
  const field = ['input', 'textarea', 'select'].includes(el.tag);
  if (el.control) return `page.locator(${q(`[data-dyn-controlname="${el.control}"]${field ? ` ${el.tag}` : ''}`)}).first()`;
  if (field && el.role !== 'checkbox' && el.role !== 'radio') return `page.getByLabel(${q(el.name)}, { exact: true })`;
  const roles = { button: 'button', a: 'link', tab: 'tab', menuitem: 'menuitem', option: 'option', checkbox: 'checkbox', radio: 'radio', combobox: 'combobox', row: 'row' };
  const role = roles[el.role] || roles[el.tag];
  if (role === 'row') return `page.getByRole('row', { name: ${q(el.name)} }).first()`;
  if (role) return `page.getByRole('${role}', { name: ${q(el.name)}, exact: true })`;
  return `page.getByText(${q(el.name)}, { exact: true }).first()`;
}

function messagePattern(msg) {
  // Document numbers change on every run, so digits become \d+.
  return '/' + String(msg).slice(0, 120).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&').replace(/\d+/g, '\\d+') + '/';
}

function playwrightScript(title) {
  const q = (s) => JSON.stringify(String(s ?? ''));
  const body = [];
  let n = 0;
  for (const r of S.recording) {
    const a = r.args;
    const loc = locatorFor(r.el);
    const lines = [];
    if (r.tool === 'd365_open_page') {
      const p = new URLSearchParams(); if (a.company) p.set('cmp', a.company); p.set('mi', a.menu_item);
      lines.push('await page.goto(`${BASE}/?' + p.toString() + '`);');
    } else if (r.tool === 'd365_click' && loc) lines.push(`await ${loc}.click();`);
    else if (r.tool === 'd365_set_value' && loc) {
      if (r.el.tag === 'select') lines.push(`await ${loc}.selectOption({ label: ${q(a.value)} });`);
      else lines.push(`await ${loc}.click();`, `await ${loc}.fill(${q(a.value)});`);
      if (a.commit !== false) lines.push(`await page.keyboard.press('Tab');`);
    } else if (r.tool === 'd365_press_key') {
      if (loc) lines.push(`await ${loc}.focus();`);
      lines.push(`await page.keyboard.press(${q(a.key)});`);
    } else if (r.tool === 'd365_wait') lines.push(`await page.waitForTimeout(${Math.round(Number(a.ms) || 1000)});`);
    if (!lines.length) continue;
    body.push(`  // ${++n}. ${r.text.replace(/\s+/g, ' ')}`, ...lines.map((l) => '  ' + l));
    for (const m of r.newMessages) body.push(`  await expect(page.getByText(${messagePattern(m)}).first()).toBeVisible();`);
    body.push('');
  }
  return `import { test, expect, type Page } from '@playwright/test';

// Generated by FNO Test Agent from a recorded run on ${new Date().toISOString().slice(0, 10)}.
// Run it with:  npx playwright test
// Set these environment variables first: D365_URL, and D365_USER / D365_PASSWORD if sign-in is needed.
const BASE = (process.env.D365_URL ?? ${q(S.d365Origin)}).replace(/\\/+$/, '');

async function signIn(page: Page) {
  const user = process.env.D365_USER, password = process.env.D365_PASSWORD;
  if (!user || !password) return;
  const email = page.locator('input[type="email"], input[name="loginfmt"]').first();
  if (!(await email.isVisible({ timeout: 15_000 }).catch(() => false))) return;
  await email.fill(user);
  await page.keyboard.press('Enter');
  const pw = page.locator('input[type="password"], input[name="passwd"]').first();
  await pw.waitFor({ state: 'visible' });
  await pw.fill(password);
  await page.keyboard.press('Enter');
  const stay = page.getByText('Stay signed in?').first();
  if (await stay.isVisible({ timeout: 15_000 }).catch(() => false)) await page.locator('#idSIButton9').first().click();
}

test(${q(title || 'F&O test')}, async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(BASE);
  await signIn(page);

${body.join('\n').replace(/\n+$/, '')}
});
`;
}

function testCaseMarkdown(tc) {
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const out = [`# ${tc.title}`, '', `**Objective:** ${tc.objective}`, `**Overall result:** ${tc.overall_result}`, `**Run on:** ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  if (tc.preconditions?.length) out.push('## Preconditions', '', ...tc.preconditions.map((p) => `- ${p}`), '');
  out.push('## Steps', '', '| # | Action | Test data | Expected result | Actual result | Status |', '|---|---|---|---|---|---|');
  for (const s of tc.steps) out.push(`| ${s.n} | ${cell(s.action)} | ${cell(s.test_data)} | ${cell(s.expected)} | ${cell(s.actual)} | ${s.status} |`);
  if (tc.notes) out.push('', '## Notes', '', tc.notes);
  return out.join('\n') + '\n';
}

async function runTool(block, opts) {
  const a = block.input || {};
  const result = (content, isError = false) => ({ type: 'tool_result', tool_use_id: block.id, content, is_error: isError });

  if (block.name === 'write_test_case') {
    if (!Array.isArray(a.steps) || !a.title) return result('title and steps are required.', true);
    S.testCase = a;
    const md = testCaseMarkdown(a);
    S.testCaseFile = '';
    if (!HOSTED) try {   // on a shared server nothing is written to disk
      const dir = path.join(DIR, 'testcases');
      fs.mkdirSync(dir, { recursive: true });
      const slug = String(a.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'test-case';
      S.testCaseFile = path.join(dir, `${slug}-${Date.now()}.md`);
      fs.writeFileSync(S.testCaseFile, md);
    } catch { S.testCaseFile = ''; }
    emit('test_case', { testCase: a, markdown: md, file: S.testCaseFile });
    if (S.recording.length) {
      const code = playwrightScript(a.title);
      let file = '';
      const slug = String(a.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'fno-test';
      try { file = S.testCaseFile.replace(/\.md$/, '.spec.ts'); if (file) fs.writeFileSync(file, code); } catch { file = ''; }
      emit('script', { code, file, name: file ? path.basename(file) : `${slug}.spec.ts` });
      S.recording = []; S.lastMessages = [];
    }
    return result('Test case saved and shown to the user. A Playwright TypeScript script was generated from the recorded actions.');
  }

  const isBrowser = block.name.startsWith('d365_');
  const text = describe(block.name, a);

  if (isBrowser) {
    if (block.name === 'd365_click') {
      const el = S.elements.get(Number(a.id));
      const l = label(el);
      if (DELETE_RE.test(l)) {
        emit('action', { text: `Blocked: ${text}`, ok: false });
        return result('Deleting is not allowed. Do not try to delete.', true);
      }
      if (opts.approveAll || !el || COMMIT_RE.test(l)) {
        if (!(await askApproval(block.id, text))) return result('The user rejected this click. Do not retry it; ask what to do instead.', true);
      }
    }
    try {
      const before = S.elements.get(Number(a.id));
      const snap = await browserAction(block.name, a);
      const msgs = Array.isArray(snap?.messages) ? snap.messages : [];
      if (block.name !== 'd365_snapshot') {
        S.recording.push({ tool: block.name, args: a, el: before, text,
          newMessages: msgs.filter((m) => !S.lastMessages.includes(m) && !/\b(error|cannot|does not exist|not allowed|must be|failed)\b/i.test(m)) });
      }
      S.lastMessages = msgs;
      emit('action', { text, ok: true });
      return result(formatSnapshot(snap));
    } catch (e) {
      emit('action', { text: `${text}: ${short(e)}`, ok: false });
      return result(`Action failed: ${short(e)}`, true);
    }
  }

  // MCP tool
  if (!S.mcp || !S.mcp.tools.some((t) => t.name === block.name)) return result(`Unknown tool ${block.name}.`, true);
  if (block.name === 'data_delete_entities') return result('Deleting is not allowed.', true);
  if (!MCP_READ_RE.test(block.name)) {
    if (!(await askApproval(block.id, text, JSON.stringify(a, null, 2).slice(0, 1500)))) {
      return result('The user rejected this action. Do not retry it; ask what to do instead.', true);
    }
  }
  try {
    const out = await mcpRpc('tools/call', { name: block.name, arguments: a });
    const body = (Array.isArray(out?.content) ? out.content : []).map((c) => (c.type === 'text' ? c.text ?? '' : `[${c.type}]`)).join('\n').slice(0, 20_000);
    emit('action', { text, ok: !out?.isError });
    return result(body || '(empty result)', out?.isError === true);
  } catch (e) {
    emit('action', { text: `${text}: ${short(e)}`, ok: false });
    return result(`Tool call failed: ${short(e)}`, true);
  }
}

async function callClaude(apiKey, model, tools) {
  const res = await fetch(`${ANTHROPIC_BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 4096, system: SYSTEM, tools, messages: S.messages }),
    signal: AbortSignal.timeout(180_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Claude API: ${json?.error?.message || `${res.status} ${res.statusText}`}`);
  return json;
}

function trimOldPageStates() {
  let kept = 0;
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === 'tool_result' && typeof b.content === 'string' && b.content.startsWith('URL: ')) {
        if (++kept > 2 && b.content.length > 300) b.content = b.content.slice(0, 200) + '\n…[old page state removed]';
      }
    }
  }
}

async function runTurn({ apiKey, model, approveAll }) {
  try {
    const tools = [...BROWSER_TOOLS, TEST_CASE_TOOL,
      ...(S.mcp?.tools || []).map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 1000), input_schema: t.inputSchema || { type: 'object', properties: {} } }))];
    for (let step = 0; step < MAX_STEPS; step++) {
      if (S.stop) { emit('error', { message: 'Stopped by you.' }); return; }
      const resp = await callClaude(apiKey, model, tools);
      S.messages.push({ role: 'assistant', content: resp.content });
      for (const b of resp.content) if (b.type === 'text' && b.text.trim()) emit('text', { text: b.text });
      const uses = resp.content.filter((b) => b.type === 'tool_use');
      if (resp.stop_reason !== 'tool_use' || !uses.length) return;
      const results = [];
      for (const b of uses) {
        results.push(S.stop ? { type: 'tool_result', tool_use_id: b.id, content: 'Stopped by the user.', is_error: true } : await runTool(b, { approveAll }));
      }
      S.messages.push({ role: 'user', content: results });
      trimOldPageStates();
    }
    emit('error', { message: `Stopped after ${MAX_STEPS} steps.` });
  } catch (e) {
    emit('error', { message: short(e) });
  } finally {
    S.busy = false;
    for (const r of [...S.pending.values()]) r(false);
    emit('status', { busy: false });
  }
}

// -------------------------------------------------------------------- HTTP

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 100_000) { reject(new Error('Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Bad JSON')); } });
    req.on('error', reject);
  });
}

const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

const loginWindow = { start: Date.now(), count: 0 };
const OPEN_ROUTES = new Set(['GET /api/config', 'POST /api/login']);

const routes = {
  'GET /api/config': async (_req, res) => send(res, 200, {
    demo: !!process.env.DEMO_D365_URL, d365Url: process.env.DEMO_D365_URL || '', hosted: HOSTED, needsCode: !!ACCESS_CODE && !S.authed,
  }),

  'POST /api/login': async (_req, res, b) => {
    const now = Date.now();
    if (now - loginWindow.start > 10 * 60_000) { loginWindow.start = now; loginWindow.count = 0; }
    if (S.loginFails >= 10 || ++loginWindow.count > 100) return send(res, 429, { error: 'Too many attempts. Try again later.' });
    const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
    if (!ACCESS_CODE || !crypto.timingSafeEqual(h(b.code || ''), h(ACCESS_CODE))) { S.loginFails++; return send(res, 401, { error: 'Wrong access code.' }); }
    S.authed = true; S.loginFails = 0;
    send(res, 200, { ok: true });
  },

  'GET /api/status': async (_req, res) => send(res, 200, {
    browser: !!S.page, signedIn: onD365(), busy: S.busy, note: S.note,
    mcp: S.mcp ? { connected: true, tools: S.mcp.tools.length } : { connected: false },
  }),

  'POST /api/session/start': async (_req, res, body) => {
    await startBrowser(body);
    send(res, 200, { ok: true });
  },
  'POST /api/session/stop': async (_req, res) => {
    if (S.busy) return send(res, 409, { error: 'The agent is working. Press Stop first.' });
    await stopBrowser();
    send(res, 200, { ok: true });
  },

  'GET /api/screenshot': async (_req, res) => {
    if (!S.page) return send(res, 404, { error: 'No web view' });
    try {
      const img = await S.page.screenshot({ type: 'jpeg', quality: 60 });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(img);
    } catch { send(res, 503, { error: 'Screenshot failed' }); }
  },

  // Manual control of the web view (sign-in, verification prompts). Typed text is forwarded and not kept.
  'POST /api/input': async (_req, res, b) => {
    if (!S.page) return send(res, 404, { error: 'No web view' });
    if (S.busy) return send(res, 409, { error: 'The agent is working. Press Stop to take over.' });
    if (b.kind === 'click' && b.x >= 0 && b.x <= 1 && b.y >= 0 && b.y <= 1) await S.page.mouse.click(b.x * VIEW.width, b.y * VIEW.height);
    else if (b.kind === 'type' && typeof b.text === 'string' && b.text.length <= 300) await S.page.keyboard.type(b.text, { delay: 10 });
    else if (b.kind === 'key' && KEYS.includes(b.key)) await S.page.keyboard.press(b.key);
    else if (b.kind === 'scroll' && Number.isFinite(b.dy)) await S.page.mouse.wheel(0, Math.max(-2000, Math.min(2000, b.dy)));
    else return send(res, 400, { error: 'Invalid input' });
    send(res, 200, { ok: true });
  },

  'POST /api/mcp/connect': async (_req, res, b) => {
    const origin = S.d365Origin || (() => { try { return new URL(b.d365Url).origin; } catch { return ''; } })();
    const mcpUrl = String(b.mcpUrl || (origin ? `${origin}/mcp` : '')).trim();
    try {
      const u = new URL(mcpUrl);
      if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new Error();
      if (!d365HostOk(u.hostname)) throw new Error();
    } catch { return send(res, 400, { error: 'Enter the MCP server address (https://...). On this server it must end in .dynamics.com.' }); }
    if (b.token) {
      await connectMcp(mcpUrl, String(b.token).trim());
      return send(res, 200, { connected: true, tools: S.mcp.tools.length });
    }
    const scope = String(b.scope || `${new URL(mcpUrl).origin}/.default`).trim();
    send(res, 200, await startDeviceCode({ tenantId: String(b.tenantId || '').trim(), clientId: String(b.clientId || '').trim(), mcpUrl, scope }));
  },
  'POST /api/mcp/disconnect': async (_req, res) => { S.mcp = null; emit('mcp', { connected: false }); send(res, 200, { ok: true }); },

  'POST /api/chat': async (_req, res, b) => {
    if (S.busy) return send(res, 409, { error: 'The agent is still working.' });
    const text = String(b.text || '').trim().slice(0, 4000);
    const apiKey = String(b.apiKey || '').trim();
    if (!text) return send(res, 400, { error: 'Type a message.' });
    if (!apiKey) return send(res, 400, { error: 'Paste your Claude API key in the settings on the left.' });
    S.busy = true; S.stop = false;
    S.messages.push({ role: 'user', content: text });
    emit('user', { text });
    emit('status', { busy: true });
    // The key lives only in this call's memory.
    void runTurn({ apiKey, model: String(b.model || 'claude-sonnet-5-5').trim(), approveAll: b.approveAll === true });
    send(res, 200, { ok: true });
  },
  'POST /api/approve': async (_req, res, b) => {
    const r = S.pending.get(String(b.id));
    if (!r) return send(res, 404, { error: 'Nothing to approve' });
    r(b.approve === true);
    send(res, 200, { ok: true });
  },
  'POST /api/stop': async (_req, res) => {
    S.stop = true;
    for (const r of [...S.pending.values()]) r(false);
    send(res, 200, { ok: true });
  },
  'POST /api/reset': async (_req, res) => {
    if (S.busy) return send(res, 409, { error: 'The agent is working. Press Stop first.' });
    S.messages = []; S.events = []; S.testCase = null; S.recording = []; S.lastMessages = [];
    send(res, 200, { ok: true });
  },

  'GET /api/events': async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    const last = Number(req.headers['last-event-id'] || 0) || 0;
    const s = als.getStore();   // the close event fires outside this visitor's context
    for (const ev of s.events) if (ev.seq > last) writeEvent(res, ev);
    s.listeners.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(beat); s.listeners.delete(res); });
  },
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

  const hostHeader = req.headers.host || '';
  if (!HOSTED) {
    // Local mode: only this computer may use the site.
    const host = hostHeader.split(':')[0];
    if (host !== 'localhost' && host !== '127.0.0.1') return send(res, 403, { error: 'Local use only' });
  }
  if (req.method !== 'GET') {
    // Other websites may not call this one.
    let originHost = null;
    try { originHost = req.headers.origin ? new URL(req.headers.origin).host : null; } catch { originHost = ''; }
    if (req.headers['x-requested-with'] !== 'fno-test-agent' || (originHost !== null && originHost !== hostHeader)) {
      return send(res, 403, { error: 'Forbidden' });
    }
  }

  // Each visitor gets a private session, found by a cookie.
  const sid = /(?:^|;\s*)sid=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  let s = sid ? sessions.get(sid) : undefined;
  if (!s) {
    if (sessions.size >= 300) return send(res, 503, { error: 'The server is busy. Try again later.' });
    s = newSession();
    sessions.set(s.id, s);
    res.setHeader('Set-Cookie', `sid=${s.id}; HttpOnly; SameSite=Strict; Path=/${HOSTED ? '; Secure' : ''}`);
  }
  s.lastSeen = Date.now();

  als.run(s, async () => {
    const key = `${req.method} ${url.pathname}`;
    const handler = routes[key];
    if (handler) {
      if (ACCESS_CODE && !s.authed && !OPEN_ROUTES.has(key)) return send(res, 401, { error: 'Enter the access code first.' });
      try {
        const body = req.method === 'POST' ? await readJson(req) : undefined;
        await handler(req, res, body);
      } catch (e) {
        if (!res.headersSent) send(res, 500, { error: short(e) });
      }
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      return res.end(fs.readFileSync(path.join(DIR, 'public', 'index.html')));
    }
    send(res, 404, { error: 'Not found' });
  });
});

// Close web views and forget sessions that nobody has used for a while.
setInterval(() => {
  const cutoff = Date.now() - IDLE_MINUTES * 60_000;
  for (const [id, s] of sessions) {
    if (s.lastSeen < cutoff && !s.busy) {
      sessions.delete(id);
      s.browser?.close().catch(() => {});
      for (const res of s.listeners) res.end();
    }
  }
}, 60_000).unref();

server.listen(PORT, HOSTED ? '0.0.0.0' : '127.0.0.1', () =>
  console.log(HOSTED ? `FNO Test Agent is running in hosted mode on port ${PORT}` : `FNO Test Agent is running: http://localhost:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await Promise.all([...sessions.values()].map((s) => s.browser?.close().catch(() => {})));
    process.exit(0);
  });
}
