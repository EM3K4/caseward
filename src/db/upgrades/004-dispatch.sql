-- Who may send. A worker can only record that an action should happen. The dispatcher, in the parent program that leads, is the only
-- sender, and needs a numbered permission from this file for every single request. The checks and the permission are one transaction.
--
-- What SENDING means is now exact: permission was saved, so the request may have left. It is saved before anything is sent.
-- UNKNOWN means nobody can show whether the provider acted. Time passing, a missing record or a person's belief never changes that into permission.

-- What each payment provider guarantees, from its documentation and tests. The dispatcher can't change this.
CREATE TABLE payment_providers (
  name text PRIMARY KEY,
  account text NOT NULL,
  simulated boolean NOT NULL,
  protected_for interval,                          -- how long it treats the same key as the same request. Empty: it has no repeat protection
  lookup boolean NOT NULL,                         -- it can be asked whether it knows a key. "Not found" never proves that a request can't still arrive
  repeats_tried text,                              -- how someone tried this out: the same key again, many at once, and after a lost reply. A provider's own claim isn't enough
  CONSTRAINT simulated_by_name CHECK (simulated = (name ~ '^simulated(-|$)')), -- the program reads the name, so it must be true
  -- Something on the network can send one request twice. Asking finds that out only after the money has moved twice, so a real provider must recognise the repeat.
  CONSTRAINT recognises_repeats CHECK (simulated OR coalesce(protected_for > interval '0', false)),
  CONSTRAINT repeats_were_tried CHECK (simulated OR coalesce(repeats_tried ~ '\S', false))
);
INSERT INTO payment_providers VALUES -- one simulated provider, in the four kinds that exist
  ('simulated', 'demo', true, '24 hours', true), ('simulated-keys-only', 'demo', true, '24 hours', false), ('simulated-lookup-only', 'demo', true, NULL, true), ('simulated-neither', 'demo', true, NULL, false);
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON payment_providers FOR EACH ROW EXECUTE FUNCTION no_change();

-- One row for each action, added by the database in the same transaction as the action itself.
CREATE TABLE action_outbox (
  action_key text PRIMARY KEY REFERENCES actions,
  complaint_id text NOT NULL REFERENCES complaints,
  request jsonb NOT NULL,                          -- exactly what the provider will be sent
  fingerprint text NOT NULL,
  evidence_version bigint NOT NULL,                -- what the permission to act was based on. Checked again just before sending
  policy_version int NOT NULL,
  policy_sha256 text NOT NULL,
  approval_id bigint,
  provider text REFERENCES payment_providers,      -- set when a dispatcher first claims it
  claimed_epoch bigint,                            -- the leader whose dispatcher has it
  claimed_real timestamptz,
  tries int NOT NULL DEFAULT 0,                    -- attempts and lookups in a row that settled nothing
  next_real timestamptz NOT NULL DEFAULT now(),
  held text,                                       -- why this can't go on without a person
  news boolean NOT NULL DEFAULT false,             -- something the worker hasn't dealt with yet
  created_real timestamptz NOT NULL DEFAULT now()
);

-- Every permission to send ever given. Never deleted, and its outcome is written once.
CREATE TABLE send_permits (
  id bigserial PRIMARY KEY,
  action_key text NOT NULL REFERENCES actions,
  once text NOT NULL,                              -- what may happen only once: the order, for anything of value
  provider text NOT NULL REFERENCES payment_providers,
  account text NOT NULL,
  repeat_protected boolean NOT NULL,
  provider_key text NOT NULL,
  fingerprint text NOT NULL,
  leader_epoch bigint NOT NULL,
  holder uuid NOT NULL,                            -- the one dispatcher it was given to. Only that one can say what became of it
  started_real timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text CHECK (outcome IN ('accepted', 'refused', 'never_left', 'unclear')),
  detail text,
  recorded_by uuid,                                -- the dispatcher that recorded this outcome. Not the holder: then the holder may still have news
  finished_real timestamptz,
  CHECK ((outcome IS NULL) = (finished_real IS NULL))
);
-- Without repeat protection: one request for each order, ever. The only exception is a request its own sender saw refused before anything left.
CREATE UNIQUE INDEX one_send_ever ON send_permits (once) WHERE NOT repeat_protected AND outcome IS DISTINCT FROM 'never_left';
CREATE UNIQUE INDEX one_at_a_time ON send_permits (once) WHERE outcome IS NULL;
CREATE INDEX permits_by_action ON send_permits (action_key);

-- What a manager learned from the provider about an unclear action. It settles the record. It never permits another request.
CREATE TABLE provider_confirmations (
  id bigserial PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES complaints,
  action_key text NOT NULL REFERENCES actions,
  finding text NOT NULL CHECK (finding IN ('carried_out', 'not_carried_out', 'settled_directly')),
  provider_reference text NOT NULL CHECK (length(btrim(provider_reference)) > 0), -- the provider's own refund, ticket or case number
  told_by text NOT NULL CHECK (length(btrim(told_by)) > 0),                       -- who at the provider, or which of its records
  told_real timestamptz NOT NULL,
  statement text NOT NULL CHECK (length(btrim(statement)) > 0),
  checked_real timestamptz,                        -- for settled_directly: when they last looked for CASEWARD's own request in the provider's records
  given_by text NOT NULL REFERENCES users,
  action_status text NOT NULL,                     -- set by the database: what the action looked like then
  evidence_id bigint REFERENCES evidence,          -- set by the database
  at_real timestamptz NOT NULL DEFAULT now(),
  handled_real timestamptz,
  handled_how text
);
CREATE UNIQUE INDEX one_waiting_confirmation ON provider_confirmations (action_key) WHERE handled_real IS NULL;

-- What a dispatcher heard after it was replaced is kept as evidence, once for each permission. See hand_in_late.
CREATE UNIQUE INDEX one_late_answer ON evidence ((payload->>'permit')) WHERE source = 'late_answer';
CREATE INDEX late_answers ON evidence (complaint_id) WHERE source = 'late_answer';

ALTER TABLE actions DROP CONSTRAINT actions_status_check, ADD CONSTRAINT actions_status_check CHECK (status IN ('INTENDED', 'SENDING', 'UNKNOWN', 'CONFIRMED', 'SETTLED', 'FAILED', 'CANCELLED', 'NOT_EXECUTED'));

