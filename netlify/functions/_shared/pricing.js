'use strict';

const { quote } = require('../../../assets/js/plans');

// Save each address's price at enrollment, so notifications don't need to
// recalculate historical orders or assume extra bins are pooled across homes.
function priceProperties(plan, properties) {
  return properties.map(property => {
    const { total, additional } = quote(plan, [property.number_of_bins]);
    return { ...property, monthly_cents: total, additional_bins: additional };
  });
}

function describePropertyPrice(property) {
  const count = property.number_of_bins;
  const label = count + (count === 1 ? ' bin' : ' bins');
  if (!Number.isInteger(property.monthly_cents)) return label; // Existing enrollments.
  const extra = property.additional_bins;
  const detail = extra ? ' (' + extra + ' additional)' : '';
  return label + detail + ' · $' + property.monthly_cents / 100 + '/month';
}

module.exports = { priceProperties, describePropertyPrice };
