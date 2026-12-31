-- CASEWARD shared record, version 1.
-- The rules here hold whatever the web server, the worker or the AI does.
-- Error codes: CW001 new evidence arrived, CW002 not authorised, CW003 outdated worker, CW004 not allowed.

CREATE SCHEMA caseward;
CREATE SCHEMA omega;
REVOKE ALL ON SCHEMA caseward, omega FROM PUBLIC;
SET search_path = caseward;

CREATE TABLE schema_version (version int PRIMARY KEY, applied_real timestamptz NOT NULL DEFAULT now());
INSERT INTO schema_version VALUES (1);

-- The simulated clock. It only ever moves forward, and never sits behind real time.
CREATE TABLE demo_clock (only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row), ahead_by interval NOT NULL DEFAULT '0' CHECK (ahead_by >= '0'));
INSERT INTO demo_clock DEFAULT VALUES;
CREATE FUNCTION demo_now() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp
  AS $$ SELECT now() + ahead_by FROM demo_clock $$;

-- People, orders and policy ----------------------------------------------------------------

CREATE TABLE businesses (id text PRIMARY KEY, name text NOT NULL);

CREATE TABLE users (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer', 'business', 'judge')),
  business_id text REFERENCES businesses,
  business_role text CHECK (business_role IN ('staff', 'manager')),
  active boolean NOT NULL DEFAULT true,
  CHECK ((role = 'business') = (business_id IS NOT NULL)),
  CHECK ((role = 'business') = (business_role IS NOT NULL))
);

CREATE TABLE policies (
  id bigserial PRIMARY KEY,
  business_id text NOT NULL REFERENCES businesses,
  version int NOT NULL,
  contents jsonb NOT NULL,
  published_by text NOT NULL REFERENCES users,
  published_real timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, version),
  CHECK (jsonb_typeof(contents->'rules') = 'array' AND jsonb_typeof(contents->'auto') = 'object')
);

CREATE TABLE orders (
  id text PRIMARY KEY,
  business_id text NOT NULL REFERENCES businesses,
  customer_id text NOT NULL REFERENCES users,
  item text NOT NULL,
  amount numeric NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  ship_to text NOT NULL,
  simulated boolean NOT NULL DEFAULT true
);

-- The complaint ----------------------------------------------------------------------------

-- Every status says who the case is waiting on. Nothing else in the system decides that.
CREATE TABLE statuses (status text PRIMARY KEY, waiting_on text CHECK (waiting_on IN ('customer', 'business', 'provider', 'caseward')), closed boolean NOT NULL);
INSERT INTO statuses VALUES
  ('OPEN', 'caseward', false), ('INVESTIGATING', 'caseward', false), ('NEEDS_INFO', 'customer', false),
  ('AWAITING_APPROVAL', 'business', false), ('HUMAN_REVIEW', 'business', false),
  ('ACTION_IN_PROGRESS', 'caseward', false), ('FOLLOWING_UP', 'provider', false), ('AWAITING_CUSTOMER', 'customer', false),
  ('RESOLVED', NULL, true), ('UNCONFIRMED', NULL, true), ('DECLINED', NULL, true), ('REOPENED', 'caseward', false);

CREATE TABLE status_transitions (from_status text REFERENCES statuses, to_status text REFERENCES statuses, PRIMARY KEY (from_status, to_status));
INSERT INTO status_transitions VALUES
  ('OPEN', 'INVESTIGATING'),
  ('INVESTIGATING', 'NEEDS_INFO'), ('INVESTIGATING', 'AWAITING_APPROVAL'), ('INVESTIGATING', 'ACTION_IN_PROGRESS'), ('INVESTIGATING', 'HUMAN_REVIEW'),
  ('NEEDS_INFO', 'INVESTIGATING'), ('NEEDS_INFO', 'HUMAN_REVIEW'),
  ('AWAITING_APPROVAL', 'ACTION_IN_PROGRESS'), ('AWAITING_APPROVAL', 'HUMAN_REVIEW'), ('AWAITING_APPROVAL', 'DECLINED'), ('AWAITING_APPROVAL', 'INVESTIGATING'),
  ('HUMAN_REVIEW', 'INVESTIGATING'), ('HUMAN_REVIEW', 'AWAITING_APPROVAL'), ('HUMAN_REVIEW', 'DECLINED'), ('HUMAN_REVIEW', 'FOLLOWING_UP'),
  ('ACTION_IN_PROGRESS', 'FOLLOWING_UP'), ('ACTION_IN_PROGRESS', 'HUMAN_REVIEW'), ('ACTION_IN_PROGRESS', 'INVESTIGATING'),
  ('FOLLOWING_UP', 'AWAITING_CUSTOMER'), ('FOLLOWING_UP', 'INVESTIGATING'), ('FOLLOWING_UP', 'HUMAN_REVIEW'),
  ('AWAITING_CUSTOMER', 'RESOLVED'), ('AWAITING_CUSTOMER', 'UNCONFIRMED'), ('AWAITING_CUSTOMER', 'REOPENED'),
  ('UNCONFIRMED', 'RESOLVED'), ('UNCONFIRMED', 'REOPENED'), ('RESOLVED', 'REOPENED'), ('DECLINED', 'REOPENED'),
  ('REOPENED', 'INVESTIGATING');

