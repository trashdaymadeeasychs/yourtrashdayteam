'use strict';

// Shared by the browser and Netlify. All amounts are integer US cents.
(function (root) {
  const plans = {
    wash: { name: 'Monthly Trash Bin Washing', base: 2500, included: 1 },
    valet: { name: 'Weekly Trash Valet', base: 4900, included: 2 },
    combo: { name: 'Combo Service', base: 7000, included: null }
  };
  const binPrice = 500;

  function quote(plan, counts) {
    if (!Object.hasOwn(plans, plan) || !Array.isArray(counts) || !counts.length || counts.length > 20) {
      throw new Error('Select a plan for 1 to 20 properties.');
    }
    const { base, included } = plans[plan];
    let additional = 0;
    for (const bins of counts) {
      if (!Number.isInteger(bins) || bins < 1 || bins > 30) throw new Error('Enter 1 to 30 bins per property.');
      if (included !== null) additional += Math.max(0, bins - included);
    }
    return { additional, total: base * counts.length + additional * binPrice };
  }

  const pricing = { plans, quote, binPrice };
  if (typeof module !== 'undefined') module.exports = pricing;
  else root.TrashPricing = pricing;
})(globalThis);
