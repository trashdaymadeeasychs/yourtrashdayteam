'use strict';

const { quote } = require('../../../assets/js/plans');
const { priceProperties } = require('./pricing');
const { LEAD_ID_RE, markLeadConverted } = require('./leads');
const { RequestError } = require('./runtime');

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const frequencies = ['No Recycling', 'Weekly Recycling', 'Bi-Weekly Recycling'];
const pending = 'pending_service_area_approval';

function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

function field(value, max, label, required = false) {
  const str = value ?? '';
  if (typeof str !== 'string' || str.length > max || /[\x00-\x1f]/.test(str) || (required && !str.trim())) {
    throw new RequestError('Check ' + label + '.');
  }
  return str.trim();
}

function property(p) {
  const address = field(p?.address, 300, 'service address', true);
  if (address.length < 5) throw new RequestError('Enter the full service address.');
  const bins = p.number_of_bins;
  if (!['string','number'].includes(typeof bins) || !/^(?:[1-9]|[12]\d|30)$/.test(bins)) {
    throw new RequestError('Enter 1 to 30 bins per property.');
  }
  const frequency = p.recycling_frequency || 'No Recycling';
  const recycling = frequency === 'No Recycling' ? '' : p.recycling_pickup_day;
  const next = frequency === 'Bi-Weekly Recycling' ? p.recycling_next_pickup : '';
  if (!days.includes(p.trash_pickup_day) || !frequencies.includes(frequency) ||
      (frequency !== 'No Recycling' && !days.includes(recycling)) ||
      (frequency === 'Bi-Weekly Recycling' && !validDate(next))) throw new RequestError('Check the pickup schedule.');
  return {
    address, number_of_bins: Number(bins), notes: field(p.notes, 500, 'service instructions'),
    trash_pickup_day: p.trash_pickup_day, recycling_frequency: frequency,
    recycling_pickup_day: recycling, recycling_next_pickup: next
  };
}

function normalize(body) {
  if (!body.first_name || !body.last_name) throw new RequestError('Missing required fields: first and last name.');
  if (!LEAD_ID_RE.test(body.submission_id) || typeof body.submission_id !== 'string') {
    throw new RequestError('Invalid submission identifier.');
  }
  const email = field(body.email, 254, 'email', true).toLowerCase();
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) throw new RequestError('Invalid email address.');
  const phone = field(body.phone, 40, 'phone', true);
  if (!/^[\d()+. -]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) throw new RequestError('Check your phone number.');
  if (body.billing_consent !== true) throw new RequestError('Monthly billing authorization is required.');
  const extras = body.additional_properties ?? [];
  if (!Array.isArray(extras) || extras.length > 19) throw new RequestError('Enter up to 20 properties.');
  const properties = [body, ...extras].map(property);
  if (new Set(properties.map(p => p.address.toLowerCase().replace(/\s+/g, ' '))).size !== properties.length) {
    throw new RequestError('Enter each property only once.');
  }
  const plan = body.plan;
  if (typeof plan !== 'string' || !['wash','valet','combo'].includes(plan)) throw new RequestError('Select a service plan.');
  const { total, additional } = quote(plan, properties.map(p => p.number_of_bins));
  if (body.monthly_cents !== total) throw new RequestError('Your total has changed. Please refresh and review the price.');
  return {
    submission_id: body.submission_id.toLowerCase(), properties: priceProperties(plan, properties), plan,
    monthly_cents: total, additional_bins: additional,
    first_name: field(body.first_name, 80, 'first name', true),
    last_name: field(body.last_name, 80, 'last name', true),
    email, phone, company_name: field(body.company_name, 150, 'company name'),
    customer_type: field(body.customer_type, 80, 'customer type')
  };
}