CREATE TABLE complaints (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  customer_id text NOT NULL REFERENCES users,
  business_id text NOT NULL REFERENCES businesses,
  kind text NOT NULL DEFAULT 'missing_delivery' CHECK (kind = 'missing_delivery'),
  customer_words text NOT NULL CHECK (length(btrim(customer_words)) > 0),
  status text NOT NULL DEFAULT 'OPEN' REFERENCES statuses,
  round int NOT NULL DEFAULT 1,
  evidence_version bigint NOT NULL DEFAULT 0,     -- goes up each time material evidence arrives
  waiting_on text,
  waiting_since_demo timestamptz NOT NULL DEFAULT now(),
  owner_epoch bigint NOT NULL DEFAULT 0,          -- goes up each time a worker takes the case
  failures int NOT NULL DEFAULT 0,
  next_try_real timestamptz,
  opened_real timestamptz NOT NULL DEFAULT now(),
  opened_demo timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_open_complaint ON complaints (order_id) WHERE status NOT IN ('RESOLVED', 'DECLINED');

-- The policy as it stood when the complaint was opened: version and full contents. Never changes.
CREATE TABLE case_policies (
  complaint_id text PRIMARY KEY REFERENCES complaints,
  policy_id bigint NOT NULL REFERENCES policies,
  version int NOT NULL,
  contents jsonb NOT NULL,
  sha256 text NOT NULL,
  captured_real timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE acknowledgements (complaint_id text PRIMARY KEY REFERENCES complaints, user_id text NOT NULL REFERENCES users, at_real timestamptz NOT NULL DEFAULT now());

CREATE TABLE complaint_events (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  actor text NOT NULL,
  what text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at_real timestamptz NOT NULL DEFAULT now(),
  at_demo timestamptz NOT NULL DEFAULT now()
);

-- Evidence and findings --------------------------------------------------------------------

CREATE TABLE evidence (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  source text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('simulated', 'customer', 'business')),
  outcome text NOT NULL DEFAULT 'returned' CHECK (outcome IN ('returned', 'not_found', 'unavailable')),
  payload jsonb NOT NULL DEFAULT '{}',
  visibility text NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'business_only')),
  material boolean,                                -- set by the database, never by the caller
  version bigint,                                  -- set by the database
  added_by text REFERENCES users,
  at_real timestamptz NOT NULL DEFAULT now(),
  at_demo timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX evidence_by_case ON evidence (complaint_id, id);

CREATE TABLE findings (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  kind text NOT NULL CHECK (kind IN ('established', 'disputed', 'unknown')),
  statement text NOT NULL,
  at_real timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE finding_evidence (finding_id bigint REFERENCES findings, evidence_id bigint REFERENCES evidence, PRIMARY KEY (finding_id, evidence_id));

-- Proposal, permission and action ----------------------------------------------------------

CREATE TABLE proposals (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  round int NOT NULL,
  evidence_version bigint NOT NULL,               -- the evidence this proposal was based on
  pass bigint NOT NULL,                           -- which investigation produced it, so a restarted worker can't propose twice
  kind text NOT NULL CHECK (kind IN ('refund', 'replacement', 'courier_trace')),
  amount numeric,
  rule_id text,
  reasoning text NOT NULL,
  proposed_by text REFERENCES users,              -- empty means the agent
  at_real timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'refund') = (amount IS NOT NULL)),
  CHECK (amount IS NULL OR amount > 0)
);
CREATE UNIQUE INDEX one_proposal_per_pass ON proposals (complaint_id, pass);

CREATE TABLE approvals (
  id bigserial PRIMARY KEY,
  proposal_id bigint NOT NULL UNIQUE REFERENCES proposals,
  complaint_id text NOT NULL REFERENCES complaints,
  decision text NOT NULL CHECK (decision IN ('approved', 'declined')),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by text NOT NULL REFERENCES users,
  at_real timestamptz NOT NULL DEFAULT now()
);

-- What a person decides when a case has been handed to them
CREATE TABLE human_decisions (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  round int NOT NULL,
  evidence_version bigint NOT NULL,               -- what the person had seen
  choice text NOT NULL CHECK (choice IN ('reinvestigate', 'propose_refund', 'propose_replacement', 'decline', 'confirm_not_sent')),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by text NOT NULL REFERENCES users,
  at_real timestamptz NOT NULL DEFAULT now(),
  handled_real timestamptz
);
CREATE UNIQUE INDEX one_waiting_decision ON human_decisions (complaint_id) WHERE handled_real IS NULL;

CREATE TABLE actions (
  action_key text PRIMARY KEY,                    -- one per proposal
  provider_key text NOT NULL,                     -- complaint : round : kind : order. The provider sees this, so it can refuse a repeat
  complaint_id text NOT NULL REFERENCES complaints,
  order_id text NOT NULL REFERENCES orders,
  round int NOT NULL,
  proposal_id bigint NOT NULL UNIQUE REFERENCES proposals,
  approval_id bigint UNIQUE REFERENCES approvals, -- empty means the case's policy permits it
  kind text NOT NULL,
  amount numeric,
  status text NOT NULL DEFAULT 'INTENDED' CHECK (status IN ('INTENDED', 'SENDING', 'UNKNOWN', 'CONFIRMED', 'SETTLED', 'FAILED', 'CANCELLED')),
  provider_ref text UNIQUE,
  owner_epoch bigint NOT NULL DEFAULT 0,
  updated_real timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('CONFIRMED', 'SETTLED') OR provider_ref IS NOT NULL)
);
CREATE UNIQUE INDEX one_live_remedy ON actions (order_id) WHERE kind IN ('refund', 'replacement') AND status NOT IN ('FAILED', 'CANCELLED');

CREATE TABLE action_attempts (id bigserial PRIMARY KEY, action_key text NOT NULL REFERENCES actions, what text NOT NULL CHECK (what IN ('send', 'lookup')), result text NOT NULL, at_real timestamptz NOT NULL DEFAULT now());

CREATE TABLE commitments (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  action_key text NOT NULL UNIQUE REFERENCES actions,
  promise text NOT NULL,
  owner text NOT NULL CHECK (owner IN ('payment_provider', 'courier', 'business')),
  due_demo timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'KEPT', 'MISSED')),
  evidence_id bigint REFERENCES evidence,
  CHECK (status <> 'KEPT' OR evidence_id IS NOT NULL)
);

