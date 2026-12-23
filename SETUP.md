# Your Trash Day Team enrollment

The production site is a Netlify static build with Node functions, Neon Postgres, Stripe Billing and Resend. Use Node 22 or 24 and npm ci. The build publishes only the files listed in scripts/build.js.

## Monthly prices per property

| Plan | Base | Included bins | Stripe lookup key |
| --- | ---: | --- | --- |
| Monthly Trash Bin Washing | $25 | 1 | `ytt_wash_monthly_v1` |
| Weekly Trash Valet | $49 | 2 | `ytt_valet_monthly_v1` |
| Combo Service | $70 | Flat rate | `ytt_combo_monthly_v1` |
| Additional Bin | $5 | Washing and valet only | `ytt_bin_monthly_v1` |

One signup covers 1–20 properties on one plan. Each address has its own allowance and 1–30 bins. All addresses must be approved together and use one start date. For separate decisions or billing dates, submit separate enrollments. Combo has no extra-bin fee. Review overlapping addresses manually. The database blocks duplicate approvals for the same email, primary address and plan.

The hero quote, signup and server use `assets/js/plans.js` for pricing. The 4+ option uses four bins as a minimum. Confirm the exact number at signup. The town selector does not grant service approval. The team review email itemizes the saved monthly cost for each new property.

## Provision an environment

