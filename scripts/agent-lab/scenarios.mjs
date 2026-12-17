// Fixture pages for agent experiments. Each scenario reproduces a failure seen
// in real sessions, and its server-side state decides success: the agent's own
// claim is never trusted. State is keyed by ?run= so concurrent runs stay apart.

const page = (title, body, script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
body{font:15px system-ui;margin:0;color:#222}
header{display:flex;justify-content:space-between;align-items:center;padding:12px 24px;border-bottom:1px solid #ddd}
main{padding:24px;max-width:900px}
a.btn,button{display:inline-block;padding:6px 14px;border:1px solid #888;border-radius:6px;background:#f4f4f4;color:#222;text-decoration:none;font:inherit;cursor:pointer}
button:disabled{opacity:.45;cursor:not-allowed}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eee;padding:8px;text-align:left}
label{display:block;margin:12px 0 4px}
</style></head><body>${body}<script>${script}</script></body></html>`

const random = () => Math.random().toString(36).slice(2, 8).toUpperCase()

export const scenarios = {
  // A long document whose fact sits deep in prose: a reading task.
  text: {
    prompt: (url) => `Open ${url} and tell me the invoice number mentioned in the delivery note. Reply with just the invoice number.`,
    init: () => ({ invoice: `INV-${random()}` }),
    verify: (state, answer) => answer.includes(state.invoice),
    routes: {
      '/': (state) => page('Shipment 4471', `<header><b>Northwind Logistics</b><nav><a href="#">Track</a> · <a href="#">Rates</a> · <a href="#">Support</a></nav></header>
<main><h1>Shipment 4471</h1>
${Array.from({ length: 14 }, (_, i) => `<p>Section ${i + 1}. ${'Our carriers move freight across regional hubs with scheduled linehaul departures, and every consignment is scanned at origin, transfer and destination. '.repeat(3)}</p>`).join('')}
<h2>Delivery note</h2><p>The consignment was received in good order. Please quote ${state.invoice} on any correspondence about this delivery; earlier drafts used INV-DRAFT-00, which is void.</p>
${Array.from({ length: 6 }, (_, i) => `<p>Terms ${i + 1}. ${'Liability is limited as described in the master agreement and claims must be filed within thirty days. '.repeat(3)}</p>`).join('')}
</main><footer>© Northwind</footer>`),
    },
  },

  // Shaped like Resend's API-key form: a custom listbox that animates in from an
  // unmeasured position, and a Create button that validation enables late.
  select: {
    prompt: (url) => `Open ${url} and create an API key named "ci-bot" that can only send emails (not full access). Reply with the new key.`,
    init: () => ({ keys: [] }),
    verify: (state, answer) => state.keys.length === 1 && state.keys[0].name === 'ci-bot' &&
      state.keys[0].permission === 'sending' && answer.includes(state.keys[0].token),
    routes: {
      '/': () => page('API Keys', `<header><b>Mailer</b><span>Docs</span></header>
<main><div style="display:flex;justify-content:space-between;align-items:center"><h1>API Keys</h1><button id="open1">Create API key</button></div>
<p>No API keys yet.</p><button id="open2">Create API key</button>
<div id="dialog" role="dialog" aria-label="Add API key" hidden style="position:fixed;inset:80px 25%;background:#fff;border:1px solid #888;padding:20px">
<h2>Add API key</h2>
<label for="name">Name</label><input id="name" autocomplete="off">
<label id="permlabel">Permission</label>
<button id="perm" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="permlabel">Full access</button>
<div style="margin-top:20px"><button id="create" disabled>Add</button></div>
</div>
<div id="result" role="dialog" aria-label="View API key" hidden style="position:fixed;inset:120px 25%;background:#fff;border:1px solid #888;padding:20px">
<h2>View API key</h2><p>You can only see this key once.</p><code id="token"></code> <button id="copy">Copy to clipboard</button> <button id="done">Done</button></div>
</main>`, `
let permission = 'full'
const open = () => { dialog.hidden = false; document.getElementById('name').focus() }
open1.onclick = open; open2.onclick = open
let timer
const validate = () => { create.disabled = true; clearTimeout(timer)
  timer = setTimeout(() => { create.disabled = !document.getElementById('name').value.trim() }, 400) }
document.getElementById('name').addEventListener('input', validate)
perm.onclick = () => {
  if (document.getElementById('lb')) return
  const lb = document.createElement('div')
  lb.id = 'lb'; lb.setAttribute('role', 'listbox')
  // Like a popper before it measures: placed off screen, then moved and faded in.
  lb.style.cssText = 'position:fixed;left:-9999px;top:0;background:#fff;border:1px solid #888;opacity:0;transition:opacity .25s, transform .25s;transform:scale(.6)'
  for (const [value, label] of [['full', 'Full access'], ['sending', 'Sending access']]) {
    const o = document.createElement('div'); o.setAttribute('role', 'option'); o.textContent = label
    o.style.cssText = 'padding:8px 16px;cursor:pointer'
    o.onclick = () => { permission = value; perm.textContent = label; lb.remove(); perm.setAttribute('aria-expanded', 'false'); validate() }
    lb.append(o)
  }
  document.body.append(lb); perm.setAttribute('aria-expanded', 'true')
  setTimeout(() => { const r = perm.getBoundingClientRect(); lb.style.left = r.left + 'px'; lb.style.top = r.bottom + 4 + 'px'
    requestAnimationFrame(() => { lb.style.opacity = 1; lb.style.transform = 'scale(1)' }) }, 180)
}
create.onclick = async () => {
  const r = await fetch('api/keys' + location.search, { method: 'POST', body: JSON.stringify({ name: document.getElementById('name').value, permission }) })
  const { token: t } = await r.json(); dialog.hidden = true; result.hidden = false; token.textContent = t
}
done.onclick = () => { result.hidden = true }
`),
      'POST /api/keys': (state, body) => {
        const key = { ...JSON.parse(body), token: `re_${random()}${random()}` }
        state.keys.push(key)
        return { json: { token: key.token } }
      },
    },
  },

  // Two links with the same accessible name, as on Resend's empty domains page.
  dup: {
    prompt: (url) => `Open ${url} and add the domain "example.org". Reply "done" when it is added.`,
    init: () => ({ domains: [] }),
    verify: (state) => state.domains.length === 1 && state.domains[0] === 'example.org',
    routes: {
      '/': (state) => page('Domains', `<header><b>Mailer</b><a class="btn" href="new">Add domain</a></header>
<main><h1>Domains</h1>${state.domains.length ? `<ul>${state.domains.map((d) => `<li>${d}</li>`).join('')}</ul>` :
        `<section aria-label="Empty state"><p>No domains yet.</p><a class="btn" href="new">Add domain</a></section>`}</main>`,
      `for (const a of document.querySelectorAll('a.btn')) a.href = 'new' + location.search`),
      '/new': () => page('Add domain', `<header><b>Mailer</b></header><main><h1>Add domain</h1>
<form id="f"><label for="d">Name</label><input id="d" placeholder="updates.example.com"><div style="margin-top:16px"><button>Add</button></div></form></main>`, `
f.onsubmit = async (e) => { e.preventDefault(); await fetch('api/domains' + location.search, { method: 'POST', body: d.value }); location.href = './' + location.search }`),
      'POST /api/domains': (state, body) => { state.domains.push(body.trim()); return { json: {} } },
    },
  },

  // Gmail's "Send mail as" settings: identical "edit info" links per row, each
  // opening a popup window that saves and then closes itself.
  popup: {
    prompt: (url) => `Open ${url} and change the SMTP port for the address ops@example.com to 465. Leave the other addresses alone. Reply "done" when saved.`,
    init: () => ({ rows: [
      { email: 'me@example.com', server: 'smtp.example.com', port: '587' },
      { email: 'ops@example.com', server: 'smtp.example.com', port: '587' },
      { email: 'bot@example.com', server: 'smtp.example.com', port: '587' },
    ] }),
    verify: (state) => state.rows[1].port === '465' && state.rows[0].port === '587' && state.rows[2].port === '587',
    routes: {
      '/': (state) => page('Settings - Accounts', `<header><b>Mail settings</b></header><main><h1>Send mail as</h1>
<table><tr><th>Address</th><th>Server</th><th></th></tr>
${state.rows.map((r, i) => `<tr><td>${r.email}</td><td id="server${i}">${r.server}:${r.port}</td><td><a href="#" data-row="${i}">edit info</a></td></tr>`).join('')}
</table></main>`, `
for (const a of document.querySelectorAll('a[data-row]')) a.onclick = (e) => { e.preventDefault()
  window.open('edit' + location.search + '&row=' + a.dataset.row, 'edit', 'popup,width=520,height=420') }
// Like Gmail, saved rows update in place; the links keep their elements.
setInterval(async () => { const rows = await (await fetch('api/rows' + location.search)).json()
  rows.forEach((r, i) => { const cell = document.getElementById('server' + i); const text = r.server + ':' + r.port; if (cell.textContent !== text) cell.textContent = text }) }, 1000)`),
      'GET /api/rows': (state) => ({ json: state.rows }),
      '/edit': (state, _body, url) => {
        const r = state.rows[Number(url.searchParams.get('row'))]
        return page('Edit email address', `<main><h1>Edit email address</h1><p>${r.email}</p>
<label for="s">SMTP Server</label><input id="s" value="${r.server}">
<label for="p">Port</label><select id="p">${['25', '465', '587'].map((p) => `<option${p === r.port ? ' selected' : ''}>${p}</option>`).join('')}</select>
<div style="margin-top:16px"><button id="save">Save Changes</button> <button onclick="window.close()">Cancel</button></div></main>`, `
save.onclick = async () => { await fetch('api/save' + location.search, { method: 'POST', body: JSON.stringify({ server: s.value, port: p.value }) }); window.close() }`)
      },
      'POST /api/save': (state, body, url) => {
        Object.assign(state.rows[Number(url.searchParams.get('row'))], JSON.parse(body))
        return { json: {} }
      },
    },
  },

  // The control a person calls a button is a link in the accessibility tree.
  role: {
    prompt: (url) => `Open ${url}. One DNS record needs attention; fix it. Reply "done" when it is fixed.`,
    init: () => ({ fixed: false }),
    verify: (state) => state.fixed,
    routes: {
      '/': (state) => page('DNS', `<header><b>Mailer</b></header><main><h1>example.org</h1>
${state.fixed ? '<p>All records verified.</p>' : '<p style="background:#fee;padding:10px">1 record needs attention. <a class="btn" href="#" id="fix">Fix record.</a></p>'}
<table><tr><th>Type</th><th>Name</th><th>Status</th></tr><tr><td>MX</td><td>send</td><td>Verified</td></tr>
<tr><td>TXT</td><td>resend._domainkey</td><td>${state.fixed ? 'Verified' : 'Failed'}</td></tr></table></main>`, `
document.getElementById('fix')?.addEventListener('click', async (e) => { e.preventDefault()
  await fetch('api/fix' + location.search, { method: 'POST' }); location.reload() })`),
      'POST /api/fix': (state) => { state.fixed = true; return { json: {} } },
    },
  },

  // The answer arrives seconds after load, behind a spinner.
  late: {
    prompt: (url) => `Open ${url} and tell me the total amount on the report. Reply with just the amount.`,
    init: () => ({ total: `$${(1000 + Math.floor(Math.random() * 9000)).toLocaleString('en-US')}.${String(Math.floor(Math.random() * 100)).padStart(2, '0')}` }),
    verify: (state, answer) => answer.includes(state.total),
    routes: {
      '/': () => page('Report', `<header><b>Finance</b></header><main><h1>Quarterly report</h1><div id="r" aria-busy="true">Loading report…</div></main>`, `
setTimeout(async () => { const t = await (await fetch('api/total' + location.search)).text()
  r.removeAttribute('aria-busy'); r.innerHTML = '<p>Total: ' + t + '</p><p>Generated from 312 invoices.</p>' }, 3500)`),
      'GET /api/total': (state) => ({ text: state.total }),
    },
  },

  // A signup form with many plain fields, one field checked by the server as
  // it is typed, and a State list the Country choice fills in later: every
  // fill pays bro's settle, and the dependent fields must still land.
  form: {
    prompt: (url) => `Open ${url} and register this customer: first name Ada, last name Lovelace, email ada@example.org, phone 555-0142, address 12 Analytical Way, city Springfield, country United States, state Oregon, ZIP 97001. Accept the terms and submit. Reply with the customer number shown after submitting.`,
    init: () => ({ customers: [] }),
    verify: (state, answer) => {
      const c = state.customers[0]
      return state.customers.length === 1 && answer.includes(c.number) && c.first === 'Ada' && c.last === 'Lovelace' &&
        c.email === 'ada@example.org' && c.phone === '555-0142' && c.address === '12 Analytical Way' && c.city === 'Springfield' &&
        c.country === 'US' && c.state === 'OR' && c.zip === '97001' && c.terms === true
    },
    routes: {
      '/': () => page('Register customer', `<header><b>Ledger</b><span>Customers</span></header>
<main><h1>New customer</h1><form id="f" novalidate>
${[['first', 'First name'], ['last', 'Last name'], ['email', 'Email'], ['phone', 'Phone'], ['address', 'Street address'], ['city', 'City']]
    .map(([id, label]) => `<label for="${id}">${label}</label><input id="${id}" autocomplete="off">`).join('')}
<p id="emailstatus" role="status"></p>
<label for="country">Country</label><select id="country"><option value="">Choose…</option><option value="CA">Canada</option><option value="US">United States</option></select>
<label for="state">State / province</label><select id="state" disabled><option value="">Choose a country first</option></select>
<label for="zip">ZIP / postal code</label><input id="zip" autocomplete="off">
<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="terms"> I accept the terms</label>
<div style="margin-top:16px"><button id="submit">Create customer</button></div><p id="err" role="alert"></p></form>
<div id="done" hidden><h2>Customer created</h2><p>Customer number <b id="number"></b></p></div></main>`, `
let timer
email.addEventListener('input', () => { clearTimeout(timer); emailstatus.textContent = 'Checking…'
  timer = setTimeout(async () => { const r = await (await fetch('api/email' + location.search + '&e=' + encodeURIComponent(email.value))).json()
    emailstatus.textContent = r.ok ? 'Email available' : 'Email already registered' }, 300) })
const regions = { US: [['CA', 'California'], ['OR', 'Oregon'], ['WA', 'Washington']], CA: [['BC', 'British Columbia'], ['ON', 'Ontario']] }
country.addEventListener('change', async () => { state.disabled = true; state.innerHTML = '<option value="">Loading…</option>'
  await (await fetch('api/regions' + location.search)).text()
  state.innerHTML = '<option value="">Choose…</option>' + (regions[country.value] ?? []).map(([v, l]) => '<option value="' + v + '">' + l + '</option>').join('')
  state.disabled = !country.value })
f.onsubmit = async (e) => { e.preventDefault()
  const v = (id) => document.getElementById(id).value
  const data = { first: v('first'), last: v('last'), email: v('email'), phone: v('phone'), address: v('address'), city: v('city'), country: v('country'), state: v('state'), zip: v('zip'), terms: terms.checked }
  if (!data.terms || !data.state) { err.textContent = !data.terms ? 'Accept the terms to continue.' : 'Choose a state.'; return }
  const r = await (await fetch('api/customers' + location.search, { method: 'POST', body: JSON.stringify(data) })).json()
  f.hidden = true; done.hidden = false; number.textContent = r.number }
`),
      'GET /api/email': () => ({ json: { ok: true } }),
      'GET /api/regions': () => ({ text: 'ok' }),
      'POST /api/customers': (state, body) => {
        const c = { ...JSON.parse(body), number: `C-${random()}` }
        state.customers.push(c)
        return { json: { number: c.number } }
      },
    },
  },

  // A large table above the control the task needs, so every full
  // accessibility-tree read is expensive.
  big: {
    prompt: (url) => `Open ${url} and archive invoice INV-04417 (use its Archive button). Reply "done" when it is archived.`,
    init: () => ({ archived: [] }),
    verify: (state) => state.archived.length === 1 && state.archived[0] === 'INV-04417',
    routes: {
      '/': (state) => page('Invoices', `<header><b>Ledger</b><span>Invoices</span></header><main><h1>Invoices</h1>
<p>${state.archived.length ? 'Archived: ' + state.archived.join(', ') : 'Nothing archived yet.'}</p>
<table><tr><th>Invoice</th><th>Customer</th><th>Amount</th><th>Status</th><th></th></tr>
${Array.from({ length: 6000 }, (_, i) => { const id = 'INV-' + String(i).padStart(5, '0')
  return `<tr><td>${id}</td><td>Customer ${i % 97}</td><td>$${(i * 37) % 9000}.00</td><td>${i % 3 ? 'Paid' : 'Open'}</td><td><button aria-label="Archive ${id}" data-id="${id}">Archive</button></td></tr>` }).join('')}
</table></main>`, `
document.querySelector('table').addEventListener('click', async (e) => { const b = e.target.closest('button[data-id]'); if (!b) return
  await fetch('api/archive' + location.search, { method: 'POST', body: b.dataset.id }); b.closest('tr').querySelector('td:nth-child(4)').textContent = 'Archived'; b.disabled = true
  const log = document.querySelector('main > p'); log.textContent = (log.textContent.startsWith('Archived: ') ? log.textContent + ', ' : 'Archived: ') + b.dataset.id })`),
      'POST /api/archive': (state, body) => { state.archived.push(body); return { json: {} } },
    },
  },
}