-- One row for each stretch of time a case waits on the business. Drives reminders and escalation.
CREATE TABLE business_requests (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  reason text NOT NULL CHECK (reason IN ('approval', 'review')),
  opened_demo timestamptz NOT NULL,
  reminders int NOT NULL DEFAULT 0,
  next_due_demo timestamptz NOT NULL,
  escalated_demo timestamptz,
  closed_demo timestamptz
);
CREATE UNIQUE INDEX one_open_request ON business_requests (complaint_id) WHERE closed_demo IS NULL;

-- Messages ---------------------------------------------------------------------------------

CREATE TABLE messages (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  author text NOT NULL CHECK (author IN ('agent', 'template')),
  audience text NOT NULL CHECK (audience IN ('customer', 'staff', 'managers')),
  body text NOT NULL,
  dedupe_key text NOT NULL,
  at_real timestamptz NOT NULL DEFAULT now(),
  at_demo timestamptz NOT NULL DEFAULT now(),
  UNIQUE (complaint_id, dedupe_key)
);
CREATE TABLE message_claims (
  message_id bigint NOT NULL REFERENCES messages,
  claim text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('fact', 'approved', 'executed', 'verified')),
  evidence_id bigint REFERENCES evidence,
  approval_id bigint REFERENCES approvals,
  action_key text REFERENCES actions,
  PRIMARY KEY (message_id, claim),
  CHECK (stage <> 'fact' OR evidence_id IS NOT NULL),
  CHECK (stage <> 'approved' OR approval_id IS NOT NULL),
  CHECK (stage NOT IN ('executed', 'verified') OR action_key IS NOT NULL)
);

CREATE TABLE confirmations (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  round int NOT NULL,
  customer_id text NOT NULL REFERENCES users,
  answer text NOT NULL CHECK (answer IN ('fixed', 'not_fixed')),
  at_real timestamptz NOT NULL DEFAULT now(),
  UNIQUE (complaint_id, round, answer)
);

-- Helpers ----------------------------------------------------------------------------------

CREATE FUNCTION me() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('caseward.user_id', true), '') $$;
CREATE FUNCTION actor() RETURNS text LANGUAGE sql STABLE AS $$ SELECT CASE session_user WHEN 'caseward_worker' THEN 'worker' ELSE coalesce('user:' || caseward.me(), 'system') END $$;

-- Refunds and replacements need a manager. Ordinary staff may only approve a courier trace.
CREATE FUNCTION may_decide(who text, business text, action_kind text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users WHERE id = who AND active AND business_id = business
    AND (business_role = 'manager' OR (business_role = 'staff' AND action_kind = 'courier_trace')))
$$;

-- Is this proposal still good to act on right now? Raises the reason if not. The caller must hold the complaint's row lock.
CREATE FUNCTION require_authority(p proposals, c complaints) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE auto jsonb; a approvals; BEGIN
  IF p.round <> c.round OR p.evidence_version <> c.evidence_version THEN
    RAISE EXCEPTION 'new evidence arrived after this was proposed: it must be reviewed again' USING ERRCODE = 'CW001'; END IF;
  SELECT * INTO a FROM approvals WHERE proposal_id = p.id;
  IF FOUND THEN
    IF a.decision <> 'approved' THEN RAISE EXCEPTION 'this was declined' USING ERRCODE = 'CW002'; END IF;
    IF NOT may_decide(a.decided_by, c.business_id, p.kind) THEN RAISE EXCEPTION 'the approver no longer has authority' USING ERRCODE = 'CW002'; END IF;
    RETURN; END IF;
  SELECT contents->'auto'->p.kind INTO auto FROM case_policies WHERE complaint_id = c.id;
  IF auto IS NULL OR (p.amount IS NOT NULL AND (auto->>'max_amount' IS NULL OR p.amount > (auto->>'max_amount')::numeric)) THEN
    RAISE EXCEPTION 'the case policy does not permit % without approval', p.kind USING ERRCODE = 'CW002'; END IF;
END $$;

CREATE FUNCTION follow_up_hours(cid text, setting text, fallback numeric) RETURNS interval LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT make_interval(secs => 3600 * coalesce((SELECT greatest((contents->'follow_up'->>setting)::numeric, 0.01) FROM case_policies WHERE complaint_id = cid), fallback)::double precision)
$$;

-- Rules on writing -------------------------------------------------------------------------

CREATE FUNCTION no_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '% cannot be edited or deleted', TG_TABLE_NAME USING ERRCODE = 'CW004'; END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['policies', 'case_policies', 'evidence', 'findings', 'proposals', 'approvals', 'action_attempts', 'complaint_events', 'messages', 'message_claims', 'confirmations', 'acknowledgements'] LOOP
    EXECUTE format('CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_change()', t);
  END LOOP; END $$;

