'use strict';

const byId = id => document.getElementById(id);
let filter = new URLSearchParams(location.search).get('id');
let page = 0;
let token;
let busy = false;

function add(parent, tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  parent.append(el);
  return el;
}

async function request(payload) {
  const res = await fetch('/.netlify/functions/enrollment-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(payload)
  });
  const result = await res.json();
  if (res.status === 401 && token) location.reload();
  if (!res.ok) throw new Error(result.error || 'Unable to load enrollment.');
  return result;
}

function render(row, data) {
  const card = add(byId('entries'), 'article');
  const bar = add(card, 'div', '', 'bar');
  const name = row.first_name + ' ' + row.last_name;
  const amount = '$' + row.monthly_cents / 100 + '/month';
  add(bar, 'h2', name);
  add(bar, 'span', row.status.replaceAll('_', ' '), 'status');
  add(card, 'p', [row.company_name, row.customer_type, row.email, row.phone].filter(Boolean).join(' · '));
  const details = add(card, 'div', '', 'details');
  const plan = add(details, 'div');
  add(plan, 'strong', TrashPricing.plans[row.plan].name);
  add(plan, 'p', amount + ' · ' + row.properties.reduce((n,p) => n + p.number_of_bins, 0) + ' bins total');
  if (row.additional_bins) add(plan, 'p', 'Includes ' + row.additional_bins + ' additional bins at $5 each.');
  add(plan, 'p', row.card_summary ? 'Saved · ' + row.card_summary : 'No card saved');
  add(plan, 'p', 'Enrolled ' + new Date(row.enrolled_at).toLocaleString('en-US', {timeZone: 'America/New_York'}) + ' ET', 'muted');
  add(plan, 'p', 'Starts ' + (row.start_date || 'when confirmed'), 'muted');
  for (const p of row.properties) {
    const address = add(details, 'div');
    add(address, 'strong', p.address);
    add(address, 'p', p.number_of_bins + (p.number_of_bins === 1 ? ' bin' : ' bins') + ' · ' + p.trash_pickup_day);
    add(address, 'p', [p.recycling_frequency, p.recycling_pickup_day, p.recycling_next_pickup].filter(Boolean).join(' · '));
    if (p.notes) add(address, 'p', p.notes);
  }
  if (row.information_request) add(card, 'p', 'Information requested · ' + row.information_request);
  if (row.last_error) add(card, 'p', row.last_error, 'error');
  if (row.mail_errors) add(card, 'p', 'Email retry pending · ' + row.mail_errors, 'error');
  if (row.subscription_id || row.invoice_id) add(card, 'p', [row.subscription_id, row.invoice_id].filter(Boolean).join(' · '), 'muted');

  const actions = add(card, 'div', '', 'actions');
  let date;
  const button = (text, action, cls) => {
    const b = add(actions, 'button', text, cls);
    b.onclick = () => {
      if (busy) return;
      const body = { id: row.id, action, revision: row.revision };
      if (action === 'information') {
        body.question = window.prompt('What information should we ask the customer for?');
        if (!body.question?.trim()) return;
      }
      if (['approve','date'].includes(action)) {
        if (!date.reportValidity()) return;
        body.start_date = date.value;
      }
      if (action === 'approve' && !confirm('Approve every service address for ' + name + ' starting ' + date.value + '? Billing still requires activation.')) return;
      if (action === 'decline' && !confirm('Decline this enrollment and send an outside-service-area email?')) return;
      if (action === 'activate' && !confirm('Activate ' + amount + ' for ' + name + ' starting ' + row.start_date + '? If today, Stripe may charge the card immediately.')) return;
      load(body);
    };
    return b;
  };
  if (['pending_service_area_approval','needs_information','approved'].includes(row.status)) {
    date = add(add(actions, 'label', 'Service start date'), 'input');
    date.type = 'date';
    date.min = data.today;
    date.value = row.start_date || '';
    date.required = true;
    button('Save date', 'date');
    if (row.status === 'approved') {
      const activate = button('Activate subscription', 'activate', 'btn');
      date.oninput = () => { activate.disabled = date.value !== row.start_date; };
    } else {
      button('Approve', 'approve', 'btn');
      if (row.status !== 'needs_information') button('Request information', 'information');
      button('Decline', 'decline', 'decline');
    }
  } else if (row.subscription_id) {
    button('Refresh from Stripe', 'sync');
  } else if (['activation_failed','activating'].includes(row.status)) {
    button('Retry activation', 'activate');
  }
}

async function load(action) {
  if (busy) return;
  busy = true;
  byId('message').className = '';
  byId('message').textContent = 'Checking enrollments…';
  try {
    if (action) await request(action);
    const data = await request({ action: 'list', id: filter, page });
    byId('entries').replaceChildren();
    byId('mode').textContent = data.live ? 'Live billing' : 'Test mode';
    data.rows.forEach(row => render(row, data));
    byId('previous').hidden = !page;
    byId('next').hidden = !data.more;
    byId('all').hidden = !filter;
    byId('dashboard').hidden = byId('logout').hidden = false;
    byId('login').hidden = true;
    byId('code').value = '';
    byId('message').textContent = data.rows.length ? (action ? 'Enrollment updated.' : '') : 'No enrollments found.';
  } catch (err) {
    byId('message').className = 'error';
    byId('message').textContent = err.message;
  } finally {
    busy = false;
  }
}

byId('login').onsubmit = async event => {
  event.preventDefault();
  const email = byId('email').value;
  byId('sign-in').disabled = true;
  try {
    if (byId('challenge').hidden) {
      await request({ action: 'code', email });
      byId('email').readOnly = byId('code').required = true;
      byId('challenge').hidden = byId('restart').hidden = false;
      byId('sign-in').textContent = 'View enrollments';
      byId('message').textContent = 'If authorized, you’ll receive an 8-digit code. It expires in 10 minutes.';
      byId('code').focus();
    } else {
      token = (await request({ action: 'login', email, code: byId('code').value })).token;
      await load();
    }
  } catch (err) {
    byId('message').textContent = err.message;
  } finally { byId('sign-in').disabled = false; }
};
byId('login').onreset = () => location.reload();
byId('logout').onclick = async () => {
  try { await request({action:'logout'}); } finally { location.reload(); }
};
byId('reload').onclick = () => load();
byId('all').onclick = event => { event.preventDefault(); filter = null; history.replaceState(null, '', '/admin/'); load(); };
byId('next').onclick = () => { if (!busy) { page++; load(); } };
byId('previous').onclick = () => { if (!busy && page) { page--; load(); } };
window.addEventListener('pagehide', () => { token = ''; byId('entries').replaceChildren(); });
