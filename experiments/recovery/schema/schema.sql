-- CASEWARD draft schema (design artefact, Phase 4). Applied and checked by check-schema.mjs.
CREATE SCHEMA caseward; CREATE SCHEMA omega;
SET search_path = caseward;

-- People and policy ---------------------------------------------------------------
CREATE TABLE businesses (id text PRIMARY KEY, name text NOT NULL);
CREATE TABLE users (id text PRIMARY KEY, display_name text NOT NULL, role text NOT NULL CHECK (role IN ('customer','business','judge')),
  business_id text REFERENCES businesses, CHECK ((role = 'business') = (business_id IS NOT NULL)));
CREATE TABLE policies (id bigserial PRIMARY KEY, business_id text NOT NULL REFERENCES businesses, version int NOT NULL,
  rules jsonb NOT NULL,                       -- {"auto": {"courier_trace": {}, "refund": {"max_amount": 500}}}; anything absent needs approval
  created_by text NOT NULL REFERENCES users, UNIQUE (business_id, version));
CREATE TABLE orders (id text PRIMARY KEY, business_id text NOT NULL REFERENCES businesses, customer_id text NOT NULL REFERENCES users,
  amount numeric NOT NULL CHECK (amount > 0), currency text NOT NULL, ship_to jsonb NOT NULL, simulated boolean NOT NULL DEFAULT true);

-- The shared complaint record -------------------------------------------------------
CREATE TABLE status_transitions (from_status text, to_status text, PRIMARY KEY (from_status, to_status));
INSERT INTO status_transitions VALUES
 ('OPEN','INVESTIGATING'),
 ('INVESTIGATING','NEEDS_INFO'),('INVESTIGATING','AWAITING_APPROVAL'),('INVESTIGATING','ACTION_IN_PROGRESS'),('INVESTIGATING','HUMAN_REVIEW'),
 ('NEEDS_INFO','INVESTIGATING'),('NEEDS_INFO','HUMAN_REVIEW'),
 ('AWAITING_APPROVAL','ACTION_IN_PROGRESS'),('AWAITING_APPROVAL','HUMAN_REVIEW'),('AWAITING_APPROVAL','DECLINED'),
 ('HUMAN_REVIEW','INVESTIGATING'),('HUMAN_REVIEW','AWAITING_APPROVAL'),('HUMAN_REVIEW','DECLINED'),
 ('ACTION_IN_PROGRESS','FOLLOWING_UP'),('ACTION_IN_PROGRESS','HUMAN_REVIEW'),
 ('FOLLOWING_UP','AWAITING_CUSTOMER'),('FOLLOWING_UP','INVESTIGATING'),('FOLLOWING_UP','HUMAN_REVIEW'),
 ('AWAITING_CUSTOMER','RESOLVED'),('AWAITING_CUSTOMER','UNCONFIRMED'),('AWAITING_CUSTOMER','REOPENED'),
 ('UNCONFIRMED','RESOLVED'),('UNCONFIRMED','REOPENED'),('RESOLVED','REOPENED'),('DECLINED','REOPENED'),('REOPENED','INVESTIGATING');
CREATE TABLE complaints (id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders, customer_id text NOT NULL REFERENCES users,
  business_id text NOT NULL REFERENCES businesses, kind text NOT NULL CHECK (kind = 'missing_delivery'), customer_words text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN', round int NOT NULL DEFAULT 1, policy_id bigint NOT NULL REFERENCES policies,
  owner_epoch bigint NOT NULL DEFAULT 0, opened_real timestamptz NOT NULL DEFAULT now(), opened_demo timestamptz NOT NULL);
CREATE UNIQUE INDEX one_open_complaint ON complaints(order_id) WHERE status NOT IN ('RESOLVED','DECLINED');
CREATE TABLE acknowledgements (complaint_id text PRIMARY KEY REFERENCES complaints, user_id text NOT NULL REFERENCES users, at_real timestamptz NOT NULL DEFAULT now());

-- Evidence ------------------------------------------------------------------------------
CREATE TABLE evidence (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, source text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('simulated','customer','business')), outcome text NOT NULL CHECK (outcome IN ('returned','not_found','unavailable')),
  payload jsonb, visibility text NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared','business_only')), at_real timestamptz NOT NULL DEFAULT now(), at_demo timestamptz NOT NULL);