-- The fence: a worker must hold the case, and still be its newest owner, for any write.
CREATE FUNCTION require_fence(cid text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE fence text := coalesce(current_setting('caseward.fence', true), ''); held text := substr(fence, strpos(fence, ':') + 1); now_at bigint; BEGIN
  IF session_user <> 'caseward_worker' THEN RETURN; END IF;
  IF fence = '' OR (cid IS NOT NULL AND cid <> held) THEN RAISE EXCEPTION 'this worker does not hold that case' USING ERRCODE = 'CW003'; END IF;
  SELECT owner_epoch INTO now_at FROM complaints WHERE id = held FOR NO KEY UPDATE;
  IF now_at IS DISTINCT FROM split_part(fence, ':', 1)::bigint THEN RAISE EXCEPTION 'outdated worker: it holds epoch %, the case is at %', split_part(fence, ':', 1), now_at USING ERRCODE = 'CW003'; END IF;
END $$;
-- The same fence for Omega's own checkpoint tables, so an outdated worker can't save workflow progress either.
CREATE FUNCTION fence_workflow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM caseward.require_fence(NULL); RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END; END $$;
CREATE FUNCTION fence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM caseward.require_fence(to_jsonb(NEW)->>'complaint_id'); RETURN NEW; END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['evidence', 'findings', 'finding_evidence', 'proposals', 'human_decisions', 'actions', 'action_attempts', 'commitments', 'business_requests', 'messages', 'message_claims', 'complaint_events'] LOOP
    EXECUTE format('CREATE TRIGGER a_fence BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION fence()', t);
  END LOOP; END $$;

-- The only way to become a case's owner. Holds a session lock, so a dead worker's claim frees itself.
CREATE FUNCTION take_case(cid text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE e bigint; BEGIN
  IF NOT pg_try_advisory_lock(hashtextextended('caseward:' || cid, 0)) THEN RETURN NULL; END IF;
  UPDATE complaints SET owner_epoch = owner_epoch + 1 WHERE id = cid RETURNING owner_epoch INTO e; RETURN e;
END $$;
CREATE FUNCTION leave_case(cid text) RETURNS boolean LANGUAGE sql AS $$ SELECT pg_advisory_unlock(hashtextextended('caseward:' || cid, 0)) $$;

CREATE FUNCTION open_complaint() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  SELECT business_id INTO NEW.business_id FROM orders WHERE id = NEW.order_id AND customer_id = NEW.customer_id;
  IF NEW.business_id IS NULL THEN RAISE EXCEPTION 'that order does not belong to this customer' USING ERRCODE = 'CW002'; END IF;
  NEW.status := 'OPEN'; NEW.round := 1; NEW.evidence_version := 0; NEW.owner_epoch := 0; NEW.waiting_on := 'caseward'; NEW.opened_demo := demo_now(); NEW.waiting_since_demo := demo_now();
  RETURN NEW; END $$;
CREATE TRIGGER b_open BEFORE INSERT ON complaints FOR EACH ROW EXECUTE FUNCTION open_complaint();

CREATE FUNCTION opened_complaint() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  INSERT INTO case_policies (complaint_id, policy_id, version, contents, sha256)
    SELECT NEW.id, id, version, contents, encode(sha256(convert_to(contents::text, 'UTF8')), 'hex') FROM policies WHERE business_id = NEW.business_id ORDER BY version DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'this business has not published a policy' USING ERRCODE = 'CW004'; END IF;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) SELECT NEW.id, actor(), 'opened', jsonb_build_object('policy_version', version, 'policy_sha256', sha256), demo_now() FROM case_policies WHERE complaint_id = NEW.id;
  INSERT INTO evidence (complaint_id, source, source_kind, payload, added_by) VALUES (NEW.id, 'customer_statement', 'customer', jsonb_build_object('text', NEW.customer_words), NEW.customer_id);
  RETURN NULL; END $$;
CREATE TRIGGER opened AFTER INSERT ON complaints FOR EACH ROW EXECUTE FUNCTION opened_complaint();

-- Decides whether evidence is material. Anything a person adds always is. A repeat reading that says the same thing is not.
CREATE FUNCTION weigh_evidence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE before evidence; BEGIN
  PERFORM 1 FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE;
  IF session_user = 'caseward_web' THEN NEW.added_by := me(); END IF;
  NEW.at_demo := demo_now();
  IF NEW.source_kind IN ('customer', 'business') THEN NEW.material := true;
  ELSIF NEW.source = 'action_provider' THEN NEW.material := false;       -- reports on an action CASEWARD already took
  ELSE
    SELECT * INTO before FROM evidence WHERE complaint_id = NEW.complaint_id AND source = NEW.source AND outcome <> 'unavailable' ORDER BY id DESC LIMIT 1;
    NEW.material := CASE WHEN NEW.outcome = 'unavailable' THEN NOT EXISTS (SELECT 1 FROM evidence WHERE complaint_id = NEW.complaint_id AND source = NEW.source)
      ELSE before.id IS NULL OR (before.outcome, before.payload) IS DISTINCT FROM (NEW.outcome, NEW.payload) END;
  END IF;
  IF NEW.material THEN UPDATE complaints SET evidence_version = evidence_version + 1, next_try_real = NULL WHERE id = NEW.complaint_id RETURNING evidence_version INTO NEW.version;
  ELSE SELECT evidence_version INTO NEW.version FROM complaints WHERE id = NEW.complaint_id; END IF;
  IF NEW.material AND EXISTS (SELECT 1 FROM actions WHERE complaint_id = NEW.complaint_id AND kind <> 'courier_trace' AND status IN ('SENDING', 'UNKNOWN', 'CONFIRMED', 'SETTLED')) THEN
    INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (NEW.complaint_id, actor(), 'evidence_after_action_sent', jsonb_build_object('evidence_version', NEW.version), demo_now()); END IF;
  RETURN NEW; END $$;
CREATE TRIGGER b_weigh BEFORE INSERT ON evidence FOR EACH ROW EXECUTE FUNCTION weigh_evidence();

CREATE FUNCTION check_complaint() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE p proposals; hours text; BEGIN
  IF NEW.owner_epoch = OLD.owner_epoch AND NEW.evidence_version = OLD.evidence_version THEN PERFORM require_fence(NEW.id); END IF;
  IF (NEW.id, NEW.order_id, NEW.customer_id, NEW.business_id, NEW.customer_words, NEW.opened_real, NEW.opened_demo) IS DISTINCT FROM (OLD.id, OLD.order_id, OLD.customer_id, OLD.business_id, OLD.customer_words, OLD.opened_real, OLD.opened_demo) THEN
    RAISE EXCEPTION 'what the complaint is about cannot be edited' USING ERRCODE = 'CW004'; END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM status_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN RAISE EXCEPTION '% cannot move to %', OLD.status, NEW.status USING ERRCODE = 'CW004'; END IF;
  SELECT * INTO p FROM proposals WHERE complaint_id = NEW.id ORDER BY id DESC LIMIT 1;

  IF NEW.status = 'INVESTIGATING' AND EXISTS (SELECT 1 FROM actions WHERE complaint_id = NEW.id AND round = NEW.round AND status IN ('SENDING', 'UNKNOWN', 'CONFIRMED')) THEN
    RAISE EXCEPTION 'an action may already have happened: it must be settled first' USING ERRCODE = 'CW004'; END IF;
  IF NEW.status = 'AWAITING_APPROVAL' AND (p.id IS NULL OR p.round <> NEW.round OR p.evidence_version <> NEW.evidence_version) THEN RAISE EXCEPTION 'there is no current proposal to approve' USING ERRCODE = 'CW001'; END IF;
  IF NEW.status = 'ACTION_IN_PROGRESS' THEN IF p.id IS NULL THEN RAISE EXCEPTION 'nothing has been proposed' USING ERRCODE = 'CW004'; END IF; PERFORM require_authority(p, NEW); END IF;
  IF NEW.status = 'FOLLOWING_UP' AND NOT EXISTS (SELECT 1 FROM actions WHERE complaint_id = NEW.id AND round = NEW.round AND status IN ('CONFIRMED', 'SETTLED')) THEN RAISE EXCEPTION 'no confirmed action to follow up' USING ERRCODE = 'CW004'; END IF;
  IF NEW.status IN ('AWAITING_CUSTOMER', 'RESOLVED', 'UNCONFIRMED') AND NOT EXISTS (SELECT 1 FROM actions WHERE complaint_id = NEW.id AND round = NEW.round AND status = 'SETTLED' AND kind IN ('refund', 'replacement')) THEN
    RAISE EXCEPTION '% needs a verified outcome', NEW.status USING ERRCODE = 'CW004'; END IF;
  IF NEW.status = 'RESOLVED' AND NOT EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = NEW.id AND round = NEW.round AND answer = 'fixed') THEN RAISE EXCEPTION 'RESOLVED needs the customer to confirm' USING ERRCODE = 'CW004'; END IF;
  IF NEW.status = 'DECLINED' AND NOT (EXISTS (SELECT 1 FROM approvals a WHERE a.proposal_id = p.id AND a.decision = 'declined' AND p.round = NEW.round AND p.evidence_version = NEW.evidence_version)
      OR EXISTS (SELECT 1 FROM human_decisions WHERE complaint_id = NEW.id AND round = NEW.round AND evidence_version = NEW.evidence_version AND choice = 'decline')) THEN
    RAISE EXCEPTION 'DECLINED needs a current decision by a person' USING ERRCODE = 'CW004'; END IF;
  IF NEW.status = 'REOPENED' THEN
    IF NOT EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = NEW.id AND round = OLD.round AND answer = 'not_fixed') THEN RAISE EXCEPTION 'only the customer can reopen a case' USING ERRCODE = 'CW004'; END IF;
    NEW.round := OLD.round + 1;
  ELSIF NEW.round <> OLD.round THEN RAISE EXCEPTION 'the round only changes on reopening' USING ERRCODE = 'CW004'; END IF;

  SELECT waiting_on INTO NEW.waiting_on FROM statuses WHERE status = NEW.status;
  NEW.waiting_since_demo := demo_now(); NEW.failures := 0; NEW.next_try_real := NULL;
  -- A case cannot wait on the business without a reminder clock running.
  UPDATE business_requests SET closed_demo = demo_now() WHERE complaint_id = NEW.id AND closed_demo IS NULL;
  IF NEW.waiting_on = 'business' THEN INSERT INTO business_requests (complaint_id, reason, opened_demo, next_due_demo)
    VALUES (NEW.id, CASE NEW.status WHEN 'AWAITING_APPROVAL' THEN 'approval' ELSE 'review' END, demo_now(), demo_now() + follow_up_hours(NEW.id, 'remind_after_hours', 24)); END IF;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (NEW.id, actor(), 'status', jsonb_build_object('from', OLD.status, 'to', NEW.status, 'waiting_on', NEW.waiting_on), demo_now());
  RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE UPDATE ON complaints FOR EACH ROW EXECUTE FUNCTION check_complaint();

