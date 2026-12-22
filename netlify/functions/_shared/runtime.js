'use strict';

const Stripe = require('stripe');
const { neon } = require('@neondatabase/serverless');
const { notificationConfig } = require('./signup-notification');

class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function respond(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    body: JSON.stringify(body)
  };
}

function readJson(event) {
  if (event.httpMethod !== 'POST') throw new RequestError('Use POST.', 405);
  if (!/^application\/json(?:\s*;|$)/i.test(event.headers?.['content-type'] || event.headers?.['Content-Type'] || '')) {
    throw new RequestError('Use application/json.', 415);
  }
  if (event.body?.length > 50000) throw new RequestError('Request too large.', 413);
  try {
    const data = JSON.parse(event.body);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* invalid */ }
  throw new RequestError('Invalid request body.');
}

function failure(error) {
  if (error instanceof RequestError) return respond(error.status, { error: error.message });
  if (error.constraint === 'ytt_one_service_per_address') return respond(409, { error: 'An approved enrollment already exists for this email, property and plan.' });
  console.error('Enrollment operation failed', error.type || error.name, error.code || '');
  return respond(503, { error: 'We could not finish this request. Please retry or call 843-955-3132.' });
}

function services(env = process.env) {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.DATABASE_URL || !env.STRIPE_SECRET_KEY ||
      !env.ENROLLMENT_AUTH_SECRET || env.ENROLLMENT_AUTH_SECRET.length < 32 || !env.ENROLLMENT_ADMIN_EMAILS) {
    throw new Error('Missing enrollment configuration');
  }
  const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY);
  if (!env.STRIPE_PUBLISHABLE_KEY?.startsWith(live ? 'pk_live_' : 'pk_test_') ||
      (live && env.CONTEXT && env.CONTEXT !== 'production')) throw new Error('Stripe environment mismatch');
  return {
    sql: neon(env.DATABASE_URL),
    stripe: new Stripe(env.STRIPE_SECRET_KEY, { maxNetworkRetries: 1, timeout: 8000 }),
    live, mail: notificationConfig(env), authSecret: env.ENROLLMENT_AUTH_SECRET,
    admins: env.ENROLLMENT_ADMIN_EMAILS.split(',').map(v => v.toLowerCase().trim()).filter(Boolean),
    site: new URL(env.ENROLLMENT_SITE_URL || 'https://yourtrashdayteam.com').origin
  };
}

module.exports = { RequestError, respond, readJson, failure, services };
