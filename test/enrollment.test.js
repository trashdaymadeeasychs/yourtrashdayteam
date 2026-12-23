'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const Stripe = require('stripe');
const { normalize, prepare, complete, pending } = require('../netlify/functions/_shared/enrollment');
const { review, activate, today, startTime } = require('../netlify/functions/_shared/billing');
const { drain } = require('../netlify/functions/_shared/mail');
const { processEvent, verify } = require('../netlify/functions/stripe-webhook');
const { handler, admin } = require('../netlify/functions/enrollment-admin');
const { quote } = require('../assets/js/plans');
const { catalog, lookup } = require('../netlify/functions/_shared/catalog');

let db;
const sql = async (parts, ...args) => {
  const query = parts.reduce((text,part,i) => text + (i ? '$' + i : '') + part, '');
  return (await db.query(query,args)).rows;
};
before(async () => {
  db = new PGlite();
  await db.exec("CREATE TABLE partner_service_signups (id int PRIMARY KEY, status text); INSERT INTO partner_service_signups VALUES (1,'legacy');");
  const ddl = readFileSync('migrations/001_enrollments.sql','utf8');
  await db.exec(ddl);
  await db.exec(ddl);
});
after(async () => {
  assert.deepEqual(await sql`SELECT * FROM partner_service_signups`, [{id:1,status:'legacy'}]);
  await db.close();
});

function input(plan = 'wash', bins = 1) {
  return {
    first_name:'Alex', last_name:'Jones', phone:'843-555-0130', email:randomUUID() + '@example.org',
    address:'101 Example Drive, Charleston SC', trash_pickup_day:'Monday', number_of_bins:bins,
    plan, billing_consent:true, submission_id:randomUUID(), monthly_cents:quote(plan,[bins]).total
  };
}

// Deliberately no invoice, PaymentIntent, charge, customer-list or customer-update APIs.
function local() {
  const calls = [];
  const id = randomUUID().replaceAll('-', '');
  let intent, sub;
  const customer = 'cus_' + id;
  const method = { id:'pm_' + id, customer, card:{ brand:'visa', last4:'4242' } };
  const stripe = {
    customers: { create: async (args, opts) => { calls.push(['customer',args,opts]); return {id:customer}; } },
    setupIntents: {
      create: async (args, opts) => {
        calls.push(['setup',args,opts]);
        intent = { id:'seti_' + id, client_secret:'mock', status:'requires_payment_method', ...args };
        return intent;
      },
      retrieve: async key => { assert.equal(key,intent.id); return intent; }
    },
    paymentMethods: { retrieve: async key => { assert.equal(key,method.id); return method; } },
    prices: { list: async ({lookup_keys}) => {
      const key = Object.keys(catalog).find(k => lookup(k) === lookup_keys[0]);
      return {data:[{id:'price_' + key, product:{active:true,name:catalog[key].name}, unit_amount:catalog[key].base,
        currency:'usd', recurring:{interval:'month',interval_count:1,usage_type:'licensed'}, billing_scheme:'per_unit'}]};
    }},
    subscriptions: {
      create: async (args, opts) => {
        calls.push(['subscribe',args,opts]);
        sub = { id:'sub_' + id, customer, metadata:args.metadata, status:args.trial_end ? 'trialing' : 'active',
          latest_invoice:{id:'in_' + id,status:'paid'} };
        return sub;
      },
      retrieve: async key => { assert.equal(key,sub.id); return sub; }
    }
  };
  return {
    sql, calls, stripe, site:'https://example.org', mail:{recipients:['team@example.org']},
    get intent() { return intent; }, get sub() { return sub; },
    confirm() { intent.status = 'succeeded'; intent.payment_method = method; },
    async enroll(data = input()) {
      await prepare(this, normalize(data));
      this.confirm();
      await complete(this, intent.id, data.submission_id);
      return (await sql`SELECT * FROM ytt_enrollments WHERE submission_id = ${data.submission_id}`)[0];
    }
  };
}

test('authoritative price is calculated for each property and rejects malformed orders', () => {
  assert.deepEqual(quote('wash',[1,3]),{additional:2,total:6000});
  assert.deepEqual(quote('valet',[1,4]),{additional:2,total:10800});
  assert.deepEqual(quote('combo',[1,30]),{additional:0,total:14000});
  for (const bad of [{monthly_cents:1}, {billing_consent:1}, {plan:'toString'}, {number_of_bins:2.5},
    {trash_pickup_day:'holiday'}, {additional_properties:[null]}, {number_of_bins:31}, {number_of_bins:true}]) {
    assert.throws(() => normalize({...input(), ...bad}));
  }
});