CREATE FUNCTION check_proposal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; o orders; BEGIN
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE; SELECT * INTO o FROM orders WHERE id = c.order_id;
  IF NEW.round <> c.round OR NEW.evidence_version <> c.evidence_version THEN RAISE EXCEPTION 'the case has moved on since this was worked out' USING ERRCODE = 'CW001'; END IF;
  IF NEW.amount > o.amount THEN RAISE EXCEPTION 'a refund cannot be more than was paid' USING ERRCODE = 'CW004'; END IF;
  RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT ON proposals FOR EACH ROW EXECUTE FUNCTION check_proposal();

CREATE FUNCTION check_approval() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE p proposals; c complaints; BEGIN
  SELECT * INTO p FROM proposals WHERE id = NEW.proposal_id;
  SELECT * INTO c FROM complaints WHERE id = p.complaint_id FOR NO KEY UPDATE;
  IF c.id IS NULL OR NOT may_decide(NEW.decided_by, c.business_id, p.kind) THEN RAISE EXCEPTION 'only an authorised manager of this business can decide on a %', coalesce(p.kind, 'proposal') USING ERRCODE = 'CW002'; END IF;
  IF p.round <> c.round OR p.evidence_version <> c.evidence_version OR EXISTS (SELECT 1 FROM proposals WHERE complaint_id = c.id AND id > p.id) THEN RAISE EXCEPTION 'new evidence arrived: review the latest proposal' USING ERRCODE = 'CW001'; END IF;
  IF c.status <> 'AWAITING_APPROVAL' THEN RAISE EXCEPTION 'this case is not waiting for approval' USING ERRCODE = 'CW004'; END IF;
  NEW.complaint_id := c.id;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, 'user:' || NEW.decided_by, NEW.decision, jsonb_build_object('proposal', p.id, 'kind', p.kind, 'amount', p.amount, 'evidence_version', p.evidence_version), demo_now());
  RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT ON approvals FOR EACH ROW EXECUTE FUNCTION check_approval();

