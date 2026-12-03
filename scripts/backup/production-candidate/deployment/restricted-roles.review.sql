-- PROPOSAL ONLY. This is not compatible with the old full-database dump.
-- Managed-schema bootstrap/dependencies/ACLs must pass recovery before issuance.
-- Run PUBLIC restrictions first. No password or usable LOGIN is created here.
begin;
create role xfinder_backup_dump_restricted nologin nosuperuser nocreatedb
  nocreaterole noreplication inherit bypassrls connection limit 2;
do $scope$
declare item record;
begin
  for item in select nspname from pg_namespace
    where nspname !~ '^pg_' and nspname<>'information_schema'
      and nspname not in ('vault','pgsodium','net','cron','extensions','topology') loop
    execute format('grant usage on schema %I to xfinder_backup_dump_restricted',item.nspname);
    execute format('grant select on all tables in schema %I to xfinder_backup_dump_restricted',item.nspname);
    execute format('grant select on all sequences in schema %I to xfinder_backup_dump_restricted',item.nspname);
  end loop;
end
$scope$;
alter role xfinder_backup_dump_restricted set default_transaction_read_only=on;
alter role xfinder_backup_dump_restricted set statement_timeout='10min';
alter role xfinder_backup_dump_restricted set idle_in_transaction_session_timeout='15min';
-- No pg_read_all_data, managed-schema USAGE, function EXECUTE or write grants.
-- No default-privilege modification: new uncovered tables must fail the audit,
-- not be silently omitted. Retention and cofre material remain separate.
rollback;
