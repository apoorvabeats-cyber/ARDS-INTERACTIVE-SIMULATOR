-- ROLLBACK for ccu-service-role-auth-email.sql. Never applied.
revoke select (id, email) on table auth.users from service_role;
