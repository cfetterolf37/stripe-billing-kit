/**
 * Runs the real sync code against a real Postgres engine (PGlite) with the
 * real migrations, so database constraints are tested too. A mocked database
 * would not have caught the NOT NULL failure these tests cover.
 */
import { readFileSync, readdirSync } from 'fs'
import { resolve } from 'path'
import { PGlite } from '@electric-sql/pglite'
import type Stripe from 'stripe'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID = 'price_pro'
  process.env.NEXT_PUBLIC_STRIPE_TEAM_MONTHLY_PRICE_ID = 'price_team'
  return { client: null as unknown, retrieve: vi.fn() }
})

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }))
vi.mock('@/lib/stripe/client', () => ({ stripe: { subscriptions: { retrieve: h.retrieve } } }))

import { cancelSubscription, ensureSubscriptionRow, syncCheckoutSession, syncSubscription } from '@/lib/billing/sync'
import { handleWebhookEvent } from '@/lib/stripe/webhooks'

const USER = '11111111-1111-1111-1111-111111111111'
const db = new PGlite()

type Values = Record<string, unknown>

/** Minimal stand-in for the supabase-js calls sync.ts makes, sent as real SQL. */
class Query implements PromiseLike<{ data: unknown[]; error: { message: string } | null }> {
  private where: string[] = []
  private params: unknown[] = []
  private sql = ''

  constructor(private table: string) {}

  private bind(value: unknown) {
    return `$${this.params.push(value)}`
  }
  update(values: Values) {
    const set = Object.entries(values).map(([k, v]) => `${k} = ${this.bind(v)}`)
    this.sql = `UPDATE ${this.table} SET ${set.join(', ')}`
    return this
  }
  upsert(values: Values, opts: { onConflict: string; ignoreDuplicates?: boolean }) {
    const keys = Object.keys(values)
    const vals = keys.map((k) => this.bind(values[k]))
    const action = opts.ignoreDuplicates
      ? 'DO NOTHING'
      : `DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}`
    this.sql = `INSERT INTO ${this.table} (${keys.join(', ')}) VALUES (${vals.join(', ')}) ON CONFLICT (${opts.onConflict}) ${action}`
    return this
  }
  eq(col: string, value: unknown) {
    this.where.push(`${col} = ${this.bind(value)}`)
    return this
  }
  is(col: string, _value: null) {
    this.where.push(`${col} IS NULL`)
    return this
  }
  select(_cols: string) {
    return this
  }
  private async run() {
    const where = this.where.length ? ` WHERE ${this.where.join(' AND ')}` : ''
    try {
      const { rows } = await db.query(`${this.sql}${where} RETURNING id`, this.params)
      return { data: rows as unknown[], error: null }
    } catch (err) {
      return { data: [], error: { message: (err as Error).message } }
    }
  }
  then<A, B>(
    ok?: ((v: { data: unknown[]; error: { message: string } | null }) => A | PromiseLike<A>) | null,
    fail?: ((e: unknown) => B | PromiseLike<B>) | null
  ) {
    return this.run().then(ok, fail)
  }
}

function sub(overrides: { id?: string; status?: string; price?: string; cancelAtPeriodEnd?: boolean; end?: number } = {}) {
  return {
    id: overrides.id ?? 'sub_1',
    customer: 'cus_1',
    status: overrides.status ?? 'active',
    cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
    trial_end: null,
    items: {
      data: [{
        price: { id: overrides.price ?? 'price_pro' },
        current_period_start: 1_800_000_000,
        current_period_end: overrides.end ?? 1_802_592_000,
      }],
    },
  } as unknown as Stripe.Subscription
}

const session = { id: 'cs_1', customer: 'cus_1', metadata: { user_id: USER } } as unknown as Stripe.Checkout.Session

async function row() {
  const { rows } = await db.query<Values>('SELECT * FROM public.subscriptions')
  expect(rows).toHaveLength(1)
  return rows[0]
}