-- Helpers ----------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION actor() RETURNS text LANGUAGE sql STABLE AS $$ SELECT CASE session_user WHEN 'caseward_worker' THEN 'worker' WHEN 'caseward_dispatcher' THEN 'dispatcher' ELSE coalesce('user:' || caseward.me(), 'system') END $$;
CREATE FUNCTION request_for(a actions) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT jsonb_build_object('key', a.provider_key, 'kind', a.kind, 'orderId', a.order_id, 'amount', a.amount, 'currency', currency) FROM orders WHERE id = a.order_id $$;
CREATE FUNCTION fingerprint_of(request jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT encode(sha256(convert_to(request::text, 'UTF8')), 'hex') $$;
CREATE FUNCTION only_once(a actions) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE a.kind WHEN 'courier_trace' THEN a.provider_key ELSE 'order:' || a.order_id END $$;
CREATE FUNCTION may_have_left(key text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM send_permits WHERE action_key = key AND (outcome IS NULL OR outcome IN ('accepted', 'unclear'))) $$;

-- Why CASEWARD may not start another refund or replacement for this order. Empty: nothing stands in the way.
CREATE FUNCTION order_closed(oid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT CASE WHEN 'SETTLED' = ANY (s) THEN 'settled' WHEN 'NOT_EXECUTED' = ANY (s) THEN 'not_executed' WHEN s && ARRAY['INTENDED', 'SENDING', 'UNKNOWN', 'CONFIRMED'] THEN 'under_way'
    WHEN EXISTS (SELECT 1 FROM send_permits WHERE once = 'order:' || oid AND (outcome IS DISTINCT FROM 'never_left') AND (outcome IS DISTINCT FROM 'refused' OR NOT repeat_protected)) THEN 'already_used' END
  FROM (SELECT coalesce(array_agg(status), '{}') AS s FROM actions WHERE order_id = oid AND kind <> 'courier_trace') x $$;

-- A request may still have gone through, or may still go through, although nothing on record shows it. Nobody may be told otherwise.
CREATE FUNCTION outcome_uncertain(a actions) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ SELECT a.status IN ('SENDING', 'UNKNOWN', 'NOT_EXECUTED') AND may_have_left(a.action_key) $$;
-- Every request that might have left is accounted for: the one dispatcher that held it says that it never sent it, or that the provider clearly refused it.
-- Empty: at least one isn't. This only changes what people are told. It opens nothing: may_have_left, order_closed and the check before a direct payment don't look at it.
CREATE FUNCTION accounted_for(a actions) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT CASE WHEN NOT outcome_uncertain(a) OR bool_or(how IS NULL) THEN NULL WHEN bool_or(how = 'refused') THEN 'refused' ELSE 'never_sent' END FROM (
    SELECT CASE WHEN s.outcome IN ('never_left', 'refused') THEN s.outcome ELSE (SELECT e.payload->>'answer' FROM evidence e WHERE e.source = 'late_answer' AND e.payload->>'permit' = s.id::text AND e.payload->>'answer' IN ('never_left', 'refused')) END AS how
    FROM send_permits s WHERE s.action_key = a.action_key) x $$;
-- What a page may say about the case: uncertain, refused, never_sent, or nothing.
CREATE FUNCTION case_doubt(cid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
  SELECT CASE WHEN bool_or(accounted_for(a) IS NULL) THEN 'uncertain' WHEN bool_or(accounted_for(a) = 'refused') THEN 'refused' WHEN count(*) > 0 THEN 'never_sent' END FROM actions a WHERE sees_case(cid, false) AND complaint_id = cid AND kind <> 'courier_trace' AND outcome_uncertain(a) $$;

-- What a late answer changes for people, compared with what the record says now. Empty: nothing, or nothing yet.
CREATE FUNCTION late_news(e evidence) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE a actions; f provider_confirmations; how text := e.payload->>'answer'; BEGIN
  IF e.source <> 'late_answer' THEN RETURN NULL; END IF;
  SELECT * INTO a FROM actions WHERE action_key = e.payload->>'action';
  SELECT * INTO f FROM provider_confirmations WHERE action_key = a.action_key AND handled_how = 'applied' ORDER BY id DESC LIMIT 1;
  IF a.status = 'SENDING' OR (a.status = 'UNKNOWN' AND (SELECT held IS NULL FROM action_outbox WHERE action_key = a.action_key)) THEN RETURN NULL; END IF; -- the dispatcher may still settle it by itself
  IF how IN ('refused', 'never_left') THEN
    -- That accounts for one request. It says nothing about a repeat of it
    RETURN CASE WHEN EXISTS (SELECT 1 FROM send_permits WHERE action_key = a.action_key AND id::text <> e.payload->>'permit' AND (outcome IS NULL OR outcome IN ('accepted', 'unclear'))) THEN NULL
      WHEN a.status IN ('UNKNOWN', 'NOT_EXECUTED') THEN 'did_not_happen'
      WHEN a.status IN ('CONFIRMED', 'SETTLED') AND f.finding = 'carried_out' THEN 'denied' END; END IF;
  IF a.status IN ('CONFIRMED', 'SETTLED') THEN
    RETURN CASE WHEN a.provider_ref = e.payload->>'ref' OR (f.finding = 'carried_out' AND (how = 'unclear' OR f.told_real >= e.at_real)) THEN NULL
      WHEN how = 'accepted' OR f.finding = 'settled_directly' THEN 'maybe_twice' END; END IF;
  RETURN CASE WHEN a.status = 'UNKNOWN' AND how = 'accepted' THEN 'accepted' WHEN a.status = 'NOT_EXECUTED' AND how = 'accepted' THEN 'contradicted' WHEN a.status = 'NOT_EXECUTED' THEN 'sent_late' END; END $$;

-- Actions -----------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION check_action() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; p proposals; BEGIN
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE; SELECT * INTO p FROM proposals WHERE id = NEW.proposal_id;
  NEW.owner_epoch := c.owner_epoch; NEW.updated_real := now();
  IF TG_OP = 'INSERT' THEN
    IF p.complaint_id <> c.id OR NEW.status <> 'INTENDED' THEN RAISE EXCEPTION 'the action does not match its proposal' USING ERRCODE = 'CW004'; END IF;
    NEW.order_id := c.order_id; NEW.round := p.round; NEW.kind := p.kind; NEW.amount := p.amount; NEW.provider_ref := NULL;
    NEW.provider_key := concat_ws(':', c.id, p.round, p.kind, c.order_id); NEW.action_key := NEW.provider_key || ':p' || p.id;
    SELECT id INTO NEW.approval_id FROM approvals WHERE proposal_id = p.id;
    PERFORM require_authority(p, c);
    IF p.kind <> 'courier_trace' AND order_closed(c.order_id) IN ('not_executed', 'already_used') THEN RAISE EXCEPTION 'CASEWARD may not send anything more for this order' USING ERRCODE = 'CW004'; END IF;
  ELSE
    IF (NEW.action_key, NEW.provider_key, NEW.complaint_id, NEW.order_id, NEW.round, NEW.proposal_id, NEW.approval_id, NEW.kind, NEW.amount) IS DISTINCT FROM (OLD.action_key, OLD.provider_key, OLD.complaint_id, OLD.order_id, OLD.round, OLD.proposal_id, OLD.approval_id, OLD.kind, OLD.amount) THEN RAISE EXCEPTION 'an action cannot be rewritten' USING ERRCODE = 'CW004'; END IF;
    IF NEW.status = OLD.status THEN
      IF NEW.provider_ref IS DISTINCT FROM OLD.provider_ref THEN RAISE EXCEPTION 'an action cannot be rewritten' USING ERRCODE = 'CW004'; END IF;
      RETURN NEW; END IF;
    IF (OLD.status, NEW.status) NOT IN (('INTENDED', 'SENDING'), ('INTENDED', 'CANCELLED'), ('SENDING', 'INTENDED'), ('SENDING', 'CONFIRMED'), ('SENDING', 'UNKNOWN'), ('SENDING', 'FAILED'), ('UNKNOWN', 'SENDING'), ('UNKNOWN', 'CONFIRMED'),
      ('UNKNOWN', 'NOT_EXECUTED'), ('CONFIRMED', 'SETTLED'), ('CONFIRMED', 'NOT_EXECUTED'), ('NOT_EXECUTED', 'CONFIRMED'), ('FAILED', 'CONFIRMED')) THEN
      RAISE EXCEPTION 'an action cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'CW004'; END IF;
    -- Cancelling something that never left is the only step open to anyone but the dispatcher. That includes the database's owner.
    IF NEW.status <> 'CANCELLED' AND session_user <> 'caseward_dispatcher' THEN RAISE EXCEPTION 'only the dispatcher can record that an action is %', NEW.status USING ERRCODE = 'CW002'; END IF;
    IF NEW.status IN ('CANCELLED', 'INTENDED', 'FAILED') AND may_have_left(NEW.action_key) THEN RAISE EXCEPTION 'a request may have left, so this action cannot become %', NEW.status USING ERRCODE = 'CW004'; END IF;
    IF NEW.status = 'SENDING' THEN
      PERFORM require_authority(p, c);
      IF NOT EXISTS (SELECT 1 FROM send_permits WHERE action_key = NEW.action_key AND outcome IS NULL) THEN RAISE EXCEPTION 'there is no permission to send this' USING ERRCODE = 'CW002'; END IF;
    END IF;
  END IF;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, actor(), 'action', jsonb_build_object('kind', NEW.kind, 'status', NEW.status, 'key', NEW.action_key), demo_now());
  RETURN NEW; END $$;

CREATE FUNCTION hand_over() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ DECLARE r jsonb := request_for(NEW); BEGIN
  INSERT INTO action_outbox (action_key, complaint_id, request, fingerprint, evidence_version, policy_version, policy_sha256, approval_id)
    SELECT NEW.action_key, NEW.complaint_id, r, fingerprint_of(r), p.evidence_version, k.version, k.sha256, NEW.approval_id FROM proposals p, case_policies k WHERE p.id = NEW.proposal_id AND k.complaint_id = NEW.complaint_id;
  RETURN NULL; END $$;

CREATE FUNCTION check_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF TG_OP = 'DELETE' OR (NEW.action_key, NEW.complaint_id, NEW.request, NEW.fingerprint, NEW.evidence_version, NEW.policy_version, NEW.policy_sha256, NEW.approval_id, NEW.created_real)
    IS DISTINCT FROM (OLD.action_key, OLD.complaint_id, OLD.request, OLD.fingerprint, OLD.evidence_version, OLD.policy_version, OLD.policy_sha256, OLD.approval_id, OLD.created_real) THEN RAISE EXCEPTION 'what was handed to the dispatcher cannot be rewritten' USING ERRCODE = 'CW004'; END IF;
  RETURN NEW; END $$;
CREATE FUNCTION check_permit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF session_user <> 'caseward_dispatcher' THEN RAISE EXCEPTION 'only the dispatcher can hold a permission to send' USING ERRCODE = 'CW002'; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.outcome IS NOT NULL OR to_jsonb(NEW) - ARRAY['outcome', 'detail', 'recorded_by', 'finished_real'] <> to_jsonb(OLD) - ARRAY['outcome', 'detail', 'recorded_by', 'finished_real'])) THEN RAISE EXCEPTION 'a permission to send cannot be rewritten' USING ERRCODE = 'CW004'; END IF;
  RETURN NEW; END $$;

