-- Additive migration. The previous signup and lead tables remain intact.
CREATE TABLE IF NOT EXISTS ytt_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL UNIQUE,
  first_name text NOT NULL,
  last_name text NOT NULL,
  email text NOT NULL,
  phone text NOT NULL,
  company_name text NOT NULL,
  customer_type text NOT NULL,
  properties jsonb NOT NULL CHECK (jsonb_array_length(properties) BETWEEN 1 AND 20),
  plan text NOT NULL CHECK (plan IN ('wash','valet','combo')),
  additional_bins integer NOT NULL CHECK (additional_bins >= 0),
  monthly_cents integer NOT NULL CHECK (monthly_cents > 0),
  consent_at timestamptz NOT NULL DEFAULT now(),
  consent_version text NOT NULL DEFAULT 'monthly-start-v1',
  stripe_customer_id text UNIQUE,
  setup_id text UNIQUE,
  payment_method_id text,
  card_summary text,
  status text NOT NULL DEFAULT 'awaiting_card' CHECK (status IN (
    'awaiting_card','pending_service_area_approval','needs_information','declined',
    'approved','activating','activation_failed','scheduled','active','payment_failed',
    'authentication_required','canceled','expired','paused')),
  enrolled_at timestamptz,
  start_date date,
  approved_at timestamptz,
  activation_attempted_at timestamptz,
  activation_params jsonb,
  subscription_id text UNIQUE,
  last_error text,
  invoice_id text,
  invoice_url text,
  information_request text,
  revision integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'awaiting_card' OR (enrolled_at IS NOT NULL AND payment_method_id IS NOT NULL)),
  CHECK ((activation_attempted_at IS NULL AND subscription_id IS NULL)
         OR (approved_at IS NOT NULL AND start_date IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ytt_review_queue ON ytt_enrollments (enrolled_at DESC)
  WHERE enrolled_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS ytt_mail (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  enrollment_id uuid NOT NULL REFERENCES ytt_enrollments(id),
  kind text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  detail text,
  attempts int NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT now(),
  message_id text,
  last_error text
);
CREATE INDEX IF NOT EXISTS ytt_mail_pending ON ytt_mail (retry_at) WHERE message_id IS NULL;

-- Publish an email exactly once with the state transition, including webhook retries.
CREATE OR REPLACE FUNCTION ytt_queue_notifications() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'pending_service_area_approval' THEN
    INSERT INTO ytt_mail (enrollment_id, kind, dedupe_key)
      VALUES (NEW.id, 'received', NEW.id || '/received'), (NEW.id, 'review', NEW.id || '/review')
      ON CONFLICT DO NOTHING;
  ELSIF NEW.status = 'needs_information' THEN
    INSERT INTO ytt_mail (enrollment_id, kind, dedupe_key, detail)
      VALUES (NEW.id, 'information', NEW.id || '/info/' || NEW.revision, NEW.information_request);
  ELSIF NEW.status = 'declined' THEN
    INSERT INTO ytt_mail (enrollment_id, kind, dedupe_key)
      VALUES (NEW.id, 'declined', NEW.id || '/declined') ON CONFLICT DO NOTHING;
  ELSIF NEW.status IN ('scheduled','active') THEN
    INSERT INTO ytt_mail (enrollment_id, kind, dedupe_key)
      VALUES (NEW.id, 'approved', NEW.id || '/approved') ON CONFLICT DO NOTHING;
  ELSIF NEW.status IN ('payment_failed','authentication_required') AND NEW.invoice_id IS NOT NULL THEN
    INSERT INTO ytt_mail (enrollment_id, kind, dedupe_key, detail)
      VALUES (NEW.id, 'payment', NEW.id || '/payment/' || NEW.invoice_id, NEW.invoice_url)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER ytt_enrollment_mail AFTER UPDATE ON ytt_enrollments
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.invoice_id IS DISTINCT FROM NEW.invoice_id)
  EXECUTE FUNCTION ytt_queue_notifications();

-- Protect against repeat approvals from duplicate forms for the same household.
CREATE UNIQUE INDEX IF NOT EXISTS ytt_one_service_per_address
  ON ytt_enrollments (email, plan, lower(btrim(properties->0->>'address')))
  WHERE approved_at IS NOT NULL AND status NOT IN ('canceled','expired');

CREATE TABLE IF NOT EXISTS ytt_admin_login (
  email text PRIMARY KEY,
  code_hash text,
  sent_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  session_hash text UNIQUE,
  expires_at timestamptz
);
ALTER TABLE ytt_enrollments ADD COLUMN IF NOT EXISTS approved_by text;
ALTER TABLE ytt_enrollments ADD COLUMN IF NOT EXISTS activated_by text;