CREATE TABLE findings (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, kind text NOT NULL CHECK (kind IN ('established','disputed','unknown')), statement text NOT NULL);
CREATE TABLE finding_evidence (finding_id bigint REFERENCES findings, evidence_id bigint REFERENCES evidence, PRIMARY KEY (finding_id, evidence_id));

-- Permission and action ---------------------------------------------------------------------
CREATE TABLE approvals (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, action_kind text NOT NULL, amount numeric,
  decision text NOT NULL CHECK (decision IN ('approved','declined')), reason text NOT NULL, decided_by text NOT NULL REFERENCES users, at_real timestamptz NOT NULL DEFAULT now());
CREATE TABLE actions (action_key text PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, order_id text NOT NULL REFERENCES orders,
  kind text NOT NULL CHECK (kind IN ('refund','replacement','courier_trace')), amount numeric, authority text NOT NULL CHECK (authority IN ('policy','approval')),
  policy_id bigint NOT NULL REFERENCES policies, approval_id bigint UNIQUE REFERENCES approvals,
  status text NOT NULL DEFAULT 'INTENDED' CHECK (status IN ('INTENDED','SENDING','UNKNOWN','CONFIRMED','SETTLED','FAILED')),
  provider_ref text UNIQUE, round int NOT NULL DEFAULT 1, owner_epoch bigint NOT NULL, updated_real timestamptz NOT NULL DEFAULT now(),
  CHECK ((authority = 'approval') = (approval_id IS NOT NULL)), CHECK (kind <> 'refund' OR amount > 0),
  CHECK (status NOT IN ('CONFIRMED','SETTLED') OR provider_ref IS NOT NULL));
CREATE UNIQUE INDEX one_live_remedy ON actions(order_id) WHERE kind IN ('refund','replacement') AND status <> 'FAILED';
CREATE TABLE action_attempts (id bigserial PRIMARY KEY, action_key text NOT NULL REFERENCES actions, what text NOT NULL CHECK (what IN ('send','lookup')), result text, at_real timestamptz NOT NULL DEFAULT now());
CREATE TABLE commitments (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, action_key text REFERENCES actions, promise text NOT NULL,
  owner text NOT NULL CHECK (owner IN ('business','courier','caseward')), round int NOT NULL DEFAULT 1, due_demo timestamptz NOT NULL, status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','KEPT','MISSED')),
  evidence_id bigint REFERENCES evidence, CHECK (status <> 'KEPT' OR evidence_id IS NOT NULL));

-- Communication ----------------------------------------------------------------------------------
CREATE TABLE messages (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, author text NOT NULL CHECK (author IN ('customer','business','agent','template')),
  audience text NOT NULL CHECK (audience IN ('shared','business_only')), body text NOT NULL, at_real timestamptz NOT NULL DEFAULT now(), at_demo timestamptz NOT NULL);
CREATE TABLE message_claims (message_id bigint NOT NULL REFERENCES messages, claim text NOT NULL, stage text NOT NULL CHECK (stage IN ('fact','proposed','approved','executed','verified')),
  evidence_id bigint REFERENCES evidence, approval_id bigint REFERENCES approvals, action_key text REFERENCES actions, PRIMARY KEY (message_id, claim),
  CHECK (stage NOT IN ('fact') OR evidence_id IS NOT NULL), CHECK (stage <> 'approved' OR approval_id IS NOT NULL), CHECK (stage NOT IN ('executed','verified') OR action_key IS NOT NULL));
CREATE TABLE confirmations (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, round int NOT NULL, customer_id text NOT NULL REFERENCES users, answer text NOT NULL CHECK (answer IN ('fixed','not_fixed')), UNIQUE (complaint_id, round, answer));

