/**
 * Subscription Sync
 *
 * Keeps Supabase in sync with Stripe subscription data.
 * Called from webhook handlers — never call directly from client code.
 *
 * All writes are safe to replay (idempotent).
 */

import Stripe from 'stripe'
import { createServiceClient } from '@/lib/supabase/server'
import { getPlanFromPriceId } from '@/lib/billing/plans'
import type { PlanTier, SubscriptionStatus } from '@/types/billing'

// ─── Shared Helpers ───────────────────────────────────────────────────────────

/**
 * Statuses that keep access to the paid plan.
 * past_due is included so users keep access while Stripe retries the payment.
 * Remove it if you want to cut access on the first failed payment.
 */
const PAID_STATUSES: SubscriptionStatus[] = ['active', 'trialing', 'past_due']

function hasPaidAccess(status: SubscriptionStatus): boolean {
  return PAID_STATUSES.includes(status)
}

function toTimestamp(seconds: number | null | undefined): string | null {
  return seconds ? new Date(seconds * 1000).toISOString() : null
}

// ─── Sync Subscription ────────────────────────────────────────────────────────

/**
 * Write the current state of a Stripe Subscription to its `subscriptions` row.
 * Safe to call multiple times.
 *
 * This is an UPDATE, not an upsert. A Stripe subscription doesn't carry the
 * user_id column value, and Postgres checks NOT NULL before ON CONFLICT, so an
 * upsert without user_id fails even when the row already exists.
 */
export async function syncSubscription(
  subscription: Stripe.Subscription
): Promise<void> {
  const supabase = createServiceClient()

  const item = subscription.items.data[0]
  const priceId = item?.price?.id ?? null
  const status = subscription.status as SubscriptionStatus
  const pricePlan = priceId ? getPlanFromPriceId(priceId) : null

  let plan: PlanTier | null = 'free'
  if (hasPaidAccess(status)) {
    plan = pricePlan
    if (!plan) {
      // Paying customer on a price that isn't in plans.ts (e.g. an old price).
      // Keep the plan they have instead of downgrading them.
      console.error('[sync] Unknown price, leaving plan unchanged:', priceId, subscription.id)
    }
  }

  const values = {
    stripe_subscription_id: subscription.id,
    ...(plan ? { plan } : {}),
    status,
    current_period_start: toTimestamp(item?.current_period_start),
    current_period_end: toTimestamp(item?.current_period_end),
    cancel_at_period_end: subscription.cancel_at_period_end,
    trial_end: toTimestamp(subscription.trial_end),
    updated_at: new Date().toISOString(),
  }

  // 1. The usual case: the row is already linked to this subscription.
  const linked = await supabase
    .from('subscriptions')
    .update(values)
    .eq('stripe_subscription_id', subscription.id)
    .select('id')

  if (linked.error) {
    console.error('[sync] Failed to sync subscription:', subscription.id, linked.error)
    throw new Error(`Supabase update failed: ${linked.error.message}`)
  }
  if (linked.data.length > 0) return

  // 2. A new subscription for a customer who has a free row. Only link it once
  //    it's paid for, and never replace a different linked subscription.
  if (!hasPaidAccess(status)) return

  const customerId =
    typeof subscription.customer === 'string'
      ? subscription.customer
      : subscription.customer.id

  const claimed = await supabase
    .from('subscriptions')
    .update(values)
    .eq('stripe_customer_id', customerId)
    .is('stripe_subscription_id', null)
    .select('id')

  if (claimed.error) {
    console.error('[sync] Failed to link subscription:', subscription.id, claimed.error)
    throw new Error(`Supabase update failed: ${claimed.error.message}`)
  }

  if (claimed.data.length === 0) {
    // Normal if this event beat checkout.session.completed, which links the row.
    console.warn('[sync] No row to update for subscription:', subscription.id)
  }
}

// ─── Sync on Checkout Completion ─────────────────────────────────────────────

/**
 * Called after checkout.session.completed.
 * Ensures user_id is linked to the Stripe customer.
 */
export async function syncCheckoutSession(
  session: Stripe.Checkout.Session,
  subscription: Stripe.Subscription
): Promise<void> {
  const supabase = createServiceClient()
  const userId = session.metadata?.user_id

  if (!userId) {
    console.error('[sync] No user_id in checkout session metadata:', session.id)
    return
  }

  const item = subscription.items.data[0]
  const priceId = item?.price?.id ?? null
  const status = subscription.status as SubscriptionStatus
  const pricePlan: PlanTier = priceId ? (getPlanFromPriceId(priceId) ?? 'pro') : 'pro'
  // Don't grant the plan until it's paid for. A later event upgrades the row.
  const plan: PlanTier = hasPaidAccess(status) ? pricePlan : 'free'

  const { error } = await supabase
    .from('subscriptions')
    .upsert(
      {
        user_id: userId,
        stripe_customer_id: session.customer as string,
        stripe_subscription_id: subscription.id,
        plan,
        status,
        current_period_start: item?.current_period_start
          ? new Date(item.current_period_start * 1000).toISOString()
          : null,
        current_period_end: item?.current_period_end
          ? new Date(item.current_period_end * 1000).toISOString()
          : null,
        cancel_at_period_end: subscription.cancel_at_period_end,
        trial_end: subscription.trial_end
          ? new Date(subscription.trial_end * 1000).toISOString()
          : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' }
    )

  if (error) {
    console.error('[sync] Failed to sync checkout session:', session.id, error)
    throw new Error(`Supabase upsert failed: ${error.message}`)
  }
}

// ─── Cancel Subscription ──────────────────────────────────────────────────────

/**
 * Called when customer.subscription.deleted fires.
 * Downgrades user to free plan.
 */
export async function cancelSubscription(
  subscriptionId: string
): Promise<void> {
  const supabase = createServiceClient()

  const { error } = await supabase
    .from('subscriptions')
    .update({
      plan: 'free',
      status: 'canceled',
      stripe_subscription_id: null,
      cancel_at_period_end: false,
      updated_at: new Date().toISOString(),
    })
    .eq('stripe_subscription_id', subscriptionId)

  if (error) {
    console.error('[sync] Failed to cancel subscription:', subscriptionId, error)
    throw new Error(`Supabase update failed: ${error.message}`)
  }
}

// ─── Ensure Customer Row ──────────────────────────────────────────────────────

/**
 * Ensures a free-tier subscription row exists for a user.
 * Call after signup to initialize billing state.
 */
export async function ensureSubscriptionRow(userId: string, stripeCustomerId: string): Promise<void> {
  const supabase = createServiceClient()

  const { error } = await supabase
    .from('subscriptions')
    .upsert(
      {
        user_id: userId,
        stripe_customer_id: stripeCustomerId,
        plan: 'free',
        status: null,
        cancel_at_period_end: false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id', ignoreDuplicates: true }
    )

  if (error) {
    console.error('[sync] Failed to ensure subscription row for user:', userId, error)
  }
}
