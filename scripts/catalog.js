'use strict';

const Stripe = require('stripe');
const { catalog, lookup, findPrice } = require('../netlify/functions/_shared/catalog');

async function check() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!/^(sk|rk)_(live|test)_/.test(key)) throw new Error('Set a server-side Stripe key.');
  const create = process.argv.includes('--create');
  if (create && key.includes('_live_')) throw new Error('Creation is restricted to Stripe test mode.');
  const stripe = new Stripe(key);
  for (const [code, plan] of Object.entries(catalog)) {
    let id = await findPrice(stripe, code);
    if (!id && create) {
      await stripe.prices.create({
        product_data: { name: plan.name }, lookup_key: lookup(code), unit_amount: plan.base,
        currency: 'usd', recurring: { interval: 'month' }
      }, { idempotencyKey: 'catalog/' + lookup(code) });
      id = await findPrice(stripe, code);
    }
    if (!id) throw new Error('Missing price ' + lookup(code));
    console.log(lookup(code), 'verified');
  }
}
check().catch(error => { console.error(error.message); process.exitCode = 1; });