-- Events, clock, learning, evals ---------------------------------------------------------------------
CREATE TABLE inbox_events (source text, external_id text, complaint_id text REFERENCES complaints, payload jsonb NOT NULL, handled_real timestamptz, PRIMARY KEY (source, external_id));
CREATE TABLE complaint_events (id bigserial PRIMARY KEY, complaint_id text NOT NULL REFERENCES complaints, actor text NOT NULL, what text NOT NULL, detail jsonb, at_real timestamptz NOT NULL DEFAULT now(), at_demo timestamptz NOT NULL);
CREATE TABLE demo_clock (only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row), ahead_by interval NOT NULL DEFAULT '0' CHECK (ahead_by >= '0'));
INSERT INTO demo_clock DEFAULT VALUES;
CREATE FUNCTION demo_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT now() + ahead_by FROM caseward.demo_clock $$;
CREATE TABLE lessons (id bigserial PRIMARY KEY, business_id text NOT NULL REFERENCES businesses, statement text NOT NULL, from_complaint text NOT NULL REFERENCES complaints, active boolean NOT NULL DEFAULT true);
CREATE TABLE eval_runs (id bigserial PRIMARY KEY, code_version text NOT NULL, model text NOT NULL, scripted boolean NOT NULL, lessons_on boolean NOT NULL, at_real timestamptz NOT NULL DEFAULT now());
CREATE TABLE eval_results (run_id bigint REFERENCES eval_runs, task text, area text NOT NULL, passed boolean NOT NULL, detail jsonb, PRIMARY KEY (run_id, task, area));

-- Rules the application cannot bypass --------------------------------------------------------------------
CREATE FUNCTION no_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER t BEFORE UPDATE OR DELETE ON evidence FOR EACH ROW EXECUTE FUNCTION no_change();
CREATE TRIGGER t BEFORE UPDATE OR DELETE ON complaint_events FOR EACH ROW EXECUTE FUNCTION no_change();
CREATE TRIGGER t BEFORE UPDATE OR DELETE ON policies FOR EACH ROW EXECUTE FUNCTION no_change();
CREATE TRIGGER t BEFORE UPDATE OR DELETE ON approvals FOR EACH ROW EXECUTE FUNCTION no_change();
CREATE TRIGGER t BEFORE UPDATE OR DELETE ON action_attempts FOR EACH ROW EXECUTE FUNCTION no_change();

CREATE FUNCTION check_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE verified boolean; BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM caseward.status_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN RAISE EXCEPTION 'transition % -> % not allowed', OLD.status, NEW.status; END IF;
  verified := EXISTS (SELECT 1 FROM caseward.actions WHERE complaint_id = NEW.id AND round = NEW.round AND status = 'SETTLED' AND kind IN ('refund','replacement'))
           OR EXISTS (SELECT 1 FROM caseward.commitments WHERE complaint_id = NEW.id AND round = NEW.round AND status = 'KEPT');
  IF NEW.status IN ('AWAITING_CUSTOMER','RESOLVED','UNCONFIRMED') AND NOT verified THEN RAISE EXCEPTION '% needs a verified outcome', NEW.status; END IF;
  IF NEW.status = 'RESOLVED' AND NOT EXISTS (SELECT 1 FROM caseward.confirmations WHERE complaint_id = NEW.id AND round = NEW.round AND answer = 'fixed') THEN RAISE EXCEPTION 'RESOLVED needs customer confirmation'; END IF;
  IF NEW.status = 'DECLINED' AND NOT EXISTS (SELECT 1 FROM caseward.approvals WHERE complaint_id = NEW.id AND decision = 'declined') THEN RAISE EXCEPTION 'DECLINED needs a recorded human decision'; END IF;
  IF NEW.status = 'REOPENED' THEN NEW.round := OLD.round + 1; END IF;
  INSERT INTO caseward.complaint_events(complaint_id, actor, what, detail, at_demo) VALUES (NEW.id, current_user, 'status', jsonb_build_object('from', OLD.status, 'to', NEW.status), caseward.demo_now());
  RETURN NEW; END $$;
CREATE TRIGGER t BEFORE UPDATE ON complaints FOR EACH ROW EXECUTE FUNCTION check_status();

CREATE FUNCTION check_human() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE who text := CASE TG_TABLE_NAME WHEN 'approvals' THEN to_jsonb(NEW)->>'decided_by' ELSE to_jsonb(NEW)->>'user_id' END; BEGIN
  IF NOT EXISTS (SELECT 1 FROM caseward.users u JOIN caseward.complaints c ON c.business_id = u.business_id WHERE u.id = who AND u.role = 'business' AND c.id = NEW.complaint_id) THEN RAISE EXCEPTION '% must come from a user of that business', TG_TABLE_NAME; END IF; RETURN NEW; END $$;
CREATE TRIGGER h BEFORE INSERT ON approvals FOR EACH ROW EXECUTE FUNCTION check_human();
CREATE TRIGGER h BEFORE INSERT ON acknowledgements FOR EACH ROW EXECUTE FUNCTION check_human();

