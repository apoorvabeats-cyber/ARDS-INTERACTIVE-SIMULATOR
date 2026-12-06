-- READ-ONLY checks for the private premium bucket. Run in the Supabase SQL editor of STAGING first (and later production, with the owner's approval). It changes nothing.
-- Every result must match the "expect" note. A different result is a finding: do not upload premium files until it is explained.

-- 1. The bucket exists and is private.            expect: one row, public = false
select id, public, file_size_limit from storage.buckets where id = 'ccu-premium';

-- 2. No bucket is public by accident.             expect: no premium bucket in this list
select id, public from storage.buckets where public is true;

-- 3. EVERY policy on storage.objects, whatever it mentions. The bucket's own SQL only drops policies that name 'ccu-premium'; a generic policy
--    (for example "using (true)" or one that covers all buckets) would also let a browser read the premium bucket.
--                                                 expect: no row whose roles include anon, authenticated or public and whose qual is true or does not restrict bucket_id
select policyname, cmd, roles, qual, with_check from pg_policies where schemaname = 'storage' and tablename = 'objects' order by policyname;

-- 4. Row-level security is on for storage.objects. expect: relrowsecurity = true
select relrowsecurity from pg_class where oid = 'storage.objects'::regclass;

-- 5. Table privileges that would bypass policies.   expect: no SELECT for anon or authenticated unless a policy above is deliberately restrictive
select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'storage' and table_name = 'objects' and grantee in ('anon', 'authenticated') order by 1, 2;

-- 6. Object count after the migration and verification.   expect: the number of premium files in supabase/premium/upload-plan.json
select count(*) from storage.objects where bucket_id = 'ccu-premium';
