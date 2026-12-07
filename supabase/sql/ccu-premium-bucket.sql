-- Private storage for premium files. Run once in the Supabase SQL editor (safe to run twice).
-- The bucket is NOT public and no policy is created for anon or authenticated users, so a browser cannot list or read it.
-- Only the get-asset-url Edge Function (service role) can sign links, and only after it has checked entitlement.
insert into storage.buckets (id, name, public, file_size_limit)
values ('ccu-premium', 'ccu-premium', false, 262144000)
on conflict (id) do update set public = false;

-- Defence in depth: remove any policy that might have been added by hand for this bucket.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' and (qual ilike '%ccu-premium%' or with_check ilike '%ccu-premium%') loop
    execute format('drop policy %I on storage.objects', p.policyname);
  end loop;
end $$;
