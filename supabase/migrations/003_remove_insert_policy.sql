-- ============================================================
-- Migration: 003_remove_insert_policy
-- SECURITY FIX: removes the policy that let a signed-in user
-- insert their own subscriptions row.
--
-- The old policy checked only user_id, not plan or status, so a
-- user without a row could create one with plan = 'team'.
-- Rows are created server-side with the service role key
-- (ensureSubscriptionRow), so no client insert is needed.
--
-- Run AFTER 002_rls_policies.sql. Safe to run on new and existing projects.
-- ============================================================

DROP POLICY IF EXISTS "users_insert_own_subscription" ON public.subscriptions;

-- Existing projects: look for paid rows that did not come from Stripe.
-- Compare the results with your Stripe Dashboard, since a user could
-- also have made up the Stripe IDs.
--
--   SELECT user_id, plan, status, stripe_customer_id, stripe_subscription_id, created_at
--   FROM public.subscriptions
--   WHERE plan <> 'free';
