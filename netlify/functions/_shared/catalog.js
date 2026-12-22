'use strict';

const { plans, quote, binPrice } = require('../../../assets/js/plans');

const catalog = { ...plans, bin: { name: 'Additional Bin', base: binPrice } };
const lookup = key => 'ytt_' + key + '_monthly_v1';

async function findPrice(stripe, key) {
  const { data } = await stripe.prices.list({ lookup_keys: [lookup(key)], active: true, expand: ['data.product'] });
  if (!data.length) return null;
  const price = data[0];
  if (data.length !== 1 || !price.product.active || price.product.name !== catalog[key].name ||
      price.currency !== 'usd' || price.unit_amount !== catalog[key].base ||
      price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== 'licensed' || price.billing_scheme !== 'per_unit' || price.transform_quantity) {
    throw new Error('Unexpected Stripe price for ' + key);
  }
  return price.id;
}

async function subscriptionItems(stripe, row) {
  const current = quote(row.plan, row.properties.map(p => p.number_of_bins));
  if (current.total !== row.monthly_cents || current.additional !== row.additional_bins) {
    throw new Error('Price does not match authorization.');
  }
  const items = [{ price: await findPrice(stripe, row.plan), quantity: row.properties.length }];
  if (current.additional) items.push({ price: await findPrice(stripe, 'bin'), quantity: current.additional });
  if (items.some(item => !item.price)) throw new Error('Missing Stripe price.');
  return items;
}

module.exports = { catalog, lookup, findPrice, subscriptionItems };
