-- CANDIDATE SELECTED 2026-11-27: dedicated global reader, review only.
-- Selective managed grants proved insufficient; reuse native staging format.
-- REVIEW ONLY. No usable login/password is created here. Run only after the
-- production PUBLIC capability review, release approval and vault preparation.
-- Names are proposals, not issuer IDs of existing credentials.
begin;
-- Candidate acceptance is NOT installation/issuance/release authorization.
do $$begin raise exception 'production_backup_installation_not_authorized'; end$$;
create role xfinder_backup_dump_20261127 nologin nosuperuser nocreatedb
  nocreaterole noreplication inherit bypassrls connection limit 2;
grant pg_read_all_data to xfinder_backup_dump_20261127;
alter role xfinder_backup_dump_20261127 set default_transaction_read_only = on;
alter role xfinder_backup_dump_20261127 set statement_timeout = '10min';
alter role xfinder_backup_dump_20261127 set idle_in_transaction_session_timeout = '15min';

create role xfinder_backup_export_20261127 nologin nosuperuser nocreatedb
  nocreaterole noreplication inherit bypassrls connection limit 2;
grant usage on schema storage, private to xfinder_backup_export_20261127;
grant select on storage.buckets, storage.objects, private.xfinder_environment
  to xfinder_backup_export_20261127;
alter role xfinder_backup_export_20261127 set default_transaction_read_only = on;
alter role xfinder_backup_export_20261127 set statement_timeout = '15s';
-- Passwords, expiry, LOGIN and installation are a separate protected operation
-- after independent encrypted escrow and recovery verification. No secret here.
rollback;
