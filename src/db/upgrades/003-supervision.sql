-- Automatic supervision. One parent program leads; it starts one worker at a time; a worker owns a case for a limited time.
-- Every time here comes from the database's own clock. An expired time never means the old process has stopped: ownership numbers keep it out.
-- New error code: CW005 this program is made for another version of the database.

CREATE TABLE runtime_leader (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  epoch bigint NOT NULL DEFAULT 0,                 -- goes up each time a parent takes the lead
  holder text,
  until_real timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO runtime_leader DEFAULT VALUES;

CREATE TABLE worker_runs (
  id bigserial PRIMARY KEY,
  leader_epoch bigint NOT NULL,
  host text NOT NULL,
  token text NOT NULL UNIQUE,                      -- on the worker's command line, so a later parent on the same machine can find that exact process
  state text NOT NULL DEFAULT 'STARTING' CHECK (state IN ('STARTING', 'ACTIVE', 'STALLED', 'UNRESPONSIVE', 'ENDED')),
  stage text,
  started_real timestamptz NOT NULL DEFAULT now(),
  first_heartbeat_real timestamptz,
  heartbeat_real timestamptz,                      -- the process is responsive. Says nothing about progress
  progress_real timestamptz,                       -- the last lasting step on a case
  ended_real timestamptz,
  ended_why text
);

ALTER TABLE complaints
  ADD COLUMN owner_until timestamptz,              -- the owner must renew before this. Empty: nobody owns the case
  ADD COLUMN owner_locked boolean NOT NULL DEFAULT false, -- the owner also holds a lock that frees itself if its connection dies
  ADD COLUMN owner_run bigint REFERENCES worker_runs;

CREATE FUNCTION require_program(program int) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE needed int; BEGIN
  SELECT max(version) INTO needed FROM schema_version;
  IF program IS DISTINCT FROM needed THEN RAISE EXCEPTION 'this program is made for database version %, but the database is at %', program, needed USING ERRCODE = 'CW005'; END IF;
END $$;

-- The fence now also refuses an owner whose time has run out, or who has handed the case back.
CREATE OR REPLACE FUNCTION require_fence(cid text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE fence text := coalesce(current_setting('caseward.fence', true), ''); held text := substr(fence, strpos(fence, ':') + 1); now_at bigint; until_at timestamptz; BEGIN
  IF session_user <> 'caseward_worker' THEN RETURN; END IF;
  IF fence = '' OR (cid IS NOT NULL AND cid <> held) THEN RAISE EXCEPTION 'this worker does not hold that case' USING ERRCODE = 'CW003'; END IF;
  SELECT owner_epoch, owner_until INTO now_at, until_at FROM complaints WHERE id = held FOR NO KEY UPDATE;
  IF now_at IS DISTINCT FROM split_part(fence, ':', 1)::bigint THEN RAISE EXCEPTION 'outdated worker: it holds epoch %, the case is at %', split_part(fence, ':', 1), now_at USING ERRCODE = 'CW003'; END IF;
  IF until_at IS NULL OR until_at <= clock_timestamp() THEN RAISE EXCEPTION 'outdated worker: its time as owner has ended (%)', coalesce(until_at::text, 'handed back') USING ERRCODE = 'CW003'; END IF;
END $$;

-- The only way to become a case's owner. Possible when nobody owns it, when the owner's time ran out, or when the owner's connection died.
-- Finding a case that its last owner never handed back counts as a failure, so a case that keeps breaking workers reaches a person.
DROP FUNCTION take_case(text);
CREATE FUNCTION take_case(cid text, program int, run bigint, lease_ms int) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE c complaints; lead runtime_leader; locked boolean; e bigint; BEGIN
  PERFORM require_program(program);
  SELECT * INTO lead FROM runtime_leader;
  IF run IS NOT NULL THEN
    PERFORM 1 FROM worker_runs WHERE id = run AND ended_real IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'this worker has been replaced' USING ERRCODE = 'CW003'; END IF;
  ELSIF lead.until_real > clock_timestamp() THEN RAISE EXCEPTION 'a supervisor is running: only its own worker may take cases' USING ERRCODE = 'CW003'; END IF;
  locked := pg_try_advisory_lock(hashtextextended('caseward:' || cid, 0));
  SELECT * INTO c FROM complaints WHERE id = cid FOR NO KEY UPDATE;
  IF c.id IS NULL OR NOT (c.owner_until IS NULL OR c.owner_until <= clock_timestamp() OR (locked AND c.owner_locked)) THEN
    IF locked THEN PERFORM pg_advisory_unlock(hashtextextended('caseward:' || cid, 0)); END IF; RETURN NULL; END IF;
  e := c.owner_epoch + 1;
  UPDATE complaints SET owner_epoch = e, owner_until = clock_timestamp() + make_interval(secs => lease_ms / 1000.0), owner_locked = locked, owner_run = run,
    failures = failures + CASE WHEN c.owner_until IS NULL THEN 0 ELSE 1 END WHERE id = cid;
  IF c.owner_until IS NOT NULL THEN
    PERFORM set_config('caseward.fence', e || ':' || cid, true);
    INSERT INTO complaint_events (complaint_id, actor, what, detail, at_demo) VALUES (cid, 'worker', 'worker_lost', jsonb_build_object('status', c.status, 'failures', c.failures + 1, 'epoch', c.owner_epoch), demo_now()); END IF;
  RETURN e;
END $$;

-- False means ownership is lost: stop at once. A lapsed owner can't renew, even if nobody else has taken the case yet.
CREATE FUNCTION renew_case(cid text, lease_ms int) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE mine text := split_part(coalesce(current_setting('caseward.fence', true), ''), ':', 1); BEGIN
  IF mine = '' THEN RETURN false; END IF;
  UPDATE complaints SET owner_until = clock_timestamp() + make_interval(secs => lease_ms / 1000.0) WHERE id = cid AND owner_epoch = mine::bigint AND owner_until > clock_timestamp(); RETURN FOUND;
END $$;

DROP FUNCTION leave_case(text);
CREATE FUNCTION leave_case(cid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE mine text := split_part(coalesce(current_setting('caseward.fence', true), ''), ':', 1); BEGIN
  IF mine = '' THEN RETURN false; END IF;
  UPDATE complaints SET owner_until = NULL, owner_locked = false, owner_run = NULL WHERE id = cid AND owner_epoch = mine::bigint AND owner_until > clock_timestamp(); RETURN FOUND;
END $$;

-- For the worker: "I'm responsive". The age of its last progress travels with it, so a heartbeat never counts as progress.
CREATE FUNCTION heartbeat(run bigint, at_stage text, progress_age_ms bigint) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  UPDATE worker_runs SET heartbeat_real = clock_timestamp(), first_heartbeat_real = coalesce(first_heartbeat_real, clock_timestamp()), stage = at_stage,
    state = CASE state WHEN 'STARTING' THEN 'ACTIVE' ELSE state END,
    progress_real = CASE WHEN progress_age_ms IS NULL THEN progress_real ELSE clock_timestamp() - make_interval(secs => progress_age_ms / 1000.0) END WHERE id = run AND ended_real IS NULL; RETURN FOUND;
END $$;

-- For the parent ---------------------------------------------------------------------------

-- Empty when another parent still leads.
CREATE FUNCTION lead(who text, program int, lease_ms int) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE e bigint; BEGIN
  PERFORM require_program(program);
  UPDATE runtime_leader SET epoch = epoch + 1, holder = who, until_real = clock_timestamp() + make_interval(secs => lease_ms / 1000.0) WHERE until_real <= clock_timestamp() RETURNING epoch INTO e; RETURN e;
END $$;
CREATE FUNCTION keep_lead(mine bigint, program int, lease_ms int) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_program(program);
  UPDATE runtime_leader SET until_real = clock_timestamp() + make_interval(secs => lease_ms / 1000.0) WHERE epoch = mine AND until_real > clock_timestamp(); RETURN FOUND;
END $$;
CREATE FUNCTION leave_lead(mine bigint) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ UPDATE runtime_leader SET until_real = '-infinity' WHERE epoch = mine $$;

-- Holds the leader's row until the change is saved, so leadership can't move in the middle of it.
CREATE FUNCTION require_lead(mine bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM 1 FROM runtime_leader WHERE epoch = mine AND until_real > clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'this parent no longer leads' USING ERRCODE = 'CW003'; END IF;
END $$;

-- Shuts workers out: they can't write, renew or take a case again. Their cases wait for the given number of milliseconds, then anyone may take them.
CREATE FUNCTION shut_out(runs bigint[], why text, delays_ms int[]) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE n int; BEGIN
  UPDATE worker_runs SET ended_real = clock_timestamp(), state = 'ENDED', ended_why = why WHERE id = ANY (runs) AND ended_real IS NULL;
  UPDATE complaints SET owner_epoch = owner_epoch + 1, owner_until = '-infinity', owner_locked = false,
    next_try_real = CASE WHEN delays_ms IS NULL THEN next_try_real ELSE clock_timestamp() + make_interval(secs => delays_ms[least(failures + 1, cardinality(delays_ms))] / 1000.0) END WHERE owner_run = ANY (runs) AND owner_until IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; UPDATE complaints SET owner_run = NULL WHERE owner_run = ANY (runs); RETURN n;
END $$;

CREATE FUNCTION begin_run(mine bigint, at_host text, with_token text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE r bigint; BEGIN
  PERFORM require_lead(mine);
  IF EXISTS (SELECT 1 FROM worker_runs WHERE ended_real IS NULL) THEN RAISE EXCEPTION 'the last worker has not been confirmed as ended' USING ERRCODE = 'CW004'; END IF;
  INSERT INTO worker_runs (leader_epoch, host, token) VALUES (mine, at_host, with_token) RETURNING id INTO r; RETURN r;
END $$;
CREATE FUNCTION mark_run(mine bigint, run bigint, now_state text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_lead(mine); UPDATE worker_runs SET state = now_state WHERE id = run AND ended_real IS NULL; END $$;
CREATE FUNCTION end_run(mine bigint, run bigint, why text, delays_ms int[]) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$ BEGIN
  PERFORM require_lead(mine); RETURN shut_out(ARRAY[run], why, delays_ms); END $$;

-- What a new leader does before any work starts: shuts out every earlier worker, then reports what it inherited.
CREATE FUNCTION recover(mine bigint) RETURNS TABLE (workers_shut_out int, cases_freed int, cases_unfinished int, actions_unsettled int) LANGUAGE plpgsql SECURITY DEFINER SET search_path = caseward, pg_temp AS $$
DECLARE old bigint[]; stray int; BEGIN
  PERFORM require_lead(mine);
  SELECT coalesce(array_agg(id), '{}') INTO old FROM worker_runs WHERE ended_real IS NULL;
  workers_shut_out := cardinality(old); cases_freed := shut_out(old, 'a new parent took the lead', NULL);
  UPDATE complaints SET owner_epoch = owner_epoch + 1, owner_until = '-infinity', owner_locked = false, owner_run = NULL WHERE owner_until > '-infinity'; GET DIAGNOSTICS stray = ROW_COUNT;
  cases_freed := cases_freed + stray;
  SELECT count(*) INTO cases_unfinished FROM complaints c JOIN statuses s ON s.status = c.status WHERE NOT s.closed;
  SELECT count(*) INTO actions_unsettled FROM actions WHERE status IN ('INTENDED', 'SENDING', 'UNKNOWN', 'CONFIRMED');
  RETURN NEXT;
END $$;

REVOKE EXECUTE ON FUNCTION require_program(int), take_case(text, int, bigint, int), renew_case(text, int), leave_case(text), heartbeat(bigint, text, bigint), lead(text, int, int), keep_lead(bigint, int, int),
  leave_lead(bigint), require_lead(bigint), shut_out(bigint[], text, int[]), begin_run(bigint, text, text), mark_run(bigint, bigint, text), end_run(bigint, bigint, text, int[]), recover(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION require_program(int), take_case(text, int, bigint, int), renew_case(text, int), leave_case(text), heartbeat(bigint, text, bigint) TO caseward_worker;
-- The supervisor's login can run the functions below and read who is running. It can't read or change any complaint.
GRANT USAGE ON SCHEMA caseward TO caseward_supervisor;
GRANT SELECT ON runtime_leader, worker_runs TO caseward_supervisor;
GRANT EXECUTE ON FUNCTION require_program(int), lead(text, int, int), keep_lead(bigint, int, int), leave_lead(bigint), begin_run(bigint, text, text), mark_run(bigint, bigint, text), end_run(bigint, bigint, text, int[]), recover(bigint) TO caseward_supervisor;
