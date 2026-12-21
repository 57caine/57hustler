-- PREPRODUCTION ONLY. Review before applying. NOT applied to any hosted/production database by this PR.
-- Additive hardening requested in Issue #252 (static review of PR #251 head 34847473). Every statement is
-- idempotent: re-running it changes nothing. It creates no new table and removes no data.
--
-- 1) Authorization-code replay that arrives BEFORE the grant exists can no longer leave a live grant.
-- 2) Contributions are written/read by owner-scoped, atomic SQL functions (parent owner check and insert
--    happen in one statement under a row lock) and are de-duplicated, so submit_review is retry-safe.
-- 3) service_role loses every direct table privilege the application does not need. A hosted Supabase
--    project grants service_role ALL (incl. TRUNCATE) on public tables by default, and the earlier migrations
--    only GRANTed (they never REVOKEd), so those defaults were still in force.

-- ---------------------------------------------------------------------------------------------------------
-- 1) Replay marker on the authorization code
-- ---------------------------------------------------------------------------------------------------------
alter table public.ai_consensus_oauth_codes
  add column if not exists replay_detected_at timestamptz;

-- A grant may only be created from a code that has NOT been seen replayed. The code row is locked first, so a
-- concurrent replay either runs before (and this call returns false) or after (and revokes the new grant).
-- Returns false (no side effects) when the code was replayed; raises on any other problem (caller => 503).
create or replace function public.create_ai_consensus_oauth_grant(
  p_grant_id uuid, p_token_digest text, p_subject uuid, p_client_id text, p_scopes text[],
  p_origin_code_digest text, p_token_expires_at timestamptz, p_grant_expires_at timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_replayed timestamptz;
begin
  if p_token_expires_at > p_grant_expires_at then
    raise exception 'refresh token cannot outlive its grant';
  end if;
  select c.replay_detected_at into v_replayed
    from public.ai_consensus_oauth_codes c
   where c.code_digest = p_origin_code_digest
   for update;
  if v_replayed is not null then
    return false;
  end if;
  insert into public.ai_consensus_oauth_grants
    (grant_id, subject, client_id, scopes, origin_code_digest, expires_at)
  values
    (p_grant_id, p_subject, p_client_id, p_scopes, p_origin_code_digest, p_grant_expires_at);
  insert into public.ai_consensus_oauth_refresh_tokens (token_digest, grant_id, expires_at)
  values (p_token_digest, p_grant_id, p_token_expires_at);
  return true;
end;
$$;

-- A replayed code means the code leaked: mark the code (so a grant that is still being created is refused) and
-- revoke any grant it already produced. Returns true when it changed anything.
create or replace function public.revoke_ai_consensus_grant_by_code(p_code_digest text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare n_code integer; n_grant integer;
begin
  update public.ai_consensus_oauth_codes
     set replay_detected_at = now()
   where code_digest = p_code_digest and replay_detected_at is null;
  get diagnostics n_code = row_count;
  update public.ai_consensus_oauth_grants
     set revoked_at = now(), revoke_reason = 'code_reuse'
   where origin_code_digest = p_code_digest and revoked_at is null;
  get diagnostics n_grant = row_count;
  return n_code + n_grant > 0;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------
-- 2) Owner-scoped, atomic, de-duplicated contributions
--    (the two tables are created outside this repository; only additive, guarded changes are made here)
-- ---------------------------------------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.ai_consensus_contributions') is not null then
    alter table public.ai_consensus_contributions add column if not exists content_digest text;
    create unique index if not exists ai_consensus_contributions_dedupe_idx
      on public.ai_consensus_contributions (request_id, agent, content_digest)
      where content_digest is not null;
  end if;
end $$;

-- Stores one user-supplied answer for a request the OWNER owns. The parent row is locked FOR SHARE in the same
-- transaction as the insert, so ownership cannot change or the parent vanish between check and write.
-- An identical (request, agent, content) retry returns the original row with deduplicated = true.
-- Returns no row when the request does not exist or belongs to someone else.
create or replace function public.add_ai_consensus_contribution(
  p_owner uuid, p_request_id uuid, p_agent text, p_content text
) returns table (id uuid, agent text, provenance text, created_at timestamptz, deduplicated boolean)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_digest text := encode(sha256(convert_to(p_agent || E'\n' || p_content, 'UTF8')), 'hex');
  v_id uuid;
begin
  if p_owner is null or p_request_id is null then return; end if;
  perform 1 from public.ai_consensus_requests r
   where r.id = p_request_id and r.owner_id = p_owner
   for share;
  if not found then return; end if;
  insert into public.ai_consensus_contributions as c (request_id, agent, content, provenance, content_digest)
  values (p_request_id, p_agent, p_content, 'user_supplied', v_digest)
  on conflict (request_id, agent, content_digest) where content_digest is not null do nothing
  returning c.id into v_id;
  if v_id is not null then
    return query select c.id, c.agent, c.provenance, c.created_at, false
      from public.ai_consensus_contributions c where c.id = v_id;
  else
    return query select c.id, c.agent, c.provenance, c.created_at, true
      from public.ai_consensus_contributions c
     where c.request_id = p_request_id and c.agent = p_agent and c.content_digest = v_digest;
  end if;
end;
$$;

-- Reads the contributions of ONE owner's request in a single statement (ownership join, one snapshot).
create or replace function public.list_ai_consensus_contributions(p_owner uuid, p_request_id uuid)
returns table (id uuid, agent text, content text, provenance text, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.agent, c.content, c.provenance, c.created_at
    from public.ai_consensus_contributions c
    join public.ai_consensus_requests r on r.id = c.request_id
   where r.id = p_request_id and r.owner_id = p_owner
   order by c.created_at asc, c.id asc
   limit 200;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'create_ai_consensus_oauth_grant(uuid,text,uuid,text,text[],text,timestamptz,timestamptz)',
    'revoke_ai_consensus_grant_by_code(text)',
    'add_ai_consensus_contribution(uuid,uuid,text,text)',
    'list_ai_consensus_contributions(uuid,uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------
-- 3) Least-privilege table access for service_role
--    Intended (what the application really uses):
--      oauth_codes            select, insert, update, delete  (consume = UPDATE via an invoker function)
--      oauth_consents         select, insert                  (audit rows are never rewritten)
--      oauth_revocations      select, insert, delete
--      oauth_grants / refresh select only                      (all writes via SECURITY DEFINER functions)
--      rate_limits            none                             (only the SECURITY DEFINER limiter touches it)
--      consensus_requests     select, insert                   (upsert with DO NOTHING; never updated here)
--      consensus_contributions none                            (only the functions above)
--    TRUNCATE / REFERENCES / TRIGGER are never needed by any of them.
-- ---------------------------------------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'ai_consensus_oauth_codes','ai_consensus_oauth_consents','ai_consensus_oauth_revocations',
    'ai_consensus_oauth_grants','ai_consensus_oauth_refresh_tokens','ai_consensus_rate_limits',
    'ai_consensus_requests','ai_consensus_contributions'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('revoke all on public.%I from service_role', t);
    end if;
  end loop;
  if to_regclass('public.ai_consensus_oauth_codes') is not null then
    grant select, insert, update, delete on public.ai_consensus_oauth_codes to service_role;
  end if;
  if to_regclass('public.ai_consensus_oauth_consents') is not null then
    grant select, insert on public.ai_consensus_oauth_consents to service_role;
  end if;
  if to_regclass('public.ai_consensus_oauth_revocations') is not null then
    grant select, insert, delete on public.ai_consensus_oauth_revocations to service_role;
  end if;
  if to_regclass('public.ai_consensus_oauth_grants') is not null then
    grant select on public.ai_consensus_oauth_grants to service_role;
  end if;
  if to_regclass('public.ai_consensus_oauth_refresh_tokens') is not null then
    grant select on public.ai_consensus_oauth_refresh_tokens to service_role;
  end if;
  if to_regclass('public.ai_consensus_requests') is not null then
    grant select, insert on public.ai_consensus_requests to service_role;
  end if;
end $$;
