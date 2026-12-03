-- 0023: photo of a marketplace card. Idempotent.
--
-- The worker writes the URL the marketplace returns with the card (WB wb.cards "photos",
-- Ozon /v3/product/info/list "primary_image" / "images"); the image itself stays on the
-- marketplace CDN. Only an https URL is stored. Rights on core.product are unchanged: the
-- grants of 0007 are per table and cover the new column.
set local role mpdash_owner;

alter table core.product add column if not exists image_url text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'product_image_url_https') then
    alter table core.product add constraint product_image_url_https
      check (image_url is null or (image_url like 'https://%' and length(image_url) <= 2000));
  end if;
end
$$;

-- wb.cards reads only cards changed after its cursor: without a reset the cards loaded before
-- this migration would never get a photo. The next run reads all cards once. Only the first
-- application: a reapply (MPDASH_MIGRATE_REAPPLY=1) keeps the cursor written since.
delete from ops.sync_cursor
where job = 'wb.cards'
  and not exists (select 1 from ops.schema_migration m where m.version = '0023_product_image.sql');