for (const [plan,bins,total,extra] of [['wash',3,3500,2],['valet',3,5400,1],['combo',3,7000,0]]) {
  test(plan + ' saves a card without billing and requires approval before exactly one activation', async () => {
    const ctx = local();
    const data = normalize(input(plan,bins));
    assert.equal(data.monthly_cents,total);
    assert.equal(data.additional_bins,extra);
    await prepare(ctx,data);
    await prepare(ctx,data);
    await assert.rejects(prepare(ctx,{...data,email:'changed@example.org'}),/restart/);
    assert.deepEqual(ctx.calls.map(c=>c[0]),['customer','setup']);
    assert.equal(ctx.intent.usage,'off_session');
    assert.equal(ctx.intent.metadata.monthly_price_total,(total / 100).toFixed(2));
    assert.deepEqual(ctx.intent.allowed_payment_method_types,['card']);
    assert.equal(ctx.intent.amount,undefined);
    await assert.rejects(complete(ctx,ctx.intent.id,data.submission_id),/unconfirmed/);
    ctx.confirm();
    await assert.rejects(complete(ctx,ctx.intent.id,randomUUID()),/Unknown submission/);
    await processEvent(ctx,{type:'setup_intent.succeeded',data:{object:ctx.intent}});
    await complete(ctx,ctx.intent.id,data.submission_id);
    const id = ctx.intent.metadata.enrollment;
    const [row] = await sql`SELECT * FROM ytt_enrollments WHERE id = ${id}`;
    assert.equal(row.status,pending);
    assert.equal(row.subscription_id,null);
    assert.equal(row.monthly_cents,total);
    assert.equal(row.additional_bins,extra);
    assert.equal(row.properties[0].monthly_cents,total);
    assert.equal(row.card_summary,'visa •••• 4242');
    assert.equal((await sql`SELECT id FROM ytt_mail WHERE enrollment_id = ${id}`).length,2);
    assert.equal((await admin(ctx,{action:'list',id})).rows[0].email,data.email);
    await assert.rejects(activate(ctx,row),/Approve/);
    await assert.rejects(review(ctx,{...row,action:'approve',start_date:'2020-01-01'}),/future/);
    const start_date = plan === 'combo' ? new Date(Date.now()+864000000).toISOString().slice(0,10) : today();
    await review(ctx,{...row,action:'approve',start_date});
    assert.equal(ctx.calls.length,2);
    const attempts = await Promise.allSettled([1,2].map(()=>activate(ctx,{id,revision:1})));
    assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1,JSON.stringify(attempts));
    assert.equal(ctx.calls.length,3);
    const [,params, opts] = ctx.calls[2];
    assert.equal(params.default_payment_method,row.payment_method_id);
    assert.equal(opts.idempotencyKey,'ytt/subscription/' + id);
    assert.equal(params.items[0].price,'price_' + plan);
    assert.equal(params.items[1]?.quantity || 0,extra);
    assert.equal(params.trial_end,plan==='combo' ? startTime(start_date) : undefined);
    const [updated] = await sql`SELECT status FROM ytt_enrollments WHERE id = ${id}`;
    assert.equal(updated.status,plan==='combo' ? 'scheduled' : 'active');
    const sent = [];
    await drain(ctx,async msg => { sent.push(msg); return {messageId:'ok'}; });
    assert.ok(sent.some(m=>m.subject.includes('approved') && m.html.includes('$' + total/100)));
    await drain(ctx,async () => assert.fail('duplicate email'));
  });
}

test('review, information request, decline, durable Resend retry and stale approvals', async () => {
  const ctx = local(), row = await ctx.enroll();
  const sent = [];
  const send = async message => { sent.push(message); return {messageId:'delivered'}; };
  await drain(ctx,async () => { throw new Error('offline'); });
  await sql`UPDATE ytt_mail SET retry_at = now() WHERE message_id IS NULL`;
  await drain(ctx,send);
  assert.ok(sent.some(m=>m.html.includes('/admin/?id=' + row.id)));
  assert.ok(sent.some(m=>m.html.includes('not processed a payment')));
  await review(ctx,{...row,action:'information',question:'Where are the <bins>?'});
  await drain(ctx,send);
  assert.ok(sent.some(m=>m.html.includes('&lt;bins&gt;')));
  await assert.rejects(review(ctx,{...row,action:'approve',start_date:today()}));
  await review(ctx,{...row,revision:1,action:'decline'});
  await drain(ctx,send);
  assert.ok(sent.some(m=>m.html.includes('No payment has been processed')));
  await assert.rejects(activate(ctx,{...row,revision:2}));
  assert.equal(ctx.calls.length,2);
});

