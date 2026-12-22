'use strict';

const { signIn, authorize } = require('./_shared/auth');
const { RequestError, readJson, services, failure, respond } = require('./_shared/runtime');
const { LEAD_ID_RE } = require('./_shared/leads');
const { review, activate, syncSubscription, today } = require('./_shared/billing');

async function admin(ctx, data) {
  const { sql } = ctx;
  if (data.action === 'list') {
    const id = data.id || null;
    if (id && !LEAD_ID_RE.test(id)) throw new RequestError('Unknown enrollment.');
    const page = Number.isSafeInteger(data.page) && data.page >= 0 ? data.page : 0;
    const rows = await sql`SELECT id, first_name, last_name, company_name, customer_type, email, phone,
      properties, plan, monthly_cents, additional_bins, status, enrolled_at, start_date::text, approved_at,
      card_summary, subscription_id, invoice_id, last_error, information_request, revision,
      (SELECT string_agg(kind, ', ') FROM ytt_mail WHERE enrollment_id = e.id
        AND last_error IS NOT NULL AND message_id IS NULL) AS mail_errors
      FROM ytt_enrollments e WHERE enrolled_at IS NOT NULL AND (${id}::uuid IS NULL OR id = ${id}::uuid)
      ORDER BY enrolled_at DESC, id LIMIT 21 OFFSET ${page * 20}`;
    return { rows: rows.slice(0, 20), more: rows.length > 20, today: today(), live: ctx.live };
  }
  if (!LEAD_ID_RE.test(data.id) || !Number.isSafeInteger(data.revision)) throw new RequestError('Invalid review request.');
  if (data.action === 'activate') return activate(ctx, data);
  if (data.action === 'sync') {
    const [row] = await sql`SELECT subscription_id FROM ytt_enrollments WHERE id = ${data.id}`;
    if (!row?.subscription_id) throw new RequestError('No Stripe subscription.');
    return syncSubscription(ctx, row.subscription_id);
  }
  return review(ctx, data);
}

exports.handler = async event => {
  try {
    const header = event.headers?.authorization || event.headers?.Authorization;
    if (!header && !event.body) return respond(401, { error: 'Admin access required.' });
    const data = readJson(event);
    if (['code','login'].includes(data.action)) return respond(200, await signIn(services(), data));
    if (!header) return respond(401, { error: 'Admin access required.' });
    const ctx = services();
    ctx.actor = await authorize(ctx, header, data.action === 'logout');
    if (data.action === 'logout') return respond(200, {});
    return respond(200, await admin(ctx, data));
  } catch (error) {
    return failure(error);
  }
};
exports.admin = admin;