beforeAll(async () => {
  h.client = { from: (table: string) => new Query(`public.${table}`) }
  // The parts of a Supabase project the migrations expect to exist.
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id UUID PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql AS 'SELECT NULL::uuid';
    CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;
    CREATE PUBLICATION supabase_realtime;
    INSERT INTO auth.users VALUES ('${USER}');
  `)
  const dir = resolve(__dirname, '../../supabase/migrations')
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(resolve(dir, file), 'utf8'))
  }
}, 30_000)

afterAll(() => db.close())

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.retrieve.mockReset()
  await db.exec('DELETE FROM public.subscriptions')
  await ensureSubscriptionRow(USER, 'cus_1')
})

describe('syncSubscription on an existing subscription', () => {
  beforeEach(() => syncCheckoutSession(session, sub()))

  it('saves a plan change', async () => {
    await syncSubscription(sub({ price: 'price_team' }))
    expect(await row()).toMatchObject({ plan: 'team', status: 'active', user_id: USER })
  })

  it('saves a renewal', async () => {
    await syncSubscription(sub({ end: 1_805_270_400 }))
    expect((await row()).current_period_end).toEqual(new Date(1_805_270_400 * 1000))
  })

  it('saves a failed payment and keeps access while Stripe retries', async () => {
    await syncSubscription(sub({ status: 'past_due' }))
    expect(await row()).toMatchObject({ plan: 'pro', status: 'past_due' })
  })

  it('removes access once the subscription is unpaid', async () => {
    await syncSubscription(sub({ status: 'unpaid' }))
    expect(await row()).toMatchObject({ plan: 'free', status: 'unpaid' })
  })

  it('saves a scheduled cancellation', async () => {
    await syncSubscription(sub({ cancelAtPeriodEnd: true }))
    expect(await row()).toMatchObject({ plan: 'pro', cancel_at_period_end: true })
  })

  it('keeps the current plan when the price is not in plans.ts', async () => {
    await syncSubscription(sub({ price: 'price_old', status: 'active' }))
    expect(await row()).toMatchObject({ plan: 'pro', status: 'active' })
  })

  it('gives the same result when an event is delivered twice', async () => {
    await syncSubscription(sub({ price: 'price_team' }))
    await syncSubscription(sub({ price: 'price_team' }))
    expect(await row()).toMatchObject({ plan: 'team' })
  })

  it('ignores a different subscription for the same customer', async () => {
    await syncSubscription(sub({ id: 'sub_other', price: 'price_team' }))
    expect(await row()).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' })
  })
})

describe('new subscriptions', () => {
  it('links an active subscription to the free row before checkout completes', async () => {
    await syncSubscription(sub())
    expect(await row()).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' })
  })

  it('does not grant a plan before the first payment', async () => {
    await syncSubscription(sub({ status: 'incomplete' }))
    expect(await row()).toMatchObject({ plan: 'free', stripe_subscription_id: null })
    await syncCheckoutSession(session, sub({ status: 'incomplete' }))
    expect(await row()).toMatchObject({ plan: 'free', status: 'incomplete' })
    await syncSubscription(sub())
    expect(await row()).toMatchObject({ plan: 'pro', status: 'active' })
  })

  it('does not fail when there is no row yet', async () => {
    await db.exec('DELETE FROM public.subscriptions')
    await expect(syncSubscription(sub())).resolves.toBeUndefined()
  })
})

describe('webhook routing', () => {
  it('uses the current Stripe state when an old event arrives after cancellation', async () => {
    await syncCheckoutSession(session, sub())
    await cancelSubscription('sub_1')
    h.retrieve.mockResolvedValue(sub({ status: 'canceled' }))
    await handleWebhookEvent({
      type: 'customer.subscription.updated',
      data: { object: sub({ status: 'active' }) },
    } as unknown as Stripe.Event)
    expect(h.retrieve).toHaveBeenCalledWith('sub_1')
    expect(await row()).toMatchObject({ plan: 'free', status: 'canceled' })
  })
})