CREATE FUNCTION check_human_decision() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; BEGIN
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'handled_real' <> to_jsonb(OLD) - 'handled_real' OR OLD.handled_real IS NOT NULL THEN RAISE EXCEPTION 'human_decisions cannot be edited' USING ERRCODE = 'CW004'; END IF; RETURN NEW; END IF;
  -- Refusing someone their money, or declaring that none was sent, carries the same weight as approving a refund.
  IF NOT may_decide(NEW.decided_by, c.business_id, CASE WHEN NEW.choice IN ('decline', 'confirm_not_sent') THEN 'refund' ELSE 'courier_trace' END) THEN RAISE EXCEPTION 'this person cannot make that decision' USING ERRCODE = 'CW002'; END IF;
  IF c.status <> 'HUMAN_REVIEW' THEN RAISE EXCEPTION 'this case is not with a person' USING ERRCODE = 'CW004'; END IF;
  IF NEW.evidence_version <> c.evidence_version THEN RAISE EXCEPTION 'new evidence arrived: review the case again' USING ERRCODE = 'CW001'; END IF;
  IF (NEW.choice = 'confirm_not_sent') <> EXISTS (SELECT 1 FROM actions WHERE complaint_id = c.id AND status IN ('SENDING', 'UNKNOWN', 'CONFIRMED')) THEN
    RAISE EXCEPTION 'first settle whether the earlier action happened' USING ERRCODE = 'CW004'; END IF;
  IF NEW.choice = 'confirm_not_sent' AND EXISTS (SELECT 1 FROM actions WHERE complaint_id = c.id AND status = 'CONFIRMED') THEN RAISE EXCEPTION 'the provider has already confirmed this action' USING ERRCODE = 'CW004'; END IF;
  IF NEW.choice LIKE 'propose_%' AND EXISTS (SELECT 1 FROM actions WHERE order_id = c.order_id AND kind <> 'courier_trace' AND status = 'SETTLED') THEN RAISE EXCEPTION 'this order already had a refund or replacement' USING ERRCODE = 'CW004'; END IF;
  NEW.round := c.round; NEW.handled_real := NULL;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, 'user:' || NEW.decided_by, 'human_decision', jsonb_build_object('choice', NEW.choice), demo_now());
  RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT OR UPDATE ON human_decisions FOR EACH ROW EXECUTE FUNCTION check_human_decision();

CREATE FUNCTION check_action() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; p proposals; BEGIN
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE; SELECT * INTO p FROM proposals WHERE id = NEW.proposal_id;
  NEW.owner_epoch := c.owner_epoch; NEW.updated_real := now();
  IF TG_OP = 'INSERT' THEN
    IF p.complaint_id <> c.id OR NEW.status <> 'INTENDED' THEN RAISE EXCEPTION 'the action does not match its proposal' USING ERRCODE = 'CW004'; END IF;
    NEW.order_id := c.order_id; NEW.round := p.round; NEW.kind := p.kind; NEW.amount := p.amount; NEW.provider_ref := NULL;
    NEW.provider_key := concat_ws(':', c.id, p.round, p.kind, c.order_id); NEW.action_key := NEW.provider_key || ':p' || p.id;
    SELECT id INTO NEW.approval_id FROM approvals WHERE proposal_id = p.id;
    PERFORM require_authority(p, c);
  ELSE
    IF (NEW.action_key, NEW.provider_key, NEW.complaint_id, NEW.order_id, NEW.round, NEW.proposal_id, NEW.approval_id, NEW.kind, NEW.amount) IS DISTINCT FROM (OLD.action_key, OLD.provider_key, OLD.complaint_id, OLD.order_id, OLD.round, OLD.proposal_id, OLD.approval_id, OLD.kind, OLD.amount) THEN RAISE EXCEPTION 'an action cannot be rewritten' USING ERRCODE = 'CW004'; END IF;
    IF NEW.status = OLD.status THEN RETURN NEW; END IF;
    IF (OLD.status, NEW.status) NOT IN (('INTENDED', 'SENDING'), ('INTENDED', 'CANCELLED'), ('SENDING', 'CONFIRMED'), ('SENDING', 'UNKNOWN'), ('SENDING', 'FAILED'), ('UNKNOWN', 'SENDING'), ('UNKNOWN', 'CONFIRMED'), ('UNKNOWN', 'FAILED'), ('CONFIRMED', 'SETTLED'), ('CONFIRMED', 'FAILED')) THEN
      RAISE EXCEPTION 'an action cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'CW004'; END IF;
    -- The last check before anything leaves CASEWARD. Same row lock as new evidence, so one always sees the other.
    IF NEW.status = 'SENDING' THEN PERFORM require_authority(p, c); END IF;
  END IF;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, actor(), 'action', jsonb_build_object('kind', NEW.kind, 'status', NEW.status, 'key', NEW.action_key), demo_now());
  RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT OR UPDATE ON actions FOR EACH ROW EXECUTE FUNCTION check_action();

CREATE FUNCTION check_finding() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  IF NEW.kind = 'established' AND NOT EXISTS (SELECT 1 FROM finding_evidence fe JOIN evidence e ON e.id = fe.evidence_id WHERE fe.finding_id = NEW.id AND e.complaint_id = NEW.complaint_id AND e.outcome <> 'unavailable') THEN
    RAISE EXCEPTION 'an established finding needs evidence from the same case' USING ERRCODE = 'CW004'; END IF; RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER check_it AFTER INSERT ON findings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_finding();