-- Evidence: the provider's reports about CASEWARD's own actions come only from the dispatcher, so a worker can't invent a refund.
CREATE FUNCTION check_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF (NEW.source IN ('action_provider', 'courier_trace', 'late_answer') AND session_user <> 'caseward_dispatcher') OR (NEW.source = 'provider_confirmation' AND pg_trigger_depth() < 2)
    OR (session_user = 'caseward_worker' AND NOT (NEW.source_kind = 'simulated' AND NEW.source IN ('order_record', 'courier_scans'))) THEN RAISE EXCEPTION '% cannot come from here', NEW.source USING ERRCODE = 'CW002'; END IF;
  RETURN NEW; END $$;

-- As before, and it knows about late answers.
CREATE OR REPLACE FUNCTION weigh_evidence() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE before evidence; BEGIN
  PERFORM 1 FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE;
  IF session_user = 'caseward_web' THEN NEW.added_by := me(); END IF;
  NEW.at_demo := demo_now();
  IF NEW.source_kind IN ('customer', 'business') THEN NEW.material := true;
  ELSIF NEW.source = 'action_provider' THEN NEW.material := false;       -- reports on an action CASEWARD already took
  ELSIF NEW.source = 'late_answer' THEN NEW.material := late_news(NEW) IS NOT NULL; -- only if it changes what people should believe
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

-- People -------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION check_human_decision() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; BEGIN
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'handled_real' <> to_jsonb(OLD) - 'handled_real' OR OLD.handled_real IS NOT NULL THEN RAISE EXCEPTION 'human_decisions cannot be edited' USING ERRCODE = 'CW004'; END IF; RETURN NEW; END IF;
  -- "Nothing was sent" used to free the order for another refund. A belief can't do that, so it is no longer a decision anyone can make.
  IF NEW.choice = 'confirm_not_sent' THEN RAISE EXCEPTION 'record what the provider said instead' USING ERRCODE = 'CW004'; END IF;
  -- Refusing someone their money carries the same weight as approving a refund.
  IF NOT may_decide(NEW.decided_by, c.business_id, CASE WHEN NEW.choice = 'decline' THEN 'refund' ELSE 'courier_trace' END) THEN RAISE EXCEPTION 'this person cannot make that decision' USING ERRCODE = 'CW002'; END IF;
  IF c.status <> 'HUMAN_REVIEW' THEN RAISE EXCEPTION 'this case is not with a person' USING ERRCODE = 'CW004'; END IF;
  IF NEW.evidence_version <> c.evidence_version THEN RAISE EXCEPTION 'new evidence arrived: review the case again' USING ERRCODE = 'CW001'; END IF;
  IF EXISTS (SELECT 1 FROM actions WHERE complaint_id = c.id AND status IN ('SENDING', 'UNKNOWN', 'CONFIRMED')) THEN RAISE EXCEPTION 'first settle whether the earlier action happened' USING ERRCODE = 'CW004'; END IF;
  IF NEW.choice LIKE 'propose_%' AND order_closed(c.order_id) IS NOT NULL THEN RAISE EXCEPTION 'CASEWARD may not send anything more for this order (%)', order_closed(c.order_id) USING ERRCODE = 'CW004'; END IF;
  NEW.round := c.round; NEW.handled_real := NULL;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, 'user:' || NEW.decided_by, 'human_decision', jsonb_build_object('choice', NEW.choice), demo_now());
  RETURN NEW; END $$;