async function prepare({ sql, stripe }, data) {
  // Reserve an immutable application first. Reusing a key with different terms cannot
  // change a previously authorized amount, address, or customer.
  const [row] = await sql`
    INSERT INTO ytt_enrollments AS e (submission_id, first_name, last_name, email, phone,
      customer_type, company_name, plan, monthly_cents, additional_bins, properties)
    VALUES (${data.submission_id}, ${data.first_name}, ${data.last_name}, ${data.email}, ${data.phone},
      ${data.customer_type}, ${data.company_name}, ${data.plan}, ${data.monthly_cents},
      ${data.additional_bins}, ${JSON.stringify(data.properties)}::jsonb)
    ON CONFLICT (submission_id) DO UPDATE SET submission_id = e.submission_id
      WHERE to_jsonb(e) @> ${JSON.stringify(data)}::jsonb
        AND e.properties = EXCLUDED.properties
    RETURNING id, status, stripe_customer_id, setup_id, consent_at`;
  if (!row) throw new RequestError('These details have changed. Please restart signup.', 409);
  if (row.status !== 'awaiting_card') return { success: true };
  if (Date.now() - new Date(row.consent_at).getTime() > 23 * 3600000) {
    throw new RequestError('This form has expired. Refresh to start again.', 409);
  }
  // A public email address never grants access to an existing Stripe customer.
  const metadata = {
    enrollment: row.id, plan: data.plan,
    property_count: String(data.properties.length),
    monthly_price: (data.properties[0].monthly_cents / 100).toFixed(2),
    monthly_price_total: (data.monthly_cents / 100).toFixed(2)
  };
  const customer = row.stripe_customer_id || (await stripe.customers.create({
    email: data.email, phone: data.phone, name: data.first_name + ' ' + data.last_name, metadata
  }, { idempotencyKey: 'ytt/customer/' + row.id })).id;
  const intent = row.setup_id ? await stripe.setupIntents.retrieve(row.setup_id) :
    await stripe.setupIntents.create({
      customer, usage: 'off_session', allowed_payment_method_types: ['card'],
      metadata, description: 'Your Trash Day Team • service area review'
    }, { idempotencyKey: 'ytt/setup/' + row.id });
  if (!row.setup_id) {
    await sql`UPDATE ytt_enrollments SET stripe_customer_id = ${customer}, setup_id = ${intent.id}
      WHERE id = ${row.id} AND setup_id IS NULL`;
  }
  if (intent.status === 'succeeded') return complete({ sql, stripe }, intent.id);
  if (intent.status === 'canceled') throw new RequestError('Card setup expired. Please refresh to start again.', 409);
  return { client_secret: intent.client_secret };
}

async function complete({ sql, stripe }, setupId, submissionId = null) {
  const [row] = await sql`SELECT * FROM ytt_enrollments WHERE setup_id = ${setupId}
    AND (${submissionId}::uuid IS NULL OR submission_id = ${submissionId}::uuid)`;
  if (!row) {
    if (!submissionId) return; // Unrelated Stripe event.
    throw new RequestError('Unknown submission.', 404);
  }
  if (row.status !== 'awaiting_card') return { success: true };
  const intent = await stripe.setupIntents.retrieve(setupId, { expand: ['payment_method'] });
  const method = intent.payment_method;
  if (intent.status !== 'succeeded' || intent.usage !== 'off_session' || intent.customer !== row.stripe_customer_id ||
      intent.metadata.enrollment !== row.id || method?.customer !== intent.customer || !method.card || !method.id) {
    throw new RequestError('Your card is still unconfirmed. Please retry or call 843-955-3132.', 409);
  }
  const summary = method.card.brand + ' •••• ' + method.card.last4;
  await sql`UPDATE ytt_enrollments SET payment_method_id = ${method.id}, card_summary = ${summary},
    status = ${pending}, enrolled_at = now(), updated_at = now()
    WHERE id = ${row.id} AND status = 'awaiting_card'`;
  await markLeadConverted(sql, row.submission_id);
  return { success: true };
}

module.exports = { normalize, validDate, prepare, complete, pending };
