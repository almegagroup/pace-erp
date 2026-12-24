-- One External SO Number (customer_po_number) = one non-cancelled SO per company
-- (business owner, 2026-12-23). Duplicates made Bulk SO Map pick the wrong SO.
-- A trigger, not a unique index: duplicates already on file stay editable; only a
-- new SO, a changed number/company, or a re-opened cancelled SO is checked.
-- Leading zeros and letter case do not make a number different.

create index if not exists sales_order_external_number_key_idx
  on erp_procurement.sales_order (company_id, (ltrim(upper(btrim(customer_po_number)), '0')))
  where status <> 'CANCELLED';

create or replace function erp_procurement.find_duplicate_external_so(
  p_company_id uuid,
  p_external_number text,
  p_exclude_so_id uuid default null
) returns text
language sql
stable
set search_path = ''
as $$
  select so.so_number
  from erp_procurement.sales_order so
  where so.company_id = p_company_id
    and so.status <> 'CANCELLED'
    and ltrim(upper(btrim(so.customer_po_number)), '0') = ltrim(upper(btrim(p_external_number)), '0')
    and ltrim(upper(btrim(p_external_number)), '0') <> ''
    and so.id is distinct from p_exclude_so_id
  order by so.so_number
  limit 1
$$;

create or replace function erp_procurement.block_duplicate_external_so()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_key text := ltrim(upper(btrim(coalesce(new.customer_po_number, ''))), '0');
  v_other text;
begin
  if v_key = '' or new.status = 'CANCELLED' then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and old.status <> 'CANCELLED'
     and new.company_id = old.company_id
     and ltrim(upper(btrim(coalesce(old.customer_po_number, ''))), '0') = v_key then
    return new;
  end if;

  -- Two saves of the same number at the same moment wait for each other.
  perform pg_advisory_xact_lock(hashtextextended(new.company_id::text || ':' || v_key, 0));

  v_other := erp_procurement.find_duplicate_external_so(new.company_id, new.customer_po_number, new.id);
  if v_other is not null then
    raise exception 'SO_EXTERNAL_NUMBER_DUPLICATE:%', v_other using errcode = 'unique_violation';
  end if;
  return new;
end
$$;

revoke all on function erp_procurement.find_duplicate_external_so(uuid, text, uuid) from public, anon, authenticated;
grant execute on function erp_procurement.find_duplicate_external_so(uuid, text, uuid) to service_role;

drop trigger if exists trg_block_duplicate_external_so on erp_procurement.sales_order;
create trigger trg_block_duplicate_external_so
  before insert or update of customer_po_number, company_id, status
  on erp_procurement.sales_order
  for each row execute function erp_procurement.block_duplicate_external_so();