CREATE FUNCTION check_claim() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ DECLARE cid text; BEGIN
  SELECT complaint_id INTO cid FROM messages WHERE id = NEW.message_id;
  IF NEW.evidence_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM evidence WHERE id = NEW.evidence_id AND complaint_id = cid) THEN RAISE EXCEPTION 'the claim cites evidence from another case' USING ERRCODE = 'CW004'; END IF;
  IF NEW.stage = 'approved' AND NOT EXISTS (SELECT 1 FROM approvals WHERE id = NEW.approval_id AND complaint_id = cid AND decision = 'approved') THEN RAISE EXCEPTION 'the message says approved, but nothing was' USING ERRCODE = 'CW004'; END IF;
  IF NEW.stage = 'executed' AND NOT EXISTS (SELECT 1 FROM actions WHERE action_key = NEW.action_key AND complaint_id = cid AND status IN ('CONFIRMED', 'SETTLED')) THEN RAISE EXCEPTION 'the message says done, but the action is not confirmed' USING ERRCODE = 'CW004'; END IF;
  IF NEW.stage = 'verified' AND NOT EXISTS (SELECT 1 FROM actions WHERE action_key = NEW.action_key AND complaint_id = cid AND status = 'SETTLED') THEN RAISE EXCEPTION 'the message says verified, but the action has not settled' USING ERRCODE = 'CW004'; END IF; RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT ON message_claims FOR EACH ROW EXECUTE FUNCTION check_claim();

CREATE FUNCTION check_person() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ DECLARE c complaints; BEGIN
  IF TG_TABLE_NAME = 'policies' THEN
    IF NOT may_decide(NEW.published_by, NEW.business_id, 'refund') THEN RAISE EXCEPTION 'only a manager can publish a policy' USING ERRCODE = 'CW002'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('policy:' || NEW.business_id, 0));
    SELECT coalesce(max(version), 0) + 1 INTO NEW.version FROM policies WHERE business_id = NEW.business_id; RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'demo_clock' THEN
    IF session_user = 'caseward_web' AND NOT EXISTS (SELECT 1 FROM users WHERE id = me() AND role = 'judge') THEN RAISE EXCEPTION 'only a judge can move the demo clock' USING ERRCODE = 'CW002'; END IF;
    IF NEW.ahead_by < OLD.ahead_by THEN RAISE EXCEPTION 'the demo clock only moves forward' USING ERRCODE = 'CW004'; END IF; RETURN NEW; END IF;
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id;
  IF TG_TABLE_NAME = 'acknowledgements' THEN
    IF NOT may_decide(NEW.user_id, c.business_id, 'courier_trace') THEN RAISE EXCEPTION 'only someone at this business can acknowledge the case' USING ERRCODE = 'CW002'; END IF;
    INSERT INTO complaint_events (complaint_id, actor, what, at_demo) VALUES (c.id, 'user:' || NEW.user_id, 'acknowledged', demo_now());
  ELSIF c.customer_id IS DISTINCT FROM NEW.customer_id OR c.status NOT IN ('AWAITING_CUSTOMER', 'UNCONFIRMED', 'RESOLVED', 'DECLINED') THEN RAISE EXCEPTION 'only this customer can answer, once an outcome has been reported' USING ERRCODE = 'CW002';
  ELSE NEW.round := c.round; INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, 'user:' || NEW.customer_id, 'customer_answer', jsonb_build_object('answer', NEW.answer), demo_now()); END IF; RETURN NEW; END $$;
CREATE TRIGGER check_it BEFORE INSERT ON policies FOR EACH ROW EXECUTE FUNCTION check_person();
CREATE TRIGGER check_it BEFORE INSERT ON acknowledgements FOR EACH ROW EXECUTE FUNCTION check_person();
CREATE TRIGGER check_it BEFORE INSERT ON confirmations FOR EACH ROW EXECUTE FUNCTION check_person();
CREATE TRIGGER check_it BEFORE UPDATE ON demo_clock FOR EACH ROW EXECUTE FUNCTION check_person();

-- What needs a worker's attention now ------------------------------------------------------

CREATE VIEW attention AS
SELECT c.id FROM complaints c
  LEFT JOIN LATERAL (SELECT * FROM proposals WHERE complaint_id = c.id ORDER BY id DESC LIMIT 1) p ON true
WHERE (c.next_try_real IS NULL OR c.next_try_real <= now()) AND (
  c.status IN ('OPEN', 'REOPENED', 'INVESTIGATING', 'ACTION_IN_PROGRESS', 'FOLLOWING_UP')
  OR (c.status = 'AWAITING_APPROVAL' AND (p.evidence_version <> c.evidence_version OR EXISTS (SELECT 1 FROM approvals WHERE proposal_id = p.id)))
  OR (c.status = 'NEEDS_INFO' AND EXISTS (SELECT 1 FROM evidence WHERE complaint_id = c.id AND source_kind = 'customer' AND at_demo > c.waiting_since_demo))
  OR (c.status = 'NEEDS_INFO' AND c.waiting_since_demo + follow_up_hours(c.id, 'confirm_within_hours', 168) <= demo_now())
  OR (c.status = 'HUMAN_REVIEW' AND (EXISTS (SELECT 1 FROM human_decisions WHERE complaint_id = c.id AND handled_real IS NULL) OR EXISTS (SELECT 1 FROM actions WHERE complaint_id = c.id AND round = c.round AND status IN ('SENDING', 'UNKNOWN', 'CONFIRMED'))))
  OR (c.status IN ('AWAITING_CUSTOMER', 'UNCONFIRMED') AND EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = c.id AND round = c.round))
  OR (c.status IN ('RESOLVED', 'DECLINED') AND EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = c.id AND round = c.round AND answer = 'not_fixed'))
  OR (c.status = 'AWAITING_CUSTOMER' AND c.waiting_since_demo + follow_up_hours(c.id, 'confirm_within_hours', 168) <= demo_now())
  OR EXISTS (SELECT 1 FROM business_requests WHERE complaint_id = c.id AND closed_demo IS NULL AND next_due_demo <= demo_now()));

-- Who may do what --------------------------------------------------------------------------

