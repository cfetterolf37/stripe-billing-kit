-- ============================================================
-- Migration: 002_rls_policies
-- Enables Row Level Security on the subscriptions table.
--
-- Run AFTER 001_subscriptions.sql
-- ============================================================

-- ─── Enable RLS ───────────────────────────────────────────────────────────────

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

-- ─── Policies ─────────────────────────────────────────────────────────────────

-- Users can read ONLY their own subscription row.
CREATE POLICY "users_read_own_subscription"
  ON public.subscriptions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- Users CANNOT insert a subscription row, not even their own.
-- An insert policy would let them create one with plan = 'team'.
-- The free-tier row is created server-side by ensureSubscriptionRow(),
-- which uses the service role key.

-- Users CANNOT update their own subscription directly.
-- All updates come through webhook handlers using the service role key.
-- This prevents users from manually setting plan = 'team' in the browser console.

-- Users CANNOT delete their own subscription row.
-- Deletion is handled via cascade when the auth.users row is deleted.

-- ─── Service Role Bypass ──────────────────────────────────────────────────────
-- The Supabase service role key bypasses RLS automatically.
-- Webhook handlers use createServiceClient() which uses this key.
-- No additional policy is needed for service role access.

-- ─── Verify Policies ─────────────────────────────────────────────────────────
-- After running this migration, verify with:
--
--   SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual
--   FROM pg_policies
--   WHERE tablename = 'subscriptions';
--
-- You should see one policy: users_read_own_subscription.
