// DEMO ONLY. A pretend F&O site and a scripted stand-in for the Claude API, so the
// website can be tried with no key, no D365 and no internet. Nothing here is real.
import http from 'node:http';

export const DEMO_PORT = Number(process.env.DEMO_PORT || 5055);
const vendors = { 'US-101': 'Fabrikam Supplier', 'US-104': 'Contoso Parts', '1001': 'Acme Office Supplies' };
const items = { D0001: ['MidRangeSpeaker', 25], D0002: ['Cabinet', 40], A0001: ['HDMI 6ft cable', 6.5] };
const orders = new Map();
let seq = 122;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px "Segoe UI",system-ui,sans-serif;margin:0;color:#1c2530;background:#fff}
.demo{background:#5b2a86;color:#fff;padding:6px 16px;font-size:12px}
nav{background:#243447;color:#fff;padding:10px 16px;font-weight:600}
main{padding:16px 20px} h1{font-size:20px;margin:0 0 12px}
.bar{display:flex;gap:8px;margin:0 0 14px;border-bottom:1px solid #d9dee6;padding-bottom:10px}
button{font:inherit;padding:6px 14px;border:1px solid #243447;background:#fff;border-radius:3px;cursor:pointer}
button.primary{background:#243447;color:#fff}
table{border-collapse:collapse;width:100%} th,td{border-bottom:1px solid #e3e7ed;padding:7px 8px;text-align:left}
th{font-size:12px;color:#667080} input{font:inherit;padding:6px;border:1px solid #9aa5b1;border-radius:3px}
.fields{display:flex;gap:24px;margin:0 0 16px} .fields div span{display:block;font-size:12px;color:#667080}
.alert{padding:8px 12px;margin:0 0 12px;border-left:4px solid #1f7a3a;background:#eaf6ee} .alert.err{border-color:#b3261e;background:#fdecea}
.dlg{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center}
.dlg[hidden]{display:none}
.dlg>div{background:#fff;padding:20px;width:360px;border-radius:4px} .dlg label{display:block;font-size:12px;color:#667080;margin-bottom:4px}
.line{display:flex;gap:8px;align-items:end;margin:12px 0} .line label{display:block;font-size:12px;color:#667080}
</style></head><body><div class="demo">Simulated finance and operations site for the demo. Not Microsoft Dynamics 365, no real data.</div>
<nav>Demo ERP · Legal entity USMF</nav><main>${body}</main></body></html>`;

function listPage() {
  const rows = [...orders.values()].reverse().map((o) => `<tr role="row"><td>${o.id}</td><td>${esc(o.vendor)}</td><td>${esc(vendors[o.vendor])}</td><td>${o.status}</td></tr>`).join('')
    + '<tr role="row"><td>PO-000121</td><td>US-104</td><td>Contoso Parts</td><td>Invoiced</td></tr>';
  return page('All purchase orders', `<h1>All purchase orders</h1>
<div class="bar"><button class="primary" id="new">New</button><button>Edit</button></div>
<table><tr><th>Purchase order</th><th>Vendor account</th><th>Name</th><th>Approval status</th></tr>${rows}</table>
<div class="dlg" role="dialog" id="dlg" hidden><div><h1>Create purchase order</h1><div id="err"></div>
<label for="v">Vendor account</label><input id="v" aria-label="Vendor account" style="width:100%">
<div class="bar" style="border:0;margin-top:14px"><button class="primary" id="ok">OK</button><button id="cancel">Cancel</button></div></div></div>
<script>
const d=document.getElementById('dlg');
document.getElementById('new').onclick=()=>{d.hidden=false;document.getElementById('v').focus()};
document.getElementById('cancel').onclick=()=>{d.hidden=true};
document.getElementById('ok').onclick=async()=>{
  const r=await fetch('/mock/po',{method:'POST',body:JSON.stringify({vendor:document.getElementById('v').value.trim()})});
  const j=await r.json();
  if(j.error){document.getElementById('err').innerHTML='<div class="alert err" role="alert"></div>';document.querySelector('#err .alert').textContent=j.error}
  else location.href='/?mi=PurchTable&po='+j.id;
};
</script>`);
}

function orderPage(o) {
  const total = o.lines.reduce((s, l) => s + l.qty * l.price, 0);
  const lines = o.lines.map((l, i) => `<tr role="row"><td>${i + 1}</td><td>${l.item}</td><td>${esc(items[l.item][0])}</td><td>${l.qty}</td><td>${l.price.toFixed(2)}</td><td>${(l.qty * l.price).toFixed(2)}</td></tr>`).join('');
  const locked = o.status === 'Confirmed';
  return page(`${o.id} : ${vendors[o.vendor]}`, `<h1>${o.id} : ${esc(vendors[o.vendor])}</h1>
${o.msg ? `<div class="alert${o.err ? ' err' : ''}" role="alert">${esc(o.msg)}</div>` : ''}
<div class="bar"><button id="save">Save</button><button class="primary" id="confirm"${locked ? ' disabled' : ''}>Confirm</button><button onclick="location.href='/?mi=PurchTableListPage'">Back to list</button></div>
<div class="fields"><div><span>Vendor account</span>${esc(o.vendor)}</div><div><span>Approval status</span>${o.status}</div><div><span>Order total</span>${total.toFixed(2)} USD</div></div>
<h1 style="font-size:16px">Purchase order lines</h1>
<div class="line"><div><label for="i">Item number</label><input id="i" aria-label="Item number"${locked ? ' disabled' : ''}></div>
<div><label for="q">Quantity</label><input id="q" aria-label="Quantity" style="width:90px"${locked ? ' disabled' : ''}></div>
<button id="add"${locked ? ' disabled' : ''}>Add line</button></div>
<table><tr><th>Line</th><th>Item number</th><th>Product name</th><th>Quantity</th><th>Unit price</th><th>Net amount</th></tr>${lines}</table>
<script>
const post=async(b)=>{await fetch('/mock/po/${o.id}',{method:'POST',body:JSON.stringify(b)});location.reload()};
document.getElementById('add').onclick=()=>post({op:'add',item:document.getElementById('i').value.trim().toUpperCase(),qty:Number(document.getElementById('q').value)});
document.getElementById('confirm').onclick=()=>post({op:'confirm'});
document.getElementById('save').onclick=()=>post({op:'save'});
</script>`);
}

// ------------------------------------------------------- scripted "Claude"
function scripted(body) {
  const msgs = body.messages || [];
  const turn = msgs.filter((m) => m.role === 'assistant').length;
  let lastUser = 0;
  msgs.forEach((m, i) => { if (m.role === 'user' && typeof m.content === 'string') lastUser = i; });
  const ask = msgs[lastUser].content;
  const step = msgs.slice(lastUser).filter((m) => m.role === 'assistant').length;
  const results = msgs[msgs.length - 1].role === 'user' && Array.isArray(msgs[msgs.length - 1].content) ? msgs[msgs.length - 1].content : [];
  const state = results.map((r) => (typeof r.content === 'string' ? r.content : '')).join('\n');
  const failed = results.find((r) => r.is_error);
  const vendor = (ask.match(/vendor\s+([A-Za-z0-9-]+)/i) || [])[1] || 'US-101';
  const item = ((ask.match(/item\s+([A-Za-z0-9-]+)/i) || ask.match(/\b([A-Z]\d{4})\b/) || [])[1] || 'D0001').toUpperCase();
  const qty = (ask.match(/(\d+)\s*(units|pcs|pieces|x\b)/i) || [])[1] || '10';
  const idOf = (name) => { const m = [...state.matchAll(/\[(\d+)\] [^"\n]*"([^"\n]*)"/g)].find((x) => x[2].toLowerCase().startsWith(name.toLowerCase())); return m ? Number(m[1]) : null; };
  const use = (name, input, text) => ({ content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id: `toolu_demo_${turn}`, name, input }], stop_reason: 'tool_use' });
  const say = (text) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
  const need = (name, make) => { const id = idOf(name); return id === null ? say(`Demo script stopped: I could not find "${name}" on the page.`) : make(id); };

  if (failed && step > 0) return say(`I stopped because a step did not go through: ${String(failed.content).slice(0, 160)}`);
  const po = (state.match(/PO-\d{6}/) || [])[0] || 'the new order';
  switch (step) {
    case 0: return use('d365_open_page', { menu_item: 'PurchTableListPage', company: 'usmf' }, `Demo mode (scripted, no Claude call). I'll run a purchase order test for vendor ${vendor}: ${qty} x ${item}, then confirm it.`);
    case 1: return need('New', (id) => use('d365_click', { id }));
    case 2: return need('Vendor account', (id) => use('d365_set_value', { id, value: vendor }));
    case 3: return need('OK', (id) => use('d365_click', { id }));
    case 4: return need('Item number', (id) => use('d365_set_value', { id, value: item }));
    case 5: return need('Quantity', (id) => use('d365_set_value', { id, value: qty }));
    case 6: return need('Add line', (id) => use('d365_click', { id }));
    case 7: return need('Confirm', (id) => use('d365_click', { id }));
    case 8: {
      const ok = /confirmed/i.test(state);
      return use('write_test_case', {
        title: 'Purchase order: create, add line, confirm',
        objective: 'Verify that a purchase order can be created for a vendor, a line added, and the order confirmed.',
        preconditions: [`Vendor ${vendor} exists`, `Item ${item} is released to legal entity USMF`, 'User can create and confirm purchase orders'],
        steps: [
          { n: 1, action: 'Open All purchase orders', test_data: 'Legal entity USMF', expected: 'The purchase order list opens', actual: 'List page opened', status: 'Pass' },
          { n: 2, action: 'Click New and enter the vendor account, then OK', test_data: `Vendor ${vendor}`, expected: 'A new purchase order is created for the vendor', actual: `${po} created`, status: 'Pass' },
          { n: 3, action: 'Add an order line', test_data: `Item ${item}, quantity ${qty}`, expected: 'The line is added with price and net amount', actual: 'Line 1 added and order total updated', status: 'Pass' },
          { n: 4, action: 'Click Confirm', test_data: '', expected: 'Approval status changes to Confirmed', actual: ok ? `Message shown: ${po} confirmed; status Confirmed` : 'No confirmation message seen', status: ok ? 'Pass' : 'Fail' },
        ],
        overall_result: ok ? 'Pass' : 'Fail',
        notes: 'Demo run against the simulated site.',
      });
    }
    default: return say(`Done. The test passed and ${po} was created and confirmed. The test case is in the card with the results.`);
  }
}

const read = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
const json = (res, o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };

export function startDemoServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      const body = await read(req);
      await new Promise((r) => setTimeout(r, 700));
      return json(res, { id: 'msg_demo', type: 'message', role: 'assistant', model: 'demo', usage: { input_tokens: 0, output_tokens: 0 }, ...scripted(body) });
    }
    if (req.method === 'POST' && url.pathname === '/mock/po') {
      const { vendor } = await read(req);
      if (!vendors[vendor]) return json(res, { error: `Vendor account ${vendor || '(empty)'} does not exist.` });
      const id = `PO-${String(++seq).padStart(6, '0')}`;
      orders.set(id, { id, vendor, status: 'Draft', lines: [], msg: '' });
      return json(res, { id });
    }
    const m = url.pathname.match(/^\/mock\/po\/(PO-\d+)$/);
    if (req.method === 'POST' && m && orders.has(m[1])) {
      const o = orders.get(m[1]); const b = await read(req); o.err = false;
      if (b.op === 'add') {
        if (!items[b.item]) { o.msg = `Item number ${b.item || '(empty)'} does not exist.`; o.err = true; }
        else if (!(b.qty > 0)) { o.msg = 'Quantity must be greater than zero.'; o.err = true; }
        else { o.lines.push({ item: b.item, qty: b.qty, price: items[b.item][1] }); o.msg = `Line added: ${b.qty} x ${b.item}.`; }
      } else if (b.op === 'confirm') {
        if (!o.lines.length) { o.msg = 'The purchase order has no lines and cannot be confirmed.'; o.err = true; }
        else { o.status = 'Confirmed'; o.msg = `Operation completed: purchase order ${o.id} confirmed.`; }
      } else o.msg = 'Saved.';
      return json(res, { ok: true });
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const o = orders.get(url.searchParams.get('po'));
    if (o) { const html = orderPage(o); o.msg = ''; return res.end(html); }
    res.end(listPage());
  }).listen(DEMO_PORT, '127.0.0.1');
}
