-- REVIEW ONLY. Run after the restricted NOLOGIN role, never on its own in prod.
-- Owner views expose four non-secret configuration relations without granting
-- schema USAGE, function EXECUTE or direct SELECT in technical schemas.
begin;
create view private.xfinder_backup_spatial_ref_sys with (security_barrier=true) as
  select srid,auth_name,auth_srid,srtext,proj4text from extensions.spatial_ref_sys;
create view private.xfinder_backup_topology with (security_barrier=true) as
  select * from topology.topology;
create view private.xfinder_backup_topology_layer with (security_barrier=true) as
  select * from topology.layer;
create view private.xfinder_backup_topology_sequence with (security_barrier=true) as
  select last_value::text as last_value,is_called from topology.topology_id_seq;
alter view private.xfinder_backup_spatial_ref_sys owner to postgres;
alter view private.xfinder_backup_topology owner to postgres;
alter view private.xfinder_backup_topology_layer owner to postgres;
alter view private.xfinder_backup_topology_sequence owner to postgres;
revoke all on private.xfinder_backup_spatial_ref_sys,private.xfinder_backup_topology,
  private.xfinder_backup_topology_layer,private.xfinder_backup_topology_sequence
  from public,anon,authenticated,service_role;
grant select on private.xfinder_backup_spatial_ref_sys,private.xfinder_backup_topology,
  private.xfinder_backup_topology_layer,private.xfinder_backup_topology_sequence
  to xfinder_backup_dump_restricted;
rollback;