CREATE FUNCTION check_owner() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF TG_TABLE_NAME = 'complaints' THEN IF NOT EXISTS (SELECT 1 FROM caseward.orders WHERE id = NEW.order_id AND customer_id = NEW.customer_id AND business_id = NEW.business_id) THEN RAISE EXCEPTION 'order does not belong to this customer'; END IF;
    IF NEW.status <> 'OPEN' THEN RAISE EXCEPTION 'complaints start OPEN'; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM caseward.complaints WHERE id = NEW.complaint_id AND customer_id = NEW.customer_id AND round = NEW.round) THEN RAISE EXCEPTION 'confirmation must come from the customer, for the current round'; END IF; RETURN NEW; END $$;
CREATE TRIGGER o BEFORE INSERT ON complaints FOR EACH ROW EXECUTE FUNCTION check_owner();
CREATE TRIGGER o BEFORE INSERT ON confirmations FOR EACH ROW EXECUTE FUNCTION check_owner();

CREATE FUNCTION check_action() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c caseward.complaints; auto jsonb; a caseward.approvals; BEGIN
  SELECT * INTO c FROM caseward.complaints WHERE id = NEW.complaint_id FOR SHARE;
  IF NEW.owner_epoch <> c.owner_epoch THEN RAISE EXCEPTION 'stale worker: epoch % but current is %', NEW.owner_epoch, c.owner_epoch; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.order_id <> c.order_id OR NEW.policy_id <> c.policy_id OR NEW.round <> c.round THEN RAISE EXCEPTION 'action does not match its complaint'; END IF;
    IF NEW.authority = 'policy' THEN SELECT rules->'auto'->NEW.kind INTO auto FROM caseward.policies WHERE id = NEW.policy_id;
      IF auto IS NULL OR (NEW.amount IS NOT NULL AND (auto->>'max_amount' IS NULL OR NEW.amount > (auto->>'max_amount')::numeric)) THEN RAISE EXCEPTION 'policy does not permit % without approval', NEW.kind; END IF;
    ELSE SELECT * INTO a FROM caseward.approvals WHERE id = NEW.approval_id;
      IF a.complaint_id <> NEW.complaint_id OR a.action_kind <> NEW.kind OR a.amount IS DISTINCT FROM NEW.amount OR a.decision <> 'approved' THEN RAISE EXCEPTION 'approval does not cover this action'; END IF; END IF;
  ELSE
    IF (NEW.action_key, NEW.complaint_id, NEW.order_id, NEW.kind, NEW.amount, NEW.approval_id) IS DISTINCT FROM (OLD.action_key, OLD.complaint_id, OLD.order_id, OLD.kind, OLD.amount, OLD.approval_id) THEN RAISE EXCEPTION 'an action cannot be rewritten'; END IF;
    IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (('INTENDED','SENDING'),('SENDING','CONFIRMED'),('SENDING','UNKNOWN'),('SENDING','FAILED'),('UNKNOWN','CONFIRMED'),('UNKNOWN','FAILED'),('CONFIRMED','SETTLED'),('CONFIRMED','FAILED')) THEN RAISE EXCEPTION 'action % -> % not allowed', OLD.status, NEW.status; END IF;
  END IF; RETURN NEW; END $$;
CREATE TRIGGER t BEFORE INSERT OR UPDATE ON actions FOR EACH ROW EXECUTE FUNCTION check_action();

CREATE FUNCTION check_finding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.kind = 'established' AND NOT EXISTS (SELECT 1 FROM caseward.finding_evidence fe JOIN caseward.evidence e ON e.id = fe.evidence_id WHERE fe.finding_id = NEW.id AND e.complaint_id = NEW.complaint_id) THEN RAISE EXCEPTION 'established finding needs evidence from the same complaint'; END IF; RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER t AFTER INSERT ON findings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_finding();
CREATE FUNCTION check_claim() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE cid text; BEGIN
  SELECT complaint_id INTO cid FROM caseward.messages WHERE id = NEW.message_id;
  IF NEW.evidence_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM caseward.evidence WHERE id = NEW.evidence_id AND complaint_id = cid) THEN RAISE EXCEPTION 'claim cites evidence from another complaint'; END IF;
  IF NEW.stage = 'approved' AND NOT EXISTS (SELECT 1 FROM caseward.approvals WHERE id = NEW.approval_id AND complaint_id = cid AND decision = 'approved') THEN RAISE EXCEPTION 'claim says approved, but no approval'; END IF;
  IF NEW.stage = 'executed' AND NOT EXISTS (SELECT 1 FROM caseward.actions WHERE action_key = NEW.action_key AND complaint_id = cid AND status IN ('CONFIRMED','SETTLED')) THEN RAISE EXCEPTION 'claim says done, but the action is not confirmed'; END IF;
  IF NEW.stage = 'verified' AND NOT EXISTS (SELECT 1 FROM caseward.actions WHERE action_key = NEW.action_key AND complaint_id = cid AND status = 'SETTLED') THEN RAISE EXCEPTION 'claim says verified, but the action is not settled'; END IF; RETURN NEW; END $$;