CREATE FUNCTION check_confirmation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; a actions; earlier timestamptz; BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'provider_confirmations cannot be deleted' USING ERRCODE = 'CW004'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.handled_real IS NOT NULL OR to_jsonb(NEW) - ARRAY['handled_real', 'handled_how'] <> to_jsonb(OLD) - ARRAY['handled_real', 'handled_how'] THEN RAISE EXCEPTION 'provider_confirmations cannot be edited' USING ERRCODE = 'CW004'; END IF; RETURN NEW; END IF;
  SELECT complaint_id INTO NEW.complaint_id FROM actions WHERE action_key = NEW.action_key;
  SELECT * INTO c FROM complaints WHERE id = NEW.complaint_id FOR NO KEY UPDATE; SELECT * INTO a FROM actions WHERE action_key = NEW.action_key;
  IF a.action_key IS NULL OR NOT may_decide(NEW.given_by, c.business_id, 'refund') THEN RAISE EXCEPTION 'only a manager of this business can record this' USING ERRCODE = 'CW002'; END IF;
  IF c.status <> 'HUMAN_REVIEW' OR a.round <> c.round THEN RAISE EXCEPTION 'this case is not with a person' USING ERRCODE = 'CW004'; END IF;
  IF NOT (CASE NEW.finding WHEN 'settled_directly' THEN a.status IN ('NOT_EXECUTED', 'FAILED') WHEN 'carried_out' THEN a.status IN ('UNKNOWN', 'CONFIRMED', 'NOT_EXECUTED') ELSE a.status IN ('UNKNOWN', 'CONFIRMED') END) THEN RAISE EXCEPTION 'there is nothing of that kind to settle' USING ERRCODE = 'CW004'; END IF;
  IF NEW.finding = 'settled_directly' AND EXISTS (SELECT 1 FROM actions WHERE order_id = a.order_id AND kind <> 'courier_trace' AND action_key <> a.action_key AND status NOT IN ('FAILED', 'CANCELLED')) THEN RAISE EXCEPTION 'another action for this order is under way' USING ERRCODE = 'CW004'; END IF;
  IF NEW.told_real > clock_timestamp() OR NEW.told_real < (SELECT max(started_real) FROM send_permits WHERE action_key = a.action_key) THEN RAISE EXCEPTION 'the provider must have said this after the request was made' USING ERRCODE = 'CW004'; END IF;
  SELECT max(told_real) INTO earlier FROM provider_confirmations WHERE action_key = a.action_key;
  IF NEW.finding <> 'settled_directly' AND NEW.told_real <= earlier THEN RAISE EXCEPTION 'this must be newer than what the provider said before' USING ERRCODE = 'CW004'; END IF;
  -- Someone who pays directly while CASEWARD's own request may still go through could pay twice. An older look doesn't count.
  IF NEW.finding = 'settled_directly' AND outcome_uncertain(a) AND (NEW.checked_real IS NULL OR NEW.checked_real > clock_timestamp()
      OR NEW.checked_real <= greatest(earlier, (SELECT max(at_real) FROM evidence WHERE complaint_id = c.id AND source = 'late_answer' AND payload->>'action' = a.action_key))) THEN
    RAISE EXCEPTION 'CASEWARD''s own request may still have gone through: check the provider''s records again before paying another way, and say when you checked' USING ERRCODE = 'CW004'; END IF;
  IF NEW.finding <> 'not_carried_out' AND EXISTS (SELECT 1 FROM actions WHERE provider_ref = NEW.provider_reference AND action_key <> a.action_key) THEN RAISE EXCEPTION 'that reference belongs to another action' USING ERRCODE = 'CW004'; END IF;
  IF a.status = 'CONFIRMED' AND NEW.finding = 'carried_out' AND a.provider_ref <> NEW.provider_reference THEN RAISE EXCEPTION 'the provider gave this action a different reference' USING ERRCODE = 'CW004'; END IF;
  NEW.action_status := a.status; NEW.handled_real := NULL; NEW.handled_how := NULL;
  INSERT INTO evidence (complaint_id, source, source_kind, payload, visibility) VALUES (c.id, 'provider_confirmation', 'business',
    jsonb_build_object('finding', NEW.finding, 'ref', NEW.provider_reference, 'told_by', NEW.told_by, 'told_at', NEW.told_real, 'statement', NEW.statement, 'checked_at', NEW.checked_real), 'business_only') RETURNING id INTO NEW.evidence_id;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (c.id, 'user:' || NEW.given_by, 'provider_confirmation', jsonb_build_object('finding', NEW.finding, 'action', a.action_key, 'evidence', NEW.evidence_id), demo_now());
  UPDATE action_outbox SET next_real = clock_timestamp() WHERE action_key = a.action_key;
  RETURN NEW; END $$;

-- For the worker ---------------------------------------------------------------------------

