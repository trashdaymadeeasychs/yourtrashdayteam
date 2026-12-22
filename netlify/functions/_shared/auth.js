'use strict';

const { createHmac, randomInt, randomBytes, randomUUID } = require('node:crypto');
const { RequestError } = require('./runtime');
const { sendSignupNotification } = require('./signup-notification');

function digest(ctx, value) {
  return createHmac('sha256', ctx.authSecret).update(value).digest('hex');
}

function allowed(ctx, email) {
  return ctx.admins.includes(email);
}

async function signIn(ctx, data, send = sendSignupNotification) {
  const { sql } = ctx;
  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  const denied = new RequestError('Invalid or expired code. Request another code to continue.', 401);
  if (data.action === 'code') {
    if (allowed(ctx, email)) {
      const code = String(randomInt(10000000, 100000000));
      const hash = digest(ctx, email + '/' + code);
      const [claim] = await sql`INSERT INTO ytt_admin_login (email, code_hash)
        VALUES (${email}, ${hash}) ON CONFLICT (email) DO UPDATE
        SET code_hash = EXCLUDED.code_hash, sent_at = now(), attempts = 0
        WHERE ytt_admin_login.sent_at < now() - interval '2 minutes' RETURNING email`;
      if (claim) {
        await send({
          config: { ...ctx.mail, recipients: [email] }, replyTo: ctx.mail.recipients[0],
          idempotencyKey: 'ytt/login/' + randomUUID(),
          subject: 'Your Trash Day Team admin sign-in',
          html: '<p>Your one-time sign-in code is <strong>' + code +
            '</strong>. It expires in 10 minutes.</p><p>Do not share this code. If you did not request it, ignore this email.</p>'
        });
      }
    }
    return { requested: true };
  }
  if (!allowed(ctx, email) || typeof data.code !== 'string' || !/^\d{8}$/.test(data.code)) throw denied;
  const hash = digest(ctx, email + '/' + data.code);
  const token = randomBytes(32).toString('hex');
  const session = digest(ctx, token);
  // Single-use challenge with atomic failed-attempt counting.
  const [row] = await sql`UPDATE ytt_admin_login SET attempts = attempts + 1,
    session_hash = CASE WHEN code_hash = ${hash} THEN ${session} ELSE session_hash END,
    expires_at = CASE WHEN code_hash = ${hash} THEN now() + interval '30 minutes' ELSE expires_at END,
    code_hash = CASE WHEN code_hash = ${hash} THEN NULL ELSE code_hash END
    WHERE email = ${email} AND code_hash IS NOT NULL AND attempts < 5 AND sent_at > now() - interval '10 minutes'
    RETURNING code_hash IS NULL AS verified`;
  if (!row?.verified) throw denied;
  return { token };
}

async function authorize(ctx, header, logout = false) {
  const { sql } = ctx;
  if (!/^Bearer [a-f0-9]{64}$/.test(header)) throw new RequestError('Admin access required.', 401);
  const hash = digest(ctx, header.slice(7));
  const [row] = logout ?
    await sql`UPDATE ytt_admin_login SET session_hash = NULL, expires_at = NULL WHERE session_hash = ${hash} RETURNING email` :
    await sql`SELECT email FROM ytt_admin_login WHERE session_hash = ${hash} AND expires_at > now()`;
  if (!row || !allowed(ctx, row.email)) throw new RequestError('Session expired. Sign in again.', 401);
  return row.email;
}

module.exports = { signIn, authorize };