CREATE TRIGGER t BEFORE INSERT ON message_claims FOR EACH ROW EXECUTE FUNCTION check_claim();

-- Who may do what ------------------------------------------------------------------------------------------
DO $$ BEGIN CREATE ROLE caseward_web NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE caseward_worker NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT USAGE ON SCHEMA caseward TO caseward_web, caseward_worker; GRANT ALL ON SCHEMA omega TO caseward_worker;
GRANT SELECT ON ALL TABLES IN SCHEMA caseward TO caseward_web, caseward_worker; GRANT USAGE ON ALL SEQUENCES IN SCHEMA caseward TO caseward_web, caseward_worker;
GRANT INSERT ON complaints, approvals, acknowledgements, confirmations, inbox_events, messages, evidence, policies, complaint_events TO caseward_web; GRANT UPDATE ON demo_clock TO caseward_web;
GRANT INSERT ON evidence, findings, finding_evidence, actions, action_attempts, commitments, messages, message_claims, complaint_events, lessons, eval_runs, eval_results, inbox_events TO caseward_worker;
GRANT UPDATE (status, round, owner_epoch) ON complaints TO caseward_worker; GRANT UPDATE ON actions, commitments, inbox_events TO caseward_worker;
-- Second lock on privacy: rows are filtered by the signed-in user even if a page forgets to check
CREATE FUNCTION may_see(cust text, biz text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM caseward.users u WHERE u.id = current_setting('caseward.user_id', true) AND (u.id = cust OR u.business_id = biz OR u.role = 'judge')) $$;
CREATE FUNCTION is_customer() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM caseward.users u WHERE u.id = current_setting('caseward.user_id', true) AND u.role = 'customer') $$;
ALTER TABLE complaints ENABLE ROW LEVEL SECURITY; ALTER TABLE evidence ENABLE ROW LEVEL SECURITY; ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY worker ON complaints TO caseward_worker USING (true) WITH CHECK (true); CREATE POLICY worker ON evidence TO caseward_worker USING (true) WITH CHECK (true); CREATE POLICY worker ON messages TO caseward_worker USING (true) WITH CHECK (true);
CREATE POLICY web ON complaints TO caseward_web USING (may_see(customer_id, business_id)) WITH CHECK (customer_id = current_setting('caseward.user_id', true));
CREATE POLICY web ON evidence TO caseward_web USING (EXISTS (SELECT 1 FROM complaints c WHERE c.id = complaint_id) AND (visibility = 'shared' OR NOT is_customer())) WITH CHECK (source_kind = CASE WHEN is_customer() THEN 'customer' ELSE 'business' END AND EXISTS (SELECT 1 FROM complaints c WHERE c.id = complaint_id));
CREATE POLICY web ON messages TO caseward_web USING (EXISTS (SELECT 1 FROM complaints c WHERE c.id = complaint_id) AND (audience = 'shared' OR NOT is_customer())) WITH CHECK (author = CASE WHEN is_customer() THEN 'customer' ELSE 'business' END AND EXISTS (SELECT 1 FROM complaints c WHERE c.id = complaint_id));
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY; CREATE POLICY worker ON approvals FOR SELECT TO caseward_worker USING (true);
CREATE POLICY web_read ON approvals FOR SELECT TO caseward_web USING (EXISTS (SELECT 1 FROM complaints c WHERE c.id = complaint_id));
CREATE POLICY web_write ON approvals FOR INSERT TO caseward_web WITH CHECK (decided_by = current_setting('caseward.user_id', true));
