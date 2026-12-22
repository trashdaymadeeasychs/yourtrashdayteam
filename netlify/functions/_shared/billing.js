'use strict';

const { RequestError } = require('./runtime');
const { validDate, pending } = require('./enrollment');
const { subscriptionItems } = require('./catalog');

const today = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());

// 9 a.m. in Charleston on the approved date, including daylight saving time.
function startTime(date) {
  const noonUTC = new Date(date + 'T12:00Z');
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23'
  }).format(noonUTC));
  return noonUTC.getTime() / 1000 + (9 - hour) * 3600;
}

function checkStart(date) {
  if (!validDate(date) || date < today() || startTime(date) > Date.now() / 1000 + 365 * 86400) {
    throw new RequestError('Select today or a future date within one year, Charleston time.');
  }
}

async function review({ sql, actor }, { id, action, start_date, question, revision }) {
  if (!['approve','decline','information','date'].includes(action)) throw new RequestError('Unknown action.');
  const info = action === 'information';
  if (info && (typeof question !== 'string' || !question.trim() || question.length > 500)) {
    throw new RequestError('Enter a question up to 500 characters.');
  }
  const setDate = action === 'approve' || action === 'date';
  if (setDate) checkStart(start_date);
  const target = { approve: 'approved', information: 'needs_information', decline: 'declined' }[action];
  const [row] = await sql`UPDATE ytt_enrollments SET
    status = COALESCE(${target || null}, status),
    information_request = ${info ? question.trim() : null},
    start_date = CASE WHEN ${setDate} THEN ${setDate ? start_date : null}::date ELSE start_date END,
    approved_at = CASE WHEN ${action === 'approve'} THEN now() ELSE approved_at END,
    approved_by = CASE WHEN ${action === 'approve'} THEN ${actor || null} ELSE approved_by END,
    revision = revision + 1, updated_at = now()
    WHERE id = ${id} AND revision = ${revision}
      AND (status IN (${pending}, 'needs_information') OR (status = 'approved' AND ${action === 'date'}))
      AND NOT (status = 'needs_information' AND ${info})
      AND activation_attempted_at IS NULL AND payment_method_id IS NOT NULL
    RETURNING status`;
  if (!row) throw new RequestError('This enrollment changed. Refresh to review it again.', 409);
  return row;
}

function billingState(sub) {
  const invoice = sub.latest_invoice;
  const status = {
    canceled: 'canceled', incomplete_expired: 'expired', paused: 'paused',
    trialing: 'scheduled', active: 'active'
  }[sub.status];
  if (status && status !== 'active') return status;
  if (invoice?.status === 'open' && invoice.amount_remaining > 0) {
    if (invoice.last_finalization_error || invoice.attempt_count > 0 || sub.status !== 'active') {
      return 'payment_failed';
    }
  }
  return status || 'payment_failed';
}

// Always read current Stripe state. Revision checks prevent an older read from
// overwriting a concurrent webhook. Never create a subscription from a webhook.
async function syncSubscription({ sql, stripe }, id, eventType, invoiceId) {
  const [row] = await sql`SELECT id, revision, stripe_customer_id, invoice_id, status
    FROM ytt_enrollments WHERE subscription_id = ${id} AND approved_at IS NOT NULL`;
  if (!row) return;
  const sub = await stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
  if (sub.customer !== row.stripe_customer_id || sub.metadata.enrollment !== row.id) throw new Error('Ownership mismatch');
  const invoice = sub.latest_invoice;
  let status = billingState(sub);
  if (status === 'payment_failed' && invoice?.status === 'open' &&
      ((eventType === 'invoice.payment_action_required' && invoice?.id === invoiceId) ||
       (row.invoice_id === invoice?.id && row.status === 'authentication_required'))) status = 'authentication_required';
  const issue = {
    authentication_required: 'Customer authentication required. Check the Stripe invoice.',
    payment_failed: 'Payment incomplete. Review the Stripe invoice before providing service.',
    expired: 'First payment expired. Review in Stripe before taking further action.'
  }[status] || null;
  const [result] = await sql`UPDATE ytt_enrollments SET status = ${status},
    invoice_id = ${invoice?.id || null}, invoice_url = ${invoice?.hosted_invoice_url || null},
    last_error = ${issue}, updated_at = now(), revision = revision + 1
    WHERE id = ${row.id} AND revision = ${row.revision} RETURNING status`;
  if (!result) throw new RequestError('Concurrent billing update. Retry shortly.', 409);
  return result;
}

