'use strict';

/* ---------- Small helpers ---------- */

const $ = (id) => document.getElementById(id);

// Builds an element. Text always goes in as text, never as HTML.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'onclick') node.addEventListener('click', value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children);
  return node;
}

function t(key, values = {}) {
  const text = STRINGS[state.lang][key] ?? STRINGS.en[key];
  return text.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? values[name] : whole));
}

function showError(id, message) {
  $(id).textContent = message || '';
  $(id).hidden = !message;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2500);
}

/* ---------- Storage ----------
   Customers and entries: localStorage. Pictures: IndexedDB, which has far more room.
   Amounts are kept in whole paise so sums are exact. */

const KEY = 'hisaab.v1';
const emptyState = () => ({ shop: '', upi: '', lang: 'en', customers: [], entries: [] });

function readState() {
  let raw = null;
  try {
    raw = localStorage.getItem(KEY);
    const saved = raw ? JSON.parse(raw) : {};
    if (!raw || (Array.isArray(saved.customers) && Array.isArray(saved.entries))) return { ...emptyState(), ...saved };
  } catch { /* handled below */ }
  // Unreadable data is set aside instead of being silently overwritten.
  try { if (raw) localStorage.setItem(KEY + '.unreadable', raw); } catch { /* nothing more to do */ }
  return emptyState();
}

let state = readState();

// Applies a change to the latest saved data, so two open tabs do not undo each other.
function change(fn) {
  const next = readState();
  fn(next);
  localStorage.setItem(KEY, JSON.stringify(next));
  state = next;
}

let dbPromise;
function shotStore(mode, action) {
  dbPromise ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('hisaab', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('shots');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbPromise.then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('shots', mode);
    const request = action(tx.objectStore('shots'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  }));
}
const saveShot = (id, data) => shotStore('readwrite', (s) => s.put(data, id));
const readShot = (id) => shotStore('readonly', (s) => s.get(id));
const dropShot = (id) => shotStore('readwrite', (s) => s.delete(id)).catch(() => {});
const dropAllShots = () => shotStore('readwrite', (s) => s.clear()).catch(() => {});

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

/* ---------- Ledger maths ---------- */

const signed = (entry) => (entry.type === 'credit' ? entry.paise : -entry.paise);

function balances() {
  const map = new Map(state.customers.map((c) => [c.phone, 0]));
  for (const e of state.entries) map.set(e.phone, (map.get(e.phone) || 0) + signed(e));
  return map;
}

function money(paise) {
  const digits = paise % 100 ? 2 : 0;
  const text = (Math.abs(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (paise < 0 ? '-' : '') + 'Rs ' + text;
}

const balanceWord = (paise) => t(paise > 0 ? 'owes' : paise < 0 ? 'advance' : 'settled');

// Returns whole paise, or null when the text is not an amount above 0.
function parseAmount(text) {
  const clean = text.trim().replace(/,/g, '');
  if (!/^(\d{1,9}(\.\d{0,2})?|\.\d{1,2})$/.test(clean)) return null;
  return Math.round(Number(clean) * 100) || null;
}

function validDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + 'T00:00:00Z');
  return !isNaN(date) && date.toISOString().slice(0, 10) === text;
}

function today() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

const daysSince = (date) => Math.max(0, Math.round((Date.parse(today()) - Date.parse(date)) / 86400000));