1. Apply [the migration](migrations/001_enrollments.sql) in a single transaction on the target Neon database. PostgreSQL 14+ is required. Verify the tables ytt_enrollments, ytt_mail and ytt_admin_login and the ytt_enrollment_mail trigger. This additive script can run repeatedly. Historical partner_service_signups remain separate and cannot be activated through the new dashboard. The existing lead capture and 15-minute follow-up digest continue to operate.
2. Configure environment variables under Netlify project settings. Scope secrets to Functions and the appropriate deploy context. Give previews separate test Stripe keys, a separate database and a test mail sender or inbox. Never reuse live billing credentials in previews.
3. Create or verify the four active USD monthly, licensed, per-unit prices above with the exact names and unique lookup keys. Run `npm run catalog` with the server key to verify. In an isolated Stripe test environment, `npm run catalog -- --create` provisions missing prices. The script refuses live creation. Preserve all old products and subscriptions.
4. Configure the required [Stripe webhook](https://docs.stripe.com/billing/subscriptions/webhooks) at `https://yourtrashdayteam.com/.netlify/functions/stripe-webhook` or the equivalent HTTPS test origin. Use snapshot events. The production endpoint uses 2026-09-30.endive. The installed SDK pins its own request version. Subscribe to the following events.

   - setup_intent.succeeded
   - customer.subscription.created, customer.subscription.updated, customer.subscription.deleted, customer.subscription.paused and customer.subscription.resumed
   - invoice.paid, invoice.payment_failed, invoice.payment_action_required and invoice.finalization_failed

   Copy the endpoint signing secret directly to Netlify. The handler verifies the exact signed bytes, mode and local Stripe object associations. It reads current Stripe state for billing events. Duplicates and unrelated subscriptions cannot start service.
5. Verify Resend domain authentication, inbound replies to the first team inbox, and the separate admin allowlist. Run the checks below, then merge the reviewed branch to main. Netlify runs `npm run build`, serves dist and packages netlify/functions. Scheduled functions run on published deploys. Redeploy after environment changes.

## Function variables

| Variable | Purpose |
| --- | --- |
| DATABASE_URL | Neon pooled URL with TLS. Use a role with access to the new tables and sequences plus existing lead tables. |
| STRIPE_PUBLISHABLE_KEY | Same account and mode as the server key. This is the only key returned to the browser. |
| STRIPE_SECRET_KEY | Prefer a restricted key with customer, SetupIntent and subscription creation and reading, plus payment method, product, price and invoice reading. Catalog provisioning additionally requires product and price creation. |
| STRIPE_WEBHOOK_SECRET | Signing secret specific to this endpoint and mode. |
| ENROLLMENT_AUTH_SECRET | Private random value of at least 32 bytes. Rotation invalidates outstanding sign-in codes and sessions. |
| ENROLLMENT_ADMIN_EMAILS | Comma-separated authorized team addresses. Review separately when notification recipients change. |
| ENROLLMENT_SITE_URL | Optional HTTPS origin for review links. Defaults to https://yourtrashdayteam.com. |
| RESEND_API_KEY, RESEND_FROM | Resend sending key and a verified sender on the company domain. |
| SIGNUP_NOTIFICATION_EMAILS | Comma-separated team inboxes. The first inbox receives customer replies. Default recipients are in the existing notification helper. |

## Review and billing

- The customer reviews the calculated monthly total and authorizes recurring billing. The server validates all addresses, pickup fields, consent and the submitted total. A dedicated new Stripe customer prevents unauthenticated signup from changing an existing customer's payment method.
- The [Stripe Payment Element and SetupIntent](https://docs.stripe.com/payments/save-and-reuse) handle card details and authentication. Only a verified successful off-session setup transitions an application from awaiting_card to pending_service_area_approval. The webhook also completes interrupted browser returns. No payment, authorization hold, invoice or subscription is requested during signup.
- Visit [/admin/](https://yourtrashdayteam.com/admin/). An allowlisted inbox receives a single-use eight-digit code. Codes expire after 10 minutes or five failed attempts. Requests are throttled to one per address every two minutes. A new login replaces the previous 30-minute session for that inbox. Sign out when finished.
- Check all properties, contact details and notes. Decline sends an outside-area email. Request information prompts the customer to reply to the team. Save a date or select it while approving. Approval alone has no Stripe billing effect.
- Select **Activate subscription** and confirm the amount and date. Today means an immediate initial invoice and automatic payment attempt. For future dates the subscription uses a zero-cost lead-in (Stripe trial_end) ending at 9 a.m. Charleston time on the approved date. Stripe creates a zero-value invoice at activation in this case. The paid monthly cycle begins at the end of that lead-in. Billing continues until the team pauses or cancels in Stripe. Review Stripe trial and reminder settings for this workflow.
- If billing needs attention, the dashboard shows the subscription and invoice references. The customer receives a Stripe-hosted invoice link when available. Use **Refresh from Stripe** after resolving payment or authentication. Never manually start a second subscription. A failed creation retries with the same saved parameters and idempotency key. After 23 hours the retry only looks for the matching Stripe subscription. Investigate unresolved cases in Stripe before taking any further action.
- The transactional outbox records emails with the enrollment change. The enrollment-mail function runs every minute, leases ten messages, uses stable Resend idempotency keys, retries failures and records provider message IDs. Check ytt_mail and Resend delivery logs for bounces or persistent failures. A successful activation or schedule sends the approved-service confirmation. Lead follow-up excludes converted records.

## Checks and rollback

Run `npm test`, `npm run build`, and `npm run test:browser` with Chrome installed. Local tests run the SQL migration and handlers against PGlite with simulated Stripe and Resend. Browser checks intercept external requests at 320, 390, 834 and 1440 pixels. They do not submit real applications or send email.

For a separate Stripe test-mode exercise, use the [Stripe testing guide](https://docs.stripe.com/testing). Complete all three applications with test cards. Inspect each customer before approval for a succeeded setup, zero charges, zero invoices and zero subscriptions. Verify the received and review emails. Exercise decline, information request, duplicate activation, authentication, failed payment, same-day and future billing. Verify the webhook delivery log and the old subscription inventory. Never enter test cards on the live site.

For rollback, restore a verified Netlify deployment and revert the release commit. Keep the new database tables, keys and webhook. A prior frontend may lack the new webhook and worker, so suspend new approvals, reconcile in-flight subscriptions and replay any missed events after recovery. Rolling back code does not undo Stripe billing.
