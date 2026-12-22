'use strict';

const { services, respond, failure } = require('./_shared/runtime');
const { complete } = require('./_shared/enrollment');
const { syncSubscription } = require('./_shared/billing');

async function processEvent(ctx, event) {
  const obj = event.data.object;
  if (event.type === 'setup_intent.succeeded') return complete(ctx, obj.id);
  if (['customer.subscription.created','customer.subscription.updated','customer.subscription.deleted',
       'customer.subscription.paused','customer.subscription.resumed'].includes(event.type)) {
    return syncSubscription(ctx, obj.id, event.type);
  }
  if (['invoice.paid','invoice.payment_failed','invoice.payment_action_required','invoice.finalization_failed'].includes(event.type)) {
    const sub = obj.parent?.subscription_details?.subscription || obj.subscription;
    if (sub) return syncSubscription(ctx, typeof sub === 'string' ? sub : sub.id, event.type, obj.id);
  }
}

function verify(event, ctx, secret) {
  const raw = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
  const signed = ctx.stripe.webhooks.constructEvent(raw, event.headers['stripe-signature'] || event.headers['Stripe-Signature'], secret);
  if (signed.livemode !== ctx.live) throw new Error('Wrong mode');
  return signed;
}

exports.handler = async event => {
  if (event.httpMethod !== 'POST') return respond(405, {});
  const ctx = services();
  let signed;
  try {
    signed = verify(event, ctx, process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return respond(400, { error: 'Invalid signature or mode.' });
  }
  try {
    await processEvent(ctx, signed);
    return respond(200, { received: true });
  } catch (error) {
    return failure(error);
  }
};
exports.processEvent = processEvent;
exports.verify = verify;
