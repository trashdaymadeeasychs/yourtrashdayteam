'use strict';

// Run against the production build using a local origin. No external requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { plans, quote } = require('../assets/js/plans');

async function checkQuotes(page) {
  const rows = await page.locator('[data-quote]').evaluate(builder => {
    const results = [];
    const get = selector => builder.querySelector(selector);
    const town = get('#pb-town');
    for (const plan of builder.querySelectorAll('[name=quote_plan]')) {
      plan.checked = true;
      for (const bins of builder.querySelectorAll('[name=quote_bins]')) {
        bins.checked = true;
        for (const day of builder.querySelectorAll('[name=quote_day]')) {
          day.checked = true;
          for (const area of town.options) {
            town.value = area.value;
            town.dispatchEvent(new Event('change', { bubbles:true }));
            results.push({
              plan:plan.value, bins:Number(bins.value), day:day.value, area:area.value,
              amount:get('[data-quote-amount]').textContent,
              sms:new URL(get('[data-quote-sms]').href).searchParams.get('body'),
              areaText:get('[data-quote-area]').hidden ? '' : get('[data-quote-area]').textContent
            });
          }
        }
      }
    }
    return results;
  });
  assert.equal(rows.length, 3 * 4 * 8 * 9);
  for (const row of rows) {
    const {plan, bins, area, day, amount, sms, areaText} = row;
    const cost = '$' + quote(plan, [bins]).total / 100;
    assert.equal(amount, cost + (bins === 4 && plan !== 'combo' ? '+' : ''));
    assert.ok(sms.includes(plans[plan].name) && sms.includes('(' + amount + ' per month)'));
    assert.ok(sms.includes(day === 'Not sure' ? 'not sure' : day));
    if (!area) assert.equal(areaText, '');
    else if (area === 'other') assert.ok(areaText.includes('may not service') && sms.includes('Can you service'));
    else assert.ok(areaText.includes(area) && sms.includes(area));
  }
  console.log(rows.length + ' hero quote combinations passed');
}