test('payment action, out-of-order events and recovery use the Stripe subscription of this enrollment only', async () => {
  const ctx = local(), row = await ctx.enroll();
  await review(ctx,{...row,action:'approve',start_date:today()});
  await activate(ctx,{...row,revision:1});
  ctx.sub.status = 'past_due';
  const inv = ctx.sub.latest_invoice;
  Object.assign(inv,{status:'open',hosted_invoice_url:'https://invoice.stripe.com/i/mock',parent:{subscription_details:{subscription:ctx.sub.id}}});
  const event = {type:'invoice.payment_action_required',data:{object:inv}};
  await processEvent(ctx,event);
  await processEvent(ctx,event);
  const read = async () => (await sql`SELECT status FROM ytt_enrollments WHERE id = ${row.id}`)[0].status;
  assert.equal(await read(),'authentication_required');
  assert.equal((await sql`SELECT id FROM ytt_mail WHERE enrollment_id = ${row.id} AND kind = 'payment'`).length,1);
  ctx.sub.status = 'active';
  inv.status = 'paid';
  await processEvent(ctx,event);
  await processEvent(ctx,{type:'customer.subscription.deleted',data:{object:{id:'sub_legacy'}}});
  assert.equal(await read(),'active');
});

test('missing admin authorization and invalid Stripe signatures fail closed', async () => {
  assert.equal((await handler({httpMethod:'POST',headers:{}})).statusCode,401);
  const stripe = new Stripe('sk_test_local');
  const secret = 'whsec_mock';
  const payload = JSON.stringify({type:'setup_intent.succeeded',livemode:false});
  const signature = stripe.webhooks.generateTestHeaderString({payload,secret});
  const event = {body:Buffer.from(payload).toString('base64'),isBase64Encoded:true,headers:{'stripe-signature':signature}};
  assert.equal(verify(event,{stripe,live:false},secret).type,'setup_intent.succeeded');
  assert.throws(()=>verify(event,{stripe,live:true},secret));
  assert.throws(()=>verify({...event,body:Buffer.from(payload + ' ').toString('base64')},{stripe,live:false},secret));
});

test('admin email allowlist, single-use login, code throttling and logout', async () => {
  const { signIn, authorize } = require('../netlify/functions/_shared/auth');
  const email = 'admin@example.org';
  const ctx = {...local(), admins:[email], authSecret:randomUUID()};
  const sent = [];
  const send = async message => { sent.push(message); };
  await signIn(ctx,{action:'code',email:'other@example.org'},send);
  assert.equal(sent.length,0);
  await signIn(ctx,{action:'code',email},send);
  await signIn(ctx,{action:'code',email},send);
  assert.equal(sent.length,1);
  const code = sent[0].html.match(/\d{8}/)[0];
  await assert.rejects(signIn(ctx,{action:'login',email,code:'00000000'}));
  const {token} = await signIn(ctx,{action:'login',email,code});
  await assert.rejects(signIn(ctx,{action:'login',email,code}));
  const header = 'Bearer ' + token;
  assert.equal(await authorize(ctx,header),email);
  await assert.rejects(authorize({...ctx,admins:[]},header));
  await authorize(ctx,header,true);
  await assert.rejects(authorize(ctx,header));
});

test('duplicate forms cannot both be approved and a failed activation retries with identical Stripe parameters', async () => {
  const ctx = local();
  const data = input('valet',4);
  const first = await ctx.enroll(data);
  const other = await local().enroll({...data,submission_id:randomUUID()});
  await review(ctx,{...first,action:'approve',start_date:today()});
  await assert.rejects(review(ctx,{...other,action:'approve',start_date:today()}),{code:'23505'});
  const create = ctx.stripe.subscriptions.create;
  let attempt;
  ctx.stripe.subscriptions.create = async (...args) => {
    attempt = args;
    throw new Error('Network timeout');
  };
  await assert.rejects(activate(ctx,{...first,revision:1}));
  const [row] = await sql`SELECT * FROM ytt_enrollments WHERE id = ${first.id}`;
  assert.equal(row.status,'activation_failed');
  ctx.stripe.subscriptions.create = create;
  await activate(ctx,row);
  assert.deepEqual(ctx.calls.at(-1).slice(1),attempt);
});

test('rejects an altered Stripe price before requesting a subscription', async () => {
  const ctx = local(), row = await ctx.enroll();
  await review(ctx,{...row,action:'approve',start_date:today()});
  const list = ctx.stripe.prices.list;
  ctx.stripe.prices.list = async args => {
    const prices = await list(args);
    prices.data[0].unit_amount = 1;
    return prices;
  };
  await assert.rejects(activate(ctx,{...row,revision:1}),/Unexpected Stripe price/);
  assert.equal(ctx.calls.length,2);
});
