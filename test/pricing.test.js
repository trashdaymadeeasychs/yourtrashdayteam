'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const vm = require('node:vm');
const { normalize } = require('../netlify/functions/_shared/enrollment');
const { priceProperties, describePropertyPrice } = require('../netlify/functions/_shared/pricing');
const { compose } = require('../netlify/functions/_shared/mail');

test('the hero and signup use the same prices as the server for all valid counts', () => {
  const browser = {};
  vm.runInNewContext(readFileSync('assets/js/plans.js', 'utf8'), browser);
  const expected = {
    wash: n => 2500 + (n - 1) * 500,
    valet: n => 4900 + Math.max(n - 2, 0) * 500,
    combo: () => 7000
  };
  for (const [plan, amount] of Object.entries(expected)) {
    for (let n = 1; n <= 30; n++) {
      const [server] = priceProperties(plan, [{ number_of_bins: n }]);
      assert.equal(server.monthly_cents, amount(n));
      assert.equal(browser.TrashPricing.quote(plan, [n]).total, server.monthly_cents);
    }
  }
});

test('the server ignores submitted per-property prices, counts and allowances', () => {
  const address = {
    address: '101 Example Road', number_of_bins: 3, trash_pickup_day: 'Monday',
    monthly_cents: 1, additional_bins: 0
  };
  const row = normalize({
    ...address, submission_id: randomUUID(), first_name: 'Alex', last_name: 'Jones',
    email: 'alex@example.org', phone: '843-555-0101', plan: 'valet', billing_consent: true,
    monthly_cents: 11300, additional_properties: [{ ...address, address: '202 Example Road', number_of_bins: 4 }]
  });
  assert.equal(row.additional_bins, 3);
  assert.equal(row.properties[0].monthly_cents, 5400);
  assert.equal(row.properties[1].monthly_cents, 5900);
  assert.equal(row.properties[1].additional_bins, 2);
  assert.equal(row.monthly_cents, 11300);
});

test('notification items use saved amounts and do not reprice older enrollments', () => {
  assert.equal(describePropertyPrice({number_of_bins: 2}), '2 bins');
  assert.equal(describePropertyPrice({number_of_bins: 1, monthly_cents: 2500}), '1 bin · $25/month');
  assert.equal(describePropertyPrice({number_of_bins: 3, monthly_cents: 5400, additional_bins: 1}),
    '3 bins (1 additional) · $54/month');
});

test('review email itemizes the two properties and the full authorized amount', () => {
  const row = {
    id: randomUUID(), email: 'alex@example.org', first_name: 'Alex', last_name: 'Jones',
    plan: 'wash', monthly_cents: 6000,
    properties: priceProperties('wash', [
      {address: '101 Example Road', number_of_bins: 1},
      {address: '202 Example Road', number_of_bins: 3}
    ])
  };
  const {html} = compose(row, {kind:'review'}, {mail:{recipients:['admin@example.org']}, site:'https://example.org'});
  assert.ok(html.includes('Monthly Trash Bin Washing · $60/month'));
  assert.ok(html.includes('101 Example Road · 1 bin · $25/month'));
  assert.ok(html.includes('202 Example Road · 3 bins (2 additional) · $35/month'));
});