async function run() {
  const browser = await chromium.launch({channel: 'chrome', headless: true});
  try {
    for (const [width, plan, bins, total] of [[1440,'wash',3,3500],[834,'valet',4,5900],[390,'combo',5,7000],[320,'wash',1,2500]]) {
      const page = await browser.newPage({ viewport: {width, height: 940}, reducedMotion:'reduce' });
      const errors = [];
      const submissions = [];
      page.setDefaultTimeout(6000);
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.host === 'js.stripe.com') {
          return route.fulfill({ contentType:'application/javascript', body: `
            window.Stripe = () => ({
              elements: ({clientSecret}) => {
                if (clientSecret !== 'test-secret') throw Error('Setup missing');
                return {create: type => {
                  if (type !== 'payment') throw Error('Payment Element required');
                  let ready;
                  return {on: (name,fn) => {if(name==='ready') ready=fn;}, mount: readyNow => ready(), destroy: () => {}};
                }};
              },
              confirmSetup: async () => ({setupIntent:{id:'seti_local',status:'succeeded'}})
            });` });
        }
        if (url.host !== 'localhost') return route.abort();
        if (url.pathname.endsWith('partner-config')) return route.fulfill({json:{stripe_publishable_key:'pk_test_local'}});
        if (url.pathname.endsWith('partner-lead')) return route.fulfill({json:{}});
        if (url.pathname.endsWith('partner-signup')) {
          const data = request.postDataJSON();
          submissions.push(data);
          return route.fulfill({json:data.action ? {success:true} : {client_secret:'test-secret'}});
        }
        if (url.pathname.endsWith('enrollment-admin')) {
          if (request.postDataJSON().action === 'login') return route.fulfill({json:{token:'mock'}});
          return route.fulfill({json:{rows:[{
            id:'test',status:'pending_service_area_approval',first_name:'Alex',last_name:'Smith',
            plan, monthly_cents:total, properties:[{address:'101 Example St, Charleston', number_of_bins:bins,notes:'<b>Gate</b>'}],
            enrolled_at:'2026-01-01',card_summary:'visa •••• 4242'
          }],today:'2026-01-01',live:false}});
        }
        const file = path.join('dist',url.pathname,url.pathname.endsWith('/') ? 'index.html' : '');
        if (!fs.existsSync(file)) return route.abort();
        return route.fulfill({path:file});
      });
      await page.goto('http://localhost/');
      assert.deepEqual(errors, []);
      if (width === 1440) await checkQuotes(page);
      await page.locator('label:has(input[name=quote_plan][value=' + plan + '])').click();
      await page.locator('label:has(input[name=quote_bins][value="' + Math.min(bins,4) + '"])').click();
      await page.locator('label:has(input[name=quote_day][value=Monday])').click();
      await page.selectOption('#pb-town', 'Charleston');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (process.env.QA_SCREENSHOTS) {
        await page.locator('.hero').screenshot({path:path.join(process.env.QA_SCREENSHOTS,'hero-' + width + '.png')});
      }
      await page.click('[data-quote-book]');
      assert.equal(await page.inputValue('#plan'), plan);
      assert.equal(await page.inputValue('#number_of_bins'), String(Math.min(bins,4)));
      assert.equal(await page.inputValue('input[name=trash_pickup_day]:checked'), 'Monday');
      assert.equal(await page.textContent('#summary-total'), '$' + total / 100 + '/month');
      assert.equal(submissions.length, 0);
      if (width === 1440) {
        await page.locator('label:has(input[name=quote_day][value="Not sure"])').click();
        await page.click('[data-quote-book]');
        assert.equal(await page.locator('input[name=trash_pickup_day]:checked').count(), 0);
      }
      await page.locator('#pricing').scrollIntoViewIfNeeded();
      await page.locator('.plan.is-in').first().waitFor();
      const boxes = await page.locator('.plan').evaluateAll(nodes => nodes.map(n => {
        const {x,y,width,height} = n.getBoundingClientRect();
        return {x,y,width,height,button:n.querySelector('a').getBoundingClientRect().y};
      }));
      assert.equal(boxes.length,3);
      for (const b of boxes) assert.ok(b.x >= 0 && b.x + b.width <= width, JSON.stringify(boxes));
      if (width >= 800) {
        for (const b of boxes) {
          assert.equal(b.height, boxes[0].height);
          assert.equal(b.button, boxes[0].button);
        }
      } else assert.ok(boxes[1].y >= boxes[0].y + boxes[0].height && boxes[2].y > boxes[1].y);
      if (process.env.QA_SCREENSHOTS) await page.locator('#pricing').screenshot({ path: path.join(process.env.QA_SCREENSHOTS,'pricing-' + width + '.png') });
      await page.locator('[data-plan="' + plan + '"]').click();
      assert.equal(await page.inputValue('#plan'),plan);
      await page.fill('#address','101 Example Street, Charleston SC 29401');
      await page.fill('#number_of_bins',String(bins));
      await page.locator('label:has(input[name=trash_pickup_day][value=Monday])').click();
      await page.fill('#notes','By the garage');
      assert.match(await page.textContent('#plan-quote'), new RegExp(total / 100 + '/month'));
      if (width === 1440) {
        await page.click('#add-property');
        await page.fill('#number_of_bins_2','2');
        assert.match(await page.textContent('#plan-quote'), /65\/month/);
        await page.click('.remove-property');
      }
      await page.click('[data-go="2"].step-next');
      for (const [id,value] of Object.entries({first_name:'Alex',last_name:'Smith',email:'test@example.org',phone:'8435550100'})) {
        await page.fill('#' + id,value);
      }
      await page.click('[data-go="3"]');
      assert.equal(submissions.length,0);
      await page.check('#billing_consent');
      await page.click('[data-go="3"]');
      await page.waitForSelector('#submit-btn:enabled');
      assert.equal(await page.textContent('#summary-total'),'$' + total / 100 + '/month');
      assert.equal(submissions[0].monthly_cents,quote(plan,[bins]).total);
      assert.equal(submissions[0].plan,plan);
      assert.equal(submissions[0].billing_consent,true);
      await page.click('#submit-btn');
      await page.waitForSelector('.wizard.is-done');
      assert.equal(submissions[1].action,'complete');
      assert.deepEqual(errors,[]);
      await page.goto('http://localhost/admin/');
      await page.fill('#email','admin@example.org');
      await page.click('#sign-in');
      await page.fill('#code','12345678');
      await page.click('#sign-in');
      await page.waitForSelector('#entries article');
      assert.equal(await page.locator('#entries b').count(),0);
      assert.equal(await page.locator('button:text("Activate subscription")').count(),0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      assert.deepEqual(errors,[]);
      await page.close();
      console.log(width + 'px • ' + plan + ' passed');
    }
  } finally { await browser.close(); }
}
run().catch(error => {console.error(error); process.exitCode = 1;});