GRANT USAGE ON SCHEMA caseward TO caseward_web, caseward_worker;
GRANT SELECT ON ALL TABLES IN SCHEMA caseward TO caseward_worker;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA caseward TO caseward_web, caseward_worker;
GRANT INSERT ON evidence, findings, finding_evidence, proposals, actions, action_attempts, commitments, messages, message_claims, complaint_events TO caseward_worker;
GRANT UPDATE (status, failures, next_try_real) ON complaints TO caseward_worker;
GRANT UPDATE (status, provider_ref) ON actions TO caseward_worker;
GRANT UPDATE (status, evidence_id) ON commitments TO caseward_worker;
GRANT UPDATE (reminders, next_due_demo, escalated_demo) ON business_requests TO caseward_worker;
GRANT UPDATE (handled_real) ON human_decisions TO caseward_worker;

GRANT SELECT ON businesses, users, policies, orders, statuses, complaints, case_policies, acknowledgements, complaint_events, evidence, findings, finding_evidence, proposals, approvals, human_decisions, actions, commitments, business_requests, messages, confirmations, demo_clock TO caseward_web;
GRANT INSERT (id, order_id, customer_id, customer_words) ON complaints TO caseward_web;
GRANT INSERT (complaint_id, source, source_kind, payload, visibility) ON evidence TO caseward_web;
GRANT INSERT (proposal_id, decision, reason, decided_by) ON approvals TO caseward_web;
GRANT INSERT (complaint_id, evidence_version, choice, reason, decided_by) ON human_decisions TO caseward_web;
GRANT INSERT (complaint_id, user_id) ON acknowledgements TO caseward_web;
GRANT INSERT (complaint_id, customer_id, answer) ON confirmations TO caseward_web;
GRANT INSERT (business_id, contents, published_by) ON policies TO caseward_web;
GRANT UPDATE (ahead_by) ON demo_clock TO caseward_web;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA caseward FROM PUBLIC;
GRANT EXECUTE ON FUNCTION me(), actor(), demo_now(), follow_up_hours(text, text, numeric), fence(), fence_workflow(), require_fence(text), no_change() TO caseward_web, caseward_worker;
GRANT EXECUTE ON FUNCTION take_case(text), leave_case(text) TO caseward_worker;

-- Privacy: rows are filtered by the signed-in person, even if a page forgets to check.
CREATE FUNCTION sees_case(cid text, business_side boolean) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users u JOIN complaints c ON c.id = cid WHERE u.id = me() AND u.active AND (u.role = 'judge' OR u.business_id = c.business_id OR (NOT business_side AND u.id = c.customer_id)))
$$;
CREATE FUNCTION sees_business(bid text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ SELECT EXISTS (SELECT 1 FROM users WHERE id = me() AND active AND (role = 'judge' OR business_id = bid)) $$;
CREATE FUNCTION my_role() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ SELECT coalesce(business_role, role) FROM users WHERE id = me() AND active $$;
GRANT EXECUTE ON FUNCTION sees_case(text, boolean), sees_business(text), my_role() TO caseward_web;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'orders', 'policies', 'complaints', 'case_policies', 'acknowledgements', 'complaint_events', 'evidence', 'findings', 'finding_evidence', 'proposals', 'approvals', 'human_decisions', 'actions', 'action_attempts', 'commitments', 'business_requests', 'messages', 'message_claims', 'confirmations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY worker ON %I TO caseward_worker USING (true) WITH CHECK (true)', t);
  END LOOP;
  -- Business side only: reasoning, policy, approvals and the full audit trail
  FOREACH t IN ARRAY ARRAY['case_policies', 'complaint_events', 'findings', 'proposals', 'approvals', 'human_decisions', 'actions', 'business_requests'] LOOP
    EXECUTE format('CREATE POLICY web_read ON %I FOR SELECT TO caseward_web USING (sees_case(complaint_id, true))', t);
  END LOOP;
  -- Both sides
  FOREACH t IN ARRAY ARRAY['acknowledgements', 'commitments', 'confirmations'] LOOP
    EXECUTE format('CREATE POLICY web_read ON %I FOR SELECT TO caseward_web USING (sees_case(complaint_id, false))', t);
  END LOOP; END $$;
CREATE POLICY web_read ON users FOR SELECT TO caseward_web USING (id = me() OR sees_business(business_id));
CREATE POLICY web_read ON orders FOR SELECT TO caseward_web USING (customer_id = me() OR sees_business(business_id));
CREATE POLICY web_read ON policies FOR SELECT TO caseward_web USING (sees_business(business_id));
CREATE POLICY web_write ON policies FOR INSERT TO caseward_web WITH CHECK (published_by = me());
CREATE POLICY web_read ON complaints FOR SELECT TO caseward_web USING (customer_id = me() OR sees_business(business_id));
CREATE POLICY web_write ON complaints FOR INSERT TO caseward_web WITH CHECK (customer_id = me());
CREATE POLICY web_read ON finding_evidence FOR SELECT TO caseward_web USING (EXISTS (SELECT 1 FROM findings f WHERE f.id = finding_id));
CREATE POLICY web_read ON evidence FOR SELECT TO caseward_web USING (sees_case(complaint_id, visibility = 'business_only'));
CREATE POLICY web_write ON evidence FOR INSERT TO caseward_web WITH CHECK (sees_case(complaint_id, false) AND source_kind = CASE WHEN my_role() IN ('staff', 'manager') THEN 'business' WHEN my_role() = 'customer' THEN 'customer' END AND (visibility = 'shared' OR source_kind = 'business'));
CREATE POLICY web_read ON messages FOR SELECT TO caseward_web USING (sees_case(complaint_id, audience <> 'customer'));
CREATE POLICY web_write ON approvals FOR INSERT TO caseward_web WITH CHECK (decided_by = me());
CREATE POLICY web_write ON human_decisions FOR INSERT TO caseward_web WITH CHECK (decided_by = me());
CREATE POLICY web_write ON acknowledgements FOR INSERT TO caseward_web WITH CHECK (user_id = me());
CREATE POLICY web_write ON confirmations FOR INSERT TO caseward_web WITH CHECK (customer_id = me());