-- Calls off whatever was never sent. Says whether there was anything.
CREATE FUNCTION cancel_unsent(cid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_fence(cid); UPDATE actions SET status = 'CANCELLED' WHERE complaint_id = cid AND status = 'INTENDED'; RETURN FOUND; END $$;
CREATE FUNCTION news_read(cid text, key text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_fence(cid); UPDATE action_outbox SET news = false WHERE action_key = key AND complaint_id = cid; END $$;

CREATE OR REPLACE VIEW attention AS
SELECT c.id FROM complaints c
  LEFT JOIN LATERAL (SELECT * FROM proposals WHERE complaint_id = c.id ORDER BY id DESC LIMIT 1) p ON true
WHERE (c.next_try_real IS NULL OR c.next_try_real <= now()) AND (
  c.status IN ('OPEN', 'REOPENED', 'INVESTIGATING', 'ACTION_IN_PROGRESS', 'FOLLOWING_UP')
  OR (c.status = 'AWAITING_APPROVAL' AND (p.evidence_version <> c.evidence_version OR EXISTS (SELECT 1 FROM approvals WHERE proposal_id = p.id)))
  OR (c.status = 'NEEDS_INFO' AND EXISTS (SELECT 1 FROM evidence WHERE complaint_id = c.id AND source_kind = 'customer' AND at_demo > c.waiting_since_demo))
  OR (c.status = 'NEEDS_INFO' AND c.waiting_since_demo + follow_up_hours(c.id, 'confirm_within_hours', 168) <= demo_now())
  OR (c.status = 'HUMAN_REVIEW' AND (EXISTS (SELECT 1 FROM human_decisions WHERE complaint_id = c.id AND handled_real IS NULL) OR EXISTS (SELECT 1 FROM action_outbox o JOIN actions a USING (action_key) WHERE a.complaint_id = c.id AND a.round = c.round AND o.news)))
  -- The business declined just after the provider refused, before that news was read. The customer still has to hear of the refusal
  OR (c.status = 'DECLINED' AND EXISTS (SELECT 1 FROM action_outbox o JOIN actions a USING (action_key) WHERE a.complaint_id = c.id AND a.round = c.round AND a.status = 'FAILED' AND o.news))
  -- Whatever the case's status: a late answer that changes something, which nobody has been told about yet
  OR EXISTS (SELECT 1 FROM evidence e WHERE e.complaint_id = c.id AND e.source = 'late_answer' AND NOT EXISTS (SELECT 1 FROM messages WHERE complaint_id = c.id AND dedupe_key = concat('staff:late:', e.id, ':', late_news(e))) AND late_news(e) IS NOT NULL)
  OR (c.status IN ('AWAITING_CUSTOMER', 'UNCONFIRMED') AND EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = c.id AND round = c.round))
  OR (c.status IN ('RESOLVED', 'DECLINED') AND EXISTS (SELECT 1 FROM confirmations WHERE complaint_id = c.id AND round = c.round AND answer = 'not_fixed'))
  OR (c.status = 'AWAITING_CUSTOMER' AND c.waiting_since_demo + follow_up_hours(c.id, 'confirm_within_hours', 168) <= demo_now())
  OR EXISTS (SELECT 1 FROM business_requests WHERE complaint_id = c.id AND closed_demo IS NULL AND next_due_demo <= demo_now()));

-- For the dispatcher -----------------------------------------------------------------------
-- Every function needs the number of the lead it was started under. Once another parent leads, none of them does anything.

-- Locks the case, then returns the action. Same lock as new evidence, approvals and the worker, so one always sees the other.
CREATE FUNCTION hold_action(mine bigint, key text) RETURNS actions LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE a actions; BEGIN
  PERFORM require_lead(mine);
  PERFORM 1 FROM complaints WHERE id = (SELECT complaint_id FROM actions WHERE action_key = key) FOR NO KEY UPDATE;
  SELECT * INTO a FROM actions WHERE action_key = key FOR UPDATE; RETURN a; END $$;

CREATE FUNCTION tell_worker(key text, why_held text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  UPDATE action_outbox SET news = true, held = why_held WHERE action_key = key;
  UPDATE complaints SET next_try_real = NULL WHERE id = (SELECT complaint_id FROM actions WHERE action_key = key) AND next_try_real IS NOT NULL; END $$;

-- Nothing was settled this time. Wait longer each time, and after a few tries let a person know. Trying never ends in a guess.
CREATE FUNCTION not_settled(key text, delays_ms int[], most int) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE a actions; o action_outbox; hopeless boolean; BEGIN
  UPDATE action_outbox SET tries = tries + 1, next_real = clock_timestamp() + make_interval(secs => delays_ms[least(tries + 1, cardinality(delays_ms))] / 1000.0) WHERE action_key = key RETURNING * INTO o;
  SELECT * INTO a FROM actions WHERE action_key = key;
  IF a.status = 'UNKNOWN' AND o.held IS NULL THEN
    SELECT protected_for IS NULL AND NOT lookup INTO hopeless FROM payment_providers WHERE name = o.provider;
    IF hopeless THEN PERFORM tell_worker(key, 'no_proof'); ELSIF o.tries >= most THEN PERFORM tell_worker(key, 'not_settled'); END IF;
  ELSIF a.status = 'INTENDED' AND o.tries >= most THEN
    UPDATE actions SET status = 'CANCELLED' WHERE action_key = key; PERFORM tell_worker(key, 'could_not_send');
  END IF; END $$;

-- What a new leader does before sending anything. A permission another dispatcher held may have been used, so its action becomes UNKNOWN.
CREATE FUNCTION dispatch_begin(mine bigint, me uuid, with_provider text, delays_ms int[], most int) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE s record; n int := 0; BEGIN
  PERFORM require_lead(mine);
  IF NOT EXISTS (SELECT 1 FROM payment_providers WHERE name = with_provider) THEN RAISE EXCEPTION 'nothing is known about the provider %', with_provider USING ERRCODE = 'CW004'; END IF;
  FOR s IN SELECT id, action_key FROM send_permits WHERE outcome IS NULL AND (leader_epoch <> mine OR holder <> me) ORDER BY id LOOP
    PERFORM hold_action(mine, s.action_key);
    UPDATE send_permits SET outcome = 'unclear', detail = 'its dispatcher stopped before recording an answer', recorded_by = me, finished_real = clock_timestamp() WHERE id = s.id;
    UPDATE actions SET status = 'UNKNOWN' WHERE action_key = s.action_key AND status = 'SENDING';
    INSERT INTO action_attempts (action_key, what, result) VALUES (s.action_key, 'send', 'unclear: its dispatcher stopped before recording an answer');
    PERFORM not_settled(s.action_key, delays_ms, most); UPDATE action_outbox SET next_real = clock_timestamp() WHERE action_key = s.action_key; n := n + 1;
  END LOOP;
  FOR s IN SELECT action_key FROM action_outbox o JOIN actions a USING (action_key) WHERE a.status = 'UNKNOWN' AND o.held IS NULL AND o.provider <> with_provider LOOP
    PERFORM hold_action(mine, s.action_key); PERFORM tell_worker(s.action_key, 'other_provider'); END LOOP;
  RETURN n; END $$;

-- What is due now. "open" is a permission this same dispatcher was given but hasn't accounted for.
CREATE FUNCTION dispatch_work(mine bigint, me uuid, with_provider text) RETURNS TABLE (key text, complaint text, task text, number bigint, asked jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_lead(mine);
  RETURN QUERY SELECT s.action_key, a.complaint_id, 'open', s.id, NULL::jsonb FROM send_permits s JOIN actions a USING (action_key) WHERE s.outcome IS NULL AND s.leader_epoch = mine AND s.holder = me
    UNION ALL SELECT f.action_key, f.complaint_id, 'confirmation', f.id, CASE WHEN v.lookup THEN o.request END FROM provider_confirmations f JOIN actions a USING (action_key) JOIN action_outbox o USING (action_key) LEFT JOIN payment_providers v ON v.name = o.provider AND v.name = with_provider WHERE f.handled_real IS NULL;
  RETURN QUERY SELECT x.action_key, x.complaint_id, x.task, NULL::bigint, x.request FROM (
    SELECT o.action_key, o.complaint_id, o.next_real, o.request, CASE WHEN a.status = 'INTENDED' THEN 'send' WHEN o.provider IS DISTINCT FROM with_provider THEN NULL WHEN v.lookup THEN 'look'
      WHEN a.status = 'UNKNOWN' AND v.protected_for IS NOT NULL AND o.held IS NULL AND c.status = 'ACTION_IN_PROGRESS' THEN 'send' END AS task
    FROM action_outbox o JOIN actions a USING (action_key) JOIN complaints c ON c.id = o.complaint_id LEFT JOIN payment_providers v ON v.name = o.provider
    WHERE o.next_real <= clock_timestamp() AND (a.status IN ('INTENDED', 'UNKNOWN', 'CONFIRMED') OR (a.status = 'NOT_EXECUTED' AND c.status = 'HUMAN_REVIEW' AND c.round = a.round))) x
    WHERE x.task IS NOT NULL ORDER BY x.next_real LIMIT 20; END $$;

CREATE FUNCTION claim_send(mine bigint, key text, with_provider text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE a actions := hold_action(mine, key); BEGIN
  UPDATE action_outbox SET claimed_epoch = mine, claimed_real = clock_timestamp(), provider = with_provider WHERE action_key = key AND (a.status = 'INTENDED' OR (a.status = 'UNKNOWN' AND provider = with_provider)); RETURN FOUND; END $$;

-- THE ONLY PLACE PERMISSION TO SEND COMES FROM. Everything that made this action right is checked again here, and the permission is saved in the same transaction.
-- window_ms: how soon the request must begin. limit_ms: how long it may take. The lead must outlast both.
CREATE FUNCTION begin_send(mine bigint, me uuid, key text, window_ms int, limit_ms int, OUT permit bigint, OUT to_send jsonb, OUT stopped text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE a actions := hold_action(mine, key); o action_outbox; c complaints; p proposals; k case_policies; v payment_providers; needed interval := make_interval(secs => (window_ms + limit_ms) / 1000.0); BEGIN
  SELECT * INTO o FROM action_outbox WHERE action_key = key FOR UPDATE; SELECT * INTO c FROM complaints WHERE id = a.complaint_id; SELECT * INTO p FROM proposals WHERE id = a.proposal_id;
  SELECT * INTO k FROM case_policies WHERE complaint_id = c.id; SELECT * INTO v FROM payment_providers WHERE name = o.provider;
  IF o.claimed_epoch IS DISTINCT FROM mine OR v.name IS NULL OR a.status NOT IN ('INTENDED', 'UNKNOWN') THEN stopped := 'not_claimed'; RETURN; END IF;
  IF a.status = 'UNKNOWN' AND v.protected_for IS NULL THEN stopped := 'never_again'; RETURN; END IF;
  IF (SELECT until_real FROM runtime_leader) < clock_timestamp() + needed THEN stopped := 'lead_ending'; RETURN; END IF;

  stopped := CASE
    WHEN c.status <> 'ACTION_IN_PROGRESS' OR c.round <> a.round THEN 'case_moved'
    WHEN o.evidence_version <> c.evidence_version OR p.evidence_version <> c.evidence_version OR EXISTS (SELECT 1 FROM proposals WHERE complaint_id = c.id AND id > p.id) THEN 'new_evidence'
    WHEN (o.policy_version, o.policy_sha256) IS DISTINCT FROM (k.version, k.sha256) OR k.sha256 <> encode(sha256(convert_to(k.contents::text, 'UTF8')), 'hex') THEN 'policy_changed'
    WHEN o.approval_id IS DISTINCT FROM a.approval_id OR o.request IS DISTINCT FROM request_for(a) OR o.fingerprint <> fingerprint_of(o.request) OR (a.kind, a.amount) IS DISTINCT FROM (p.kind, p.amount) THEN 'request_changed'
    WHEN EXISTS (SELECT 1 FROM send_permits s WHERE s.once = only_once(a) AND s.outcome IS DISTINCT FROM 'never_left' AND NOT (s.outcome IS NOT DISTINCT FROM 'refused' AND s.repeat_protected)
      -- Only the same request, to the same provider, while it still promises to treat both as one
      AND NOT (v.protected_for IS NOT NULL AND s.repeat_protected AND s.outcome IS NOT NULL AND (s.provider, s.account, s.provider_key, s.fingerprint) = (v.name, v.account, a.provider_key, o.fingerprint) AND s.started_real + v.protected_for > clock_timestamp() + needed)) THEN 'already_used' END;
  IF stopped IS NULL THEN
    BEGIN PERFORM require_authority(p, c); EXCEPTION WHEN SQLSTATE 'CW001' THEN stopped := 'new_evidence'; WHEN SQLSTATE 'CW002' THEN stopped := 'not_authorised'; END;
  END IF;
  IF stopped IS NOT NULL THEN
    IF a.status = 'INTENDED' THEN UPDATE actions SET status = 'CANCELLED' WHERE action_key = key; END IF; -- an UNKNOWN one stays UNKNOWN
    PERFORM tell_worker(key, stopped); RETURN; END IF;

  INSERT INTO send_permits (action_key, once, provider, account, repeat_protected, provider_key, fingerprint, leader_epoch, holder)
    VALUES (key, only_once(a), v.name, v.account, v.protected_for IS NOT NULL, a.provider_key, o.fingerprint, mine, me) RETURNING id INTO permit;
  UPDATE actions SET status = 'SENDING' WHERE action_key = key;
  to_send := o.request; END $$;

CREATE FUNCTION save_report(a actions, ref text, settled boolean, result jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  IF a.status NOT IN ('CONFIRMED', 'SETTLED') THEN
    UPDATE actions SET status = 'CONFIRMED', provider_ref = ref WHERE action_key = a.action_key;
    INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES (a.complaint_id, 'action_provider', 'simulated', jsonb_build_object('ref', ref, 'status', 'accepted')); END IF;
  IF settled AND a.status <> 'SETTLED' THEN
    UPDATE actions SET status = 'SETTLED' WHERE action_key = a.action_key;
    INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES (a.complaint_id, 'action_provider', 'simulated', jsonb_build_object('ref', ref, 'status', 'settled'));
    IF a.kind = 'courier_trace' THEN INSERT INTO evidence (complaint_id, source, source_kind, payload) VALUES (a.complaint_id, 'courier_trace', 'simulated', coalesce(result, '{}')); END IF; END IF;
  UPDATE action_outbox SET tries = 0, next_real = clock_timestamp() WHERE action_key = a.action_key; PERFORM tell_worker(a.action_key, NULL); END $$; -- to the back of the queue

-- What became of a permission. Only the dispatcher that was given it can say, and only while it still leads.
CREATE FUNCTION record_send(mine bigint, me uuid, permit bigint, how text, ref text, settled boolean, result jsonb, why text, delays_ms int[], most int) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE s send_permits; a actions; BEGIN
  SELECT * INTO s FROM send_permits WHERE id = permit; a := hold_action(mine, s.action_key);
  IF s.leader_epoch <> mine OR s.holder <> me THEN RAISE EXCEPTION 'another dispatcher was given this permission' USING ERRCODE = 'CW003'; END IF;
  SELECT * INTO s FROM send_permits WHERE id = permit FOR UPDATE; IF s.outcome IS NOT NULL THEN RETURN; END IF; -- already recorded: the earlier reply was lost
  UPDATE send_permits SET outcome = how, detail = left(why, 200), recorded_by = me, finished_real = clock_timestamp() WHERE id = permit;
  INSERT INTO action_attempts (action_key, what, result) VALUES (a.action_key, 'send', left(how || ': ' || why, 200));
  IF how = 'accepted' THEN PERFORM save_report(a, ref, settled, result);
  ELSIF may_have_left(a.action_key) THEN -- this one, or an earlier one of the same action
    UPDATE actions SET status = 'UNKNOWN' WHERE action_key = a.action_key; PERFORM not_settled(a.action_key, delays_ms, most);
  ELSIF how = 'refused' THEN UPDATE actions SET status = 'FAILED' WHERE action_key = a.action_key; PERFORM tell_worker(a.action_key, 'refused');
  ELSE UPDATE actions SET status = 'INTENDED' WHERE action_key = a.action_key; PERFORM not_settled(a.action_key, delays_ms, most); END IF; END $$;

-- THE ONLY THING a dispatcher can do once it no longer leads: hand in what it heard about the one permission it was given. The answer is kept as evidence, once.
-- It changes no action, permission, order or case status, so it can't make anything sendable. The worker that has the case now tells people. True: it was new.
CREATE FUNCTION hand_in_late(mine bigint, me uuid, permit bigint, request jsonb, how text, ref text, settled boolean, why text, age_ms bigint) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE s send_permits; a actions; before jsonb; eid bigint; at timestamptz; BEGIN
  SELECT * INTO s FROM send_permits WHERE id = permit; SELECT * INTO a FROM actions WHERE action_key = s.action_key;
  IF s.id IS NULL OR s.leader_epoch IS DISTINCT FROM mine OR s.holder IS DISTINCT FROM me THEN RAISE EXCEPTION 'another dispatcher was given this permission' USING ERRCODE = 'CW003'; END IF;
  IF NOT EXISTS (SELECT 1 FROM action_outbox o WHERE o.action_key = s.action_key AND o.request = hand_in_late.request AND o.fingerprint = s.fingerprint) THEN RAISE EXCEPTION 'that permission was for another request' USING ERRCODE = 'CW002'; END IF;
  IF how IS NULL OR how NOT IN ('accepted', 'refused', 'never_left', 'unclear') OR (how = 'accepted') <> (coalesce(btrim(ref), '') <> '') THEN RAISE EXCEPTION 'that is not an answer' USING ERRCODE = 'CW004'; END IF;
  IF EXISTS (SELECT 1 FROM runtime_leader WHERE epoch = mine AND until_real > clock_timestamp()) THEN RAISE EXCEPTION 'this dispatcher still leads, so it must record its answer the ordinary way' USING ERRCODE = 'CW004'; END IF;
  PERFORM 1 FROM complaints WHERE id = a.complaint_id FOR NO KEY UPDATE; -- one at a time
  SELECT * INTO s FROM send_permits WHERE id = permit; SELECT * INTO a FROM actions WHERE action_key = s.action_key;
  IF s.recorded_by = me THEN RETURN false; END IF; -- it was recorded while it led. Only the reply was lost
  SELECT payload INTO before FROM evidence WHERE source = 'late_answer' AND payload->>'permit' = permit::text;
  IF before IS NOT NULL THEN
    IF (before->>'answer', before->>'ref') IS DISTINCT FROM (how, left(ref, 200)) THEN RAISE EXCEPTION 'this dispatcher has already given another answer' USING ERRCODE = 'CW004'; END IF; RETURN false; END IF;
  at := clock_timestamp();
  INSERT INTO evidence (complaint_id, source, source_kind, at_real, payload, visibility) VALUES (a.complaint_id, 'late_answer', 'simulated', at, jsonb_build_object('permit', permit::text, 'action', a.action_key, 'answer', how, 'ref', left(ref, 200), 'settled', coalesce(settled, false), 'why', left(why, 200),
    'answered_at', greatest(s.started_real, at - make_interval(secs => greatest(age_ms, 0) / 1000.0)), 'received_at', at, 'record_said', a.status, 'record_ref', a.provider_ref), 'business_only') RETURNING id INTO eid;
  INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (a.complaint_id, 'dispatcher', 'late_answer', jsonb_build_object('action', a.action_key, 'evidence', eid), demo_now());
  RETURN true; END $$;

-- What the provider said when asked. "Not found" settles nothing by itself. True: it is worth asking begin_send whether the same request may go again.
CREATE FUNCTION record_look(mine bigint, key text, how text, ref text, settled boolean, result jsonb, why text, delays_ms int[], most int, again_ms int) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE a actions := hold_action(mine, key); BEGIN
  IF a.status NOT IN ('UNKNOWN', 'CONFIRMED', 'NOT_EXECUTED') THEN RETURN false; END IF;
  IF how = 'found' AND (a.status <> 'CONFIRMED' OR (a.provider_ref = ref AND settled)) THEN
    INSERT INTO action_attempts (action_key, what, result) VALUES (key, 'lookup', left('found ' || ref || CASE WHEN settled THEN ', settled' ELSE '' END, 200)); PERFORM save_report(a, ref, settled, result);
    UPDATE action_outbox SET next_real = clock_timestamp() + make_interval(secs => again_ms / 1000.0) WHERE action_key = key;
  ELSIF a.status = 'CONFIRMED' THEN -- accepted and not finished yet. The promise's own date decides when that is too long
    UPDATE action_outbox SET next_real = clock_timestamp() + make_interval(secs => CASE WHEN how = 'found' THEN again_ms ELSE delays_ms[1] END / 1000.0) WHERE action_key = key;
  ELSE
    INSERT INTO action_attempts (action_key, what, result) VALUES (key, 'lookup', left(how || ': ' || why, 200)); PERFORM not_settled(key, delays_ms, most);
    RETURN how = 'not_found' AND a.status = 'UNKNOWN' AND EXISTS (SELECT 1 FROM action_outbox o JOIN payment_providers v ON v.name = o.provider JOIN complaints c ON c.id = o.complaint_id WHERE o.action_key = key AND o.held IS NULL AND v.protected_for IS NOT NULL AND c.status = 'ACTION_IN_PROGRESS');
  END IF; RETURN false; END $$;

-- Applies what a manager learned, unless the provider's own record has settled it in the meantime.
CREATE FUNCTION apply_confirmation(mine bigint, number bigint) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$
DECLARE f provider_confirmations; a actions; how text := 'applied'; BEGIN
  SELECT * INTO f FROM provider_confirmations WHERE id = number; a := hold_action(mine, f.action_key);
  SELECT * INTO f FROM provider_confirmations WHERE id = number FOR UPDATE; IF f.handled_real IS NOT NULL THEN RETURN f.handled_how; END IF;
  IF a.status <> f.action_status THEN how := 'the provider''s own record came first';
  ELSIF f.finding = 'not_carried_out' THEN UPDATE actions SET status = 'NOT_EXECUTED' WHERE action_key = a.action_key;
  ELSE
    IF a.status <> 'CONFIRMED' THEN UPDATE actions SET status = 'CONFIRMED', provider_ref = f.provider_reference WHERE action_key = a.action_key; END IF;
    UPDATE actions SET status = 'SETTLED' WHERE action_key = a.action_key;
  END IF;
  UPDATE provider_confirmations SET handled_real = clock_timestamp(), handled_how = how WHERE id = number;
  IF how = 'applied' THEN PERFORM tell_worker(a.action_key, NULL); END IF; RETURN how; END $$;

-- The dispatcher itself ran into trouble with this action before asking for permission, or while looking.
CREATE FUNCTION dispatch_trouble(mine bigint, key text, delays_ms int[], most int) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp SET lock_timeout = '1s' AS $$ BEGIN
  PERFORM hold_action(mine, key); PERFORM not_settled(key, delays_ms, most); END $$;

-- Actions from before this upgrade ---------------------------------------------------------
-- Their requests were sent by workers, to the simulated provider with repeat protection. Whatever may have left gets a permission on record, so nothing can treat the order as untouched.
ALTER TABLE actions DISABLE TRIGGER USER;
INSERT INTO action_outbox (action_key, complaint_id, request, fingerprint, evidence_version, policy_version, policy_sha256, approval_id, provider)
  SELECT a.action_key, a.complaint_id, request_for(a), fingerprint_of(request_for(a)), p.evidence_version, k.version, k.sha256, a.approval_id, CASE WHEN a.status NOT IN ('INTENDED', 'CANCELLED') THEN 'simulated' END
  FROM actions a JOIN proposals p ON p.id = a.proposal_id JOIN case_policies k ON k.complaint_id = a.complaint_id;
INSERT INTO send_permits (action_key, once, provider, account, repeat_protected, provider_key, fingerprint, leader_epoch, holder, started_real, outcome, detail, finished_real)
  SELECT a.action_key, only_once(a), 'simulated', 'demo', true, a.provider_key, fingerprint_of(request_for(a)), 0, '00000000-0000-0000-0000-000000000000', a.updated_real,
    CASE WHEN a.status IN ('CONFIRMED', 'SETTLED') THEN 'accepted' WHEN a.status = 'FAILED' AND EXISTS (SELECT 1 FROM action_attempts t WHERE t.action_key = a.action_key AND t.result LIKE 'refused%') THEN 'refused' ELSE 'unclear' END,
    'sent by a worker, before only the dispatcher could send', now() FROM actions a WHERE a.status NOT IN ('INTENDED', 'CANCELLED');
UPDATE actions SET status = 'UNKNOWN' WHERE status = 'SENDING';
ALTER TABLE actions ENABLE TRIGGER USER;

CREATE TRIGGER c_hand_over AFTER INSERT ON actions FOR EACH ROW EXECUTE FUNCTION hand_over();
CREATE TRIGGER check_it BEFORE UPDATE OR DELETE ON action_outbox FOR EACH ROW EXECUTE FUNCTION check_outbox();
CREATE TRIGGER check_it BEFORE INSERT OR UPDATE OR DELETE ON send_permits FOR EACH ROW EXECUTE FUNCTION check_permit();
CREATE TRIGGER check_it BEFORE INSERT OR UPDATE OR DELETE ON provider_confirmations FOR EACH ROW EXECUTE FUNCTION check_confirmation();
CREATE TRIGGER a_source BEFORE INSERT ON evidence FOR EACH ROW EXECUTE FUNCTION check_source();

-- Who may do what --------------------------------------------------------------------------

REVOKE UPDATE (status, provider_ref) ON actions FROM caseward_worker;
REVOKE INSERT ON action_attempts FROM caseward_worker;
GRANT SELECT ON payment_providers, action_outbox, send_permits, provider_confirmations TO caseward_worker;
GRANT SELECT ON provider_confirmations TO caseward_web;
GRANT INSERT (action_key, finding, provider_reference, told_by, told_real, statement, checked_real, given_by) ON provider_confirmations TO caseward_web;
GRANT USAGE ON SEQUENCE provider_confirmations_id_seq TO caseward_web;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['action_outbox', 'send_permits', 'provider_confirmations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY worker ON %I FOR SELECT TO caseward_worker USING (true)', t);
  END LOOP; END $$;
CREATE POLICY web_read ON provider_confirmations FOR SELECT TO caseward_web USING (sees_case(complaint_id, true));
CREATE POLICY web_write ON provider_confirmations FOR INSERT TO caseward_web WITH CHECK (given_by = me());

REVOKE EXECUTE ON FUNCTION request_for(actions), fingerprint_of(jsonb), only_once(actions), may_have_left(text), order_closed(text), outcome_uncertain(actions), accounted_for(actions), case_doubt(text), late_news(evidence), hand_over(), check_outbox(), check_permit(), check_source(), check_confirmation(), cancel_unsent(text), news_read(text, text),
  hold_action(bigint, text), tell_worker(text, text), not_settled(text, int[], int), dispatch_begin(bigint, uuid, text, int[], int), dispatch_work(bigint, uuid, text), claim_send(bigint, text, text), begin_send(bigint, uuid, text, int, int), save_report(actions, text, boolean, jsonb),
  record_send(bigint, uuid, bigint, text, text, boolean, jsonb, text, int[], int), record_look(bigint, text, text, text, boolean, jsonb, text, int[], int, int), apply_confirmation(bigint, bigint), dispatch_trouble(bigint, text, int[], int), hand_in_late(bigint, uuid, bigint, jsonb, text, text, boolean, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION order_closed(text), cancel_unsent(text), news_read(text, text), outcome_uncertain(actions), accounted_for(actions), late_news(evidence) TO caseward_worker;
GRANT EXECUTE ON FUNCTION case_doubt(text) TO caseward_web;
-- The dispatcher's login can run these functions and nothing else. It can't read or write a single table.
GRANT USAGE ON SCHEMA caseward TO caseward_dispatcher;
GRANT EXECUTE ON FUNCTION dispatch_begin(bigint, uuid, text, int[], int), dispatch_work(bigint, uuid, text), claim_send(bigint, text, text), begin_send(bigint, uuid, text, int, int), record_send(bigint, uuid, bigint, text, text, boolean, jsonb, text, int[], int),
  record_look(bigint, text, text, text, boolean, jsonb, text, int[], int, int), apply_confirmation(bigint, bigint), dispatch_trouble(bigint, text, int[], int), hand_in_late(bigint, uuid, bigint, jsonb, text, text, boolean, text, bigint) TO caseward_dispatcher;