async function activate(ctx, { id, revision }) {
  const { stripe, sql } = ctx;
  const [record] = await sql`SELECT *, start_date::text AS start_day FROM ytt_enrollments
    WHERE id = ${id} AND revision = ${revision} AND approved_at IS NOT NULL AND subscription_id IS NULL
      AND (status IN ('approved','activation_failed')
        OR (status = 'activating' AND updated_at < now() - interval '2 minutes'))`;
  if (!record) throw new RequestError('Approve this enrollment first, or refresh to see its current status.', 409);
  let params = record.activation_params;
  if (!params) {
    checkStart(record.start_day);
    const card = await stripe.paymentMethods.retrieve(record.payment_method_id);
    if (!card.card || card.customer !== record.stripe_customer_id) throw new RequestError('Saved card is no longer available.');
    const items = await subscriptionItems(stripe, record);
    params = {
      customer: record.stripe_customer_id, default_payment_method: record.payment_method_id,
      items, collection_method: 'charge_automatically', off_session: true, payment_behavior: 'allow_incomplete',
      metadata: { enrollment: record.id, plan: record.plan }
    };
    if (record.start_day > today()) params.trial_end = startTime(record.start_day);
  }
  // Freeze the parameters before calling Stripe. After a lost HTTP response the
  // only permitted retry is the same operation with the same parameters and key.
  const [claim] = await sql`UPDATE ytt_enrollments SET status = 'activating', updated_at = now(),
    activated_by = ${ctx.actor || null},
    activation_params = ${JSON.stringify(params)}::jsonb, last_error = NULL, revision = revision + 1,
    activation_attempted_at = COALESCE(activation_attempted_at, now())
    WHERE id = ${id} AND revision = ${revision} AND approved_at IS NOT NULL AND subscription_id IS NULL
    RETURNING activation_attempted_at, revision`;
  if (!claim) throw new RequestError('Activation already in progress.', 409);
  let sub;
  try {
    // Do not replay a key after Stripe's retention window. Reconcile instead.
    if (Date.now() - new Date(claim.activation_attempted_at).getTime() > 23 * 3600000) {
      const list = await stripe.subscriptions.list({ customer: params.customer, status: 'all', limit: 100 });
      sub = list.data.find(s => s.metadata.enrollment === id);
      if (!sub) throw new Error('Manual reconciliation required.');
    } else {
      sub = await stripe.subscriptions.create(params, { idempotencyKey: 'ytt/subscription/' + id });
    }
    await sql`UPDATE ytt_enrollments SET subscription_id = ${sub.id}, updated_at = now()
      WHERE id = ${id} AND revision = ${claim.revision} AND subscription_id IS NULL`;
  } catch (error) {
    const reason = error.code && /^[a-z_]{1,70}$/.test(error.code) ? error.code : 'Check Stripe before retrying';
    await sql`UPDATE ytt_enrollments SET status = 'activation_failed', last_error = ${reason},
      updated_at = now(), revision = revision + 1 WHERE id = ${id}
      AND revision = ${claim.revision} AND subscription_id IS NULL`;
    throw new RequestError('Could not confirm activation. Refresh and review Stripe before retrying.', 502);
  }
  return syncSubscription(ctx, sub.id);
}

module.exports = { review, activate, syncSubscription, today, startTime };