function showDate(date) {
  return new Date(date + 'T00:00:00Z').toLocaleDateString(state.lang === 'te' ? 'te-IN' : 'en-IN',
    { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// Customers who owe money, longest wait since a payment first.
function overdueList(bal) {
  return state.customers.filter((c) => bal.get(c.phone) > 0).map((customer) => {
    const mine = state.entries.filter((e) => e.phone === customer.phone);
    const payments = mine.filter((e) => e.type === 'payment').map((e) => e.date).sort();
    const paid = payments.length > 0;
    const since = paid ? payments.at(-1) : mine.map((e) => e.date).sort()[0];
    return { customer, paid, days: daysSince(since) };
  }).sort((a, b) => b.days - a.days || bal.get(b.customer.phone) - bal.get(a.customer.phone));
}

function overdueText({ paid, days }) {
  if (paid) return days === 0 ? t('paidToday') : days === 1 ? t('sincePaid1') : t('sincePaid', { n: days });
  return days < 2 ? t('neverPaid' + days) : t('neverPaid', { n: days });
}

/* ---------- WhatsApp reminder ---------- */

function reminderLink(customer, paise) {
  const shop = state.shop || t('ourShop');
  const key = paise > 0 ? 'msgDue' : paise < 0 ? 'msgAdvance' : 'msgZero';
  let message = t(key, { name: customer.name, shop, amount: money(Math.abs(paise)) });
  if (paise > 0 && state.upi) {
    const link = `upi://pay?pa=${state.upi}&pn=${encodeURIComponent(state.shop || 'Shop')}&am=${(paise / 100).toFixed(2)}&cu=INR`;
    message += '\n\n' + t('msgPay', { upi: state.upi, link });
  }
  return `https://wa.me/91${customer.phone}?text=${encodeURIComponent(message)}`;
}

function reminderButton(customer, paise, label, extraClass = '') {
  return el('a', {
    class: 'btn whatsapp ' + extraClass, 'data-remind': customer.phone, href: reminderLink(customer, paise),
    target: '_blank', rel: 'noopener', 'aria-label': t('remindAria', { name: customer.name })
  }, label);
}

/* ---------- Drawing the screen ---------- */

let view = 'all';
let editingId = null;
let deletingId = null;

function currentCustomer() {
  const match = location.hash.match(/^#c\/(\d{10})$/);
  return match && state.customers.find((c) => c.phone === match[1]);
}

function render() {
  document.documentElement.lang = state.lang;
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((n) => { n.placeholder = t(n.dataset.i18nPlaceholder); });
  $('lang-toggle').textContent = state.lang === 'en' ? 'తెలుగు' : 'English';
  $('lang-toggle').lang = state.lang === 'en' ? 'te' : 'en';
  $('shop-name').textContent = state.shop || 'Hisaab';

  const bal = balances();
  $('total-outstanding').textContent = money([...bal.values()].reduce((a, b) => a + b, 0));

  // Only the open screen has rows in the page.
  $('customer-list').replaceChildren();
  $('entry-list').replaceChildren();
  $('customer-remind').replaceChildren();
  const customer = currentCustomer();
  $('home').hidden = !!customer;
  $('more-link').hidden = !!customer;
  $('customer').hidden = !customer;
  if (customer) renderCustomer(customer, bal.get(customer.phone));
  else renderHome(bal);
}

function renderHome(bal) {
  $('view-all').setAttribute('aria-pressed', view === 'all');
  $('view-overdue').setAttribute('aria-pressed', view === 'overdue');

  const query = $('search').value.trim().toLowerCase();
  const digits = query.replace(/[\s-]/g, '');
  const matches = ({ customer: c }) => !query || c.name.toLowerCase().includes(query) || (/^\d+$/.test(digits) && c.phone.includes(digits));
  const all = view === 'overdue' ? overdueList(bal) : state.customers.map((customer) => ({ customer }));
  const rows = all.filter(matches);

  $('customer-list').replaceChildren(...rows.map((row) => {
    const c = row.customer;
    const paise = bal.get(c.phone);
    return el('li', { class: 'row', 'data-customer': c.phone },
      el('a', { class: 'who', href: '#c/' + c.phone },
        el('b', {}, c.name),
        el('span', { class: 'sub' }, view === 'overdue' ? overdueText(row) : c.phone)),
      el('div', { class: 'money' }, el('strong', { 'data-balance': true }, money(paise)), el('span', {}, balanceWord(paise))),
      reminderButton(c, paise, t('remind')));
  }));
  $('list-empty').textContent = t(!state.customers.length ? 'noCustomers' : all.length ? 'noMatch' : 'noOverdue');
  $('list-empty').hidden = rows.length > 0;
}

function renderCustomer(customer, paise) {
  $('customer-title').textContent = customer.name;
  $('customer-sub').textContent = customer.phone;
  $('customer-balance').replaceChildren(money(paise), el('span', {}, balanceWord(paise)));
  $('customer-remind').replaceChildren(reminderButton(customer, paise, t('remindLong'), 'wide'));
  $('entry-form-title').textContent = t(editingId ? 'editEntry' : 'newEntry');
  $('entry-save').textContent = t(editingId ? 'saveChanges' : 'saveEntry');
  $('entry-cancel').hidden = !editingId;

  // Newest date first; on the same date, the one added last comes first.
  const entries = state.entries.map((entry, order) => ({ entry, order }))
    .filter(({ entry }) => entry.phone === customer.phone)
    .sort((a, b) => b.entry.date.localeCompare(a.entry.date) || b.order - a.order);
  $('entry-list').replaceChildren(...entries.map(({ entry }) => entryRow(entry)));
  $('entries-empty').hidden = entries.length > 0;
}

function entryRow(entry) {
  const foot = el('div', { class: 'entry-foot' });
  if (entry.shot) {
    const img = el('img', { 'data-shot': entry.id, alt: t('shotAlt', { amount: money(entry.paise) }), width: 72, height: 72 });
    readShot(entry.id).then((data) => { if (data) img.src = data; }).catch(() => {});
    foot.append(el('button', { type: 'button', class: 'thumb', 'aria-label': t('openShot'), onclick: () => openShot(img) }, img));
  }
  if (deletingId === entry.id) {
    foot.append(el('p', {}, t('delAsk')),
      el('button', { type: 'button', class: 'btn danger', 'data-delete-yes': entry.id, onclick: () => deleteEntry(entry) }, t('delYes')),
      el('button', { type: 'button', class: 'btn', onclick: () => { deletingId = null; render(); } }, t('delNo')));
  } else {
    foot.append(
      el('button', { type: 'button', class: 'btn light', 'data-edit': entry.id, onclick: () => startEdit(entry) }, t('edit')),
      el('button', { type: 'button', class: 'btn light', 'data-delete': entry.id, onclick: () => { deletingId = entry.id; render(); } }, t('del')));
  }
  return el('li', { 'data-entry': entry.id },
    el('div', { class: 'entry' },
      el('div', { class: 'entry-main' },
        el('div', {}, el('b', {}, showDate(entry.date)), el('div', { class: 'sub' }, entry.note)),
        el('div', { class: 'money ' + entry.type }, el('strong', {}, money(entry.paise)), el('span', {}, t(entry.type)))),
      foot));
}

function openShot(img) {
  if (!img.src) return;
  $('shot-full').src = img.src;
  $('shot-full').alt = img.alt;
  $('shot-dialog').showModal();
}

/* ---------- Customers ---------- */

function toggleCustomerForm(open) {
  $('customer-form').hidden = !open;
  $('add-toggle').setAttribute('aria-expanded', open);
}

$('add-toggle').addEventListener('click', () => {
  toggleCustomerForm($('customer-form').hidden);
  if (!$('customer-form').hidden) $('customer-name').focus();
});

$('customer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = $('customer-name').value.trim();
  const phone = $('customer-phone').value.trim();
  if (!name) return showError('customer-error', t('errName'));
  if (!/^\d{10}$/.test(phone)) return showError('customer-error', t('errPhone'));
  const existing = readState().customers.find((c) => c.phone === phone);
  if (existing) return showError('customer-error', t('errDuplicate', { name: existing.name }));
  try {
    change((s) => s.customers.push({ name, phone }));
  } catch { return showError('customer-error', t('errStorage')); }
  showError('customer-error');
  $('customer-form').reset();
  toggleCustomerForm(false);
  $('search').value = '';
  view = 'all';
  render();
  document.querySelector(`[data-customer="${phone}"]`)?.scrollIntoView({ block: 'center' });
  toast(t('okCustomer', { name }));
});

$('search').addEventListener('input', render);
$('view-all').addEventListener('click', () => { view = 'all'; render(); });
$('view-overdue').addEventListener('click', () => { view = 'overdue'; render(); });

/* ---------- Entries ---------- */

const formType = () => ($('type-payment').checked ? 'payment' : 'credit');

function syncShotField() {
  $('shot-field').hidden = formType() !== 'payment';
}

function resetEntryForm() {
  editingId = null;
  $('entry-form').reset();
  $('entry-date').value = today();
  $('shot-remove-row').hidden = true;
  clearOcr();
  showError('entry-error');
  syncShotField();
}

function startEdit(entry) {
  resetEntryForm();
  editingId = entry.id;
  deletingId = null;
  $('type-' + entry.type).checked = true;
  $('entry-amount').value = String(entry.paise / 100);
  $('entry-date').value = entry.date;
  $('entry-note').value = entry.note;
  $('shot-remove-row').hidden = !entry.shot;
  syncShotField();
  render();
  $('entry-form').scrollIntoView({ block: 'start' });
  $('entry-amount').focus({ preventScroll: true });
}

document.querySelectorAll('[name=type]').forEach((r) => r.addEventListener('change', syncShotField));
$('entry-cancel').addEventListener('click', () => { resetEntryForm(); render(); });

$('entry-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const customer = currentCustomer();
  if (!customer || $('entry-save').disabled) return;

  const type = formType();
  const paise = parseAmount($('entry-amount').value);
  const date = $('entry-date').value;
  const note = $('entry-note').value.trim();
  const file = type === 'payment' ? $('shot-input').files[0] : null;
  const removeShot = $('shot-remove').checked;
  const id = editingId || newId();
  const isEdit = !!editingId;
  if (!paise) return showError('entry-error', t('errAmount'));
  if (!validDate(date)) return showError('entry-error', t('errDate'));
  showError('entry-error');

  $('entry-save').disabled = true;
  try {
    let picture = null;
    if (file) {
      try { picture = await shrinkPicture(file); }
      catch { return showError('entry-error', t('errShot')); }
    }
    if (isEdit && !readState().entries.some((e) => e.id === id)) return showError('entry-error', t('errGone'));

    // The picture goes in first, so a saved entry never points at a missing one.
    const before = picture && isEdit ? await readShot(id) : null;
    if (picture) await saveShot(id, picture);
    let hasShot = false;
    try {
      change((s) => {
        const old = s.entries.find((e) => e.id === id);
        hasShot = !!picture || (type === 'payment' && !!old?.shot && !removeShot);
        const fields = { type, paise, date, note, shot: hasShot };
        if (old) Object.assign(old, fields);
        else s.entries.push({ id, phone: customer.phone, ...fields });
      });
    } catch (error) {
      if (picture) await (before ? saveShot(id, before) : dropShot(id));
      throw error;
    }
    if (isEdit && !hasShot) dropShot(id);
    navigator.storage?.persist?.().catch(() => {});
    resetEntryForm();
    render();
    toast(t('okEntry'));
  } catch {
    showError('entry-error', t('errStorage'));
  } finally {
    $('entry-save').disabled = false;
  }
});

function deleteEntry(entry) {
  try {
    change((s) => { s.entries = s.entries.filter((e) => e.id !== entry.id); });
  } catch { return toast(t('errStorage')); }
  dropShot(entry.id);
  deletingId = null;
  if (editingId === entry.id) resetEntryForm();
  render();
  toast(t('okDelete'));
}

/* ---------- Payment screenshot ---------- */

async function loadPicture(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}

function toCanvas(img, scale) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function shrinkPicture(file) {
  const img = await loadPicture(file);
  const scale = Math.min(1, 1100 / Math.max(img.naturalWidth, img.naturalHeight));
  return toCanvas(img, scale).toDataURL('image/jpeg', 0.75);
}

$('shot-close').addEventListener('click', () => $('shot-dialog').close());

/* The amount read from the picture (see ocr.js) is only a suggestion; the owner decides. */

let ocrRun = 0;

function clearOcr() {
  ocrRun++;
  $('ocr-status').textContent = '';
  $('ocr-use').hidden = true;
}

$('shot-input').addEventListener('change', async () => {
  clearOcr();
  const file = $('shot-input').files[0];
  if (!file) return;
  $('type-payment').checked = true;
  syncShotField();
  const run = ocrRun;
  const stale = () => run !== ocrRun;
  let img;
  try { img = await loadPicture(file); }
  catch { if (!stale()) showError('entry-error', t('errShot')); return; }
  if (stale()) return;
  showError('entry-error');
  $('ocr-status').textContent = t('ocrWorking');
  try {
    const longest = Math.max(img.naturalWidth, img.naturalHeight);
    const number = await readAmount(toCanvas(img, Math.min(2, 2000 / longest)));
    if (stale()) return;
    const paise = number && parseAmount(number);
    $('ocr-status').textContent = paise ? t('ocrFound', { amount: money(paise) }) : t('ocrNone');
    if (paise) {
      $('ocr-use').textContent = t('ocrUse', { amount: money(paise) });
      $('ocr-use').onclick = () => { $('entry-amount').value = String(paise / 100); clearOcr(); };
      $('ocr-use').hidden = false;
    }
  } catch {
    if (!stale()) $('ocr-status').textContent = t('ocrFail');
  }
});

/* ---------- Import ---------- */

// Checks the whole file before anything is replaced. Throws a message on the first problem.
function parseImport(text) {
  const fail = (key, values) => { throw new Error(t(key, values)); };
  if (!text.trim()) fail('impEmpty');
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { fail('impJson'); }
  if (!Array.isArray(data?.customers)) fail('impCustomers');
  if (data.entries != null && !Array.isArray(data.entries)) fail('impEntries');

  const phones = new Set();
  const customers = data.customers.map((c, i) => {
    const name = typeof c?.name === 'string' ? c.name.trim() : '';
    const phone = String(c?.phone ?? '').trim();
    if (!name || !/^\d{10}$/.test(phone)) fail('impCustomer', { n: i + 1 });
    if (phones.has(phone)) fail('impDuplicate', { phone });
    phones.add(phone);
    return { name, phone };
  });
  const entries = (data.entries || []).map((e, i) => {
    const n = i + 1;
    const phone = String(e?.phone ?? '').trim();
    if (!phones.has(phone)) fail('impUnknown', { n });
    if (e.type !== 'credit' && e.type !== 'payment') fail('impType', { n });
    const amount = typeof e.amount === 'string' && e.amount.trim() ? Number(e.amount) : e.amount;
    const paise = typeof amount === 'number' ? Math.round(amount * 100) : 0;
    if (!(paise > 0 && paise < 1e11)) fail('impAmount', { n });
    if (!validDate(e.date)) fail('impDate', { n });
    return { id: newId(), phone, type: e.type, paise, date: e.date, note: e.note == null ? '' : String(e.note), shot: false };
  });
  return { shop: typeof data.shop === 'string' ? data.shop.trim() : '', customers, entries };
}

$('import-go').addEventListener('click', () => {
  let shop;
  try { shop = parseImport($('import-box').value); }
  catch (error) { return showError('import-error', t('errImport', { why: error.message })); }
  try { change((s) => Object.assign(s, shop)); }
  catch { return showError('import-error', t('errStorage')); }
  dropAllShots();
  showError('import-error');
  $('import-box').value = '';
  $('search').value = '';
  $('shop-input').value = state.shop;
  view = 'all';
  toggleCustomerForm(false);
  render();
  scrollTo(0, 0);
  toast(t('okImport', { c: shop.customers.length, e: shop.entries.length }));
});

/* ---------- CSV export ---------- */

function csvCell(value) {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text; // stops spreadsheets running it as a formula
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function buildCsv() {
  const rows = [['name', 'phone', 'type', 'amount', 'date', 'note']];
  for (const c of state.customers) {
    const mine = state.entries.filter((e) => e.phone === c.phone);
    for (const e of mine) rows.push([c.name, c.phone, e.type, e.paise / 100, e.date, e.note]);
    if (!mine.length) rows.push([c.name, c.phone, '', '', '', '']);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

$('export-csv').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob(['\uFEFF' + buildCsv()], { type: 'text/csv;charset=utf-8' }));
  const link = el('a', { href: url, download: `hisaab-${today()}.csv` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

/* ---------- Shop details and language ---------- */

$('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const shop = $('shop-input').value.trim();
  const upi = $('upi-input').value.trim();
  if (upi && !/^[\w.-]{2,}@[a-z][a-z0-9.-]+$/i.test(upi)) return showError('settings-error', t('errUpi'));
  try { change((s) => { s.shop = shop; s.upi = upi; }); }
  catch { return showError('settings-error', t('errStorage')); }
  showError('settings-error');
  render();
  toast(t('okSettings'));
});

$('lang-toggle').addEventListener('click', () => {
  const lang = state.lang === 'en' ? 'te' : 'en';
  try { change((s) => { s.lang = lang; }); } catch { state.lang = lang; }
  // Messages already on screen are in the old language.
  ['customer-error', 'entry-error', 'import-error', 'settings-error'].forEach((id) => showError(id));
  clearOcr();
  render();
});

/* ---------- Start ---------- */

$('more-link').addEventListener('click', (event) => {
  event.preventDefault();
  $('more').scrollIntoView();
});

addEventListener('hashchange', () => {
  deletingId = null;
  resetEntryForm();
  render();
  scrollTo(0, 0);
});

// Another tab changed the data.
addEventListener('storage', (event) => {
  if (event.key !== KEY && event.key !== null) return;
  state = readState();
  render();
});

$('shop-input').value = state.shop;
$('upi-input').value = state.upi;
toggleCustomerForm(!state.customers.length);
resetEntryForm();
render();
