'use strict';

const { plans } = require('../../../assets/js/plans');
const { describePropertyPrice } = require('./pricing');
const { sendSignupNotification } = require('./signup-notification');

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function compose(row, job, ctx) {
  const review = job.kind === 'review';
  const name = escape(row.first_name + ' ' + row.last_name);
  const amount = '$' + row.monthly_cents / 100 + '/month';
  const summary = '<strong>' + plans[row.plan].name + ' · ' + amount + '</strong>';
  const properties = row.properties.map(p => '<li>' + escape(p.address) + ' · ' +
    escape(describePropertyPrice(p)) + '</li>').join('');
  const start = row.start_day && new Date(row.start_day + 'T12:00Z').toLocaleDateString('en-US', {
    timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric'
  });
  const invoice = /^https:\/\/invoice\.stripe\.com\//.test(job.detail) ?
    '<a href="' + escape(job.detail) + '">Review your invoice securely with Stripe</a>.' : 'Please call us for help.';
  const messages = {
    received: ['We received your enrollment', 'Stripe has securely saved your card. We’re checking your service address. We have not processed a payment. We’ll confirm your start date before monthly billing begins.'],
    review: ['Service area review needed', name + ' · ' + escape(row.company_name) + '<br>' +
      escape(row.phone) + ' · ' + escape(row.email) + '<br><a href="' + escape(ctx.site) +
      '/admin/?id=' + row.id + '">Review enrollment and verify service area</a>'],
    approved: ['Your service is approved', 'Your service starts ' + start +
      '. We bill your saved card $' + row.monthly_cents / 100 + ' on that date and monthly thereafter until you pause or cancel.'],
    declined: ['An update about your service area', 'Thank you for considering us. Unfortunately, we can’t serve your address right now. No payment has been processed.'],
    information: ['We need a few more details', 'Please reply to help us confirm your address. No payment has been processed.<br><br>' + escape(job.detail)],
    payment: ['Your service payment needs attention', 'Your bank may need confirmation or an updated payment method. ' + invoice]
  };
  const [subject, text] = messages[job.kind];
  return {
    config: review ? ctx.mail : { ...ctx.mail, recipients: [row.email] },
    replyTo: review ? row.email : ctx.mail.recipients[0],
    idempotencyKey: 'ytt/' + job.dedupe_key,
    subject: subject + ' | Your Trash Day Team',
    html: '<div style="font:16px/1.6 Arial,sans-serif;color:#122440;max-width:580px"><h2>' +
      subject + '</h2><p>' + (review ? '' : 'Hi ' + escape(row.first_name) + ',</p><p>') +
      text + '</p><p>' + summary + '</p><ul>' + properties +
      '</ul><p>Your Trash Day Team · <a href="tel:8439553132">843-955-3132</a></p></div>'
  };
}

async function drain(ctx, send = sendSignupNotification) {
  const { sql } = ctx;
  // A lease survives function timeouts. Only one worker may claim each message.
  const jobs = await sql`UPDATE ytt_mail SET retry_at = now() + interval '5 minutes', attempts = attempts + 1
    WHERE id IN (SELECT id FROM ytt_mail WHERE message_id IS NULL AND retry_at <= now()
      ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING *`;
  for (const job of jobs) {
    try {
      const [row] = await sql`SELECT *, start_date::text AS start_day FROM ytt_enrollments WHERE id = ${job.enrollment_id}`;
      const obsolete = (job.kind === 'payment' && (!['authentication_required','payment_failed'].includes(row.status) ||
          !job.dedupe_key.endsWith('/' + row.invoice_id))) ||
        (job.kind === 'information' && row.status !== 'needs_information') ||
        (['received','review'].includes(job.kind) && !['pending_service_area_approval','needs_information'].includes(row.status)) ||
        (job.kind === 'approved' && ['canceled','expired'].includes(row.status));
      const result = obsolete ? { messageId: 'superseded' } : await send(compose(row, job, ctx));
      await sql`UPDATE ytt_mail SET message_id = ${result.messageId}, last_error = NULL WHERE id = ${job.id}`;
    } catch (error) {
      console.error('Enrollment email needs retry', job.id, error.name);
      await sql`UPDATE ytt_mail SET last_error = 'Delivery failed',
        retry_at = now() + make_interval(mins => LEAST(60, attempts * 2)) WHERE id = ${job.id}`;
    }
  }
}

module.exports = { compose, drain };
