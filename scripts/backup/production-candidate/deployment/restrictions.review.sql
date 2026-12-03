-- REVIEW/REHEARSAL ONLY. Ends in ROLLBACK. Not a migration or production deploy.
-- Apply the committed variant only after compatibility tests and release approval.
begin;
do $restriction$
declare item record; consumer record; target regprocedure;
begin
  -- Create the new reader AFTER tightening PUBLIC. Never inherit a legacy role
  -- or pg_read_all_data: both would defeat the intended restricted boundary.
  if exists(select 1 from pg_roles where rolname in
    ('xfinder_backup_dump_20261127','xfinder_backup_export_20261127',
     'xfinder_backup_dump_restricted')) then
    raise exception 'new_backup_roles_must_not_exist_before_acl_restriction';
  end if;
  for item in select unnest(array[
    'private.community_credibility_record(uuid,text,uuid,smallint)',
    'private.community_credibility_remove(text,uuid)',
    'private.community_credibility_remove_td_on_delete()',
    'private.community_credibility_sync_problem_report()',
    'private.community_credibility_sync_review()',
    'private.community_credibility_sync_suggestion()',
    'private.community_credibility_sync_td()',
    'private.td_finalize_awaiting_establishment_reports(uuid)',
    'public.collect_rum(jsonb)',
    'public.get_rum_dashboard_stats()',
    'public.td_sync_reports_after_establishment_moderation()'
  ]) as identity loop
    target := to_regprocedure(item.identity);
    if target is null then raise exception 'expected_application_routine_missing'; end if;
    -- Preserve effective EXECUTE for existing named consumers, including normal
    -- API roles and function owners. No grants to PUBLIC or predefined pg_* groups.
    for consumer in select rolname from pg_roles
      where rolname !~ '^pg_' and has_function_privilege(oid,target,'EXECUTE') loop
      execute format('grant execute on function %s to %I',target,consumer.rolname);
    end loop;
    execute format('revoke execute on function %s from public',target);
    if exists(select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid=target and a.grantee=0 and a.privilege_type='EXECUTE') then
      raise exception 'public_execute_restriction_not_effective';
    end if;
  end loop;
  for item in select oid,nspname from pg_namespace where nspname in ('net','topology') loop
    for consumer in select rolname from pg_roles
      where rolname !~ '^pg_' and has_schema_privilege(oid,item.oid,'USAGE') loop
      execute format('grant usage on schema %I to %I',item.nspname,consumer.rolname);
    end loop;
    execute format('revoke usage on schema %I from public',item.nspname);
    if exists(select 1 from pg_namespace n, lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
      where n.oid=item.oid and a.grantee=0 and a.privilege_type='USAGE') then
      raise exception 'public_schema_restriction_not_effective';
    end if;
  end loop;
end
$restriction$;
-- Capture original ACLs and test the existing role/function/schema matrix in the
-- rehearsal before issuing a migration. Do not replace this with COMMIT in prod.
rollback;
