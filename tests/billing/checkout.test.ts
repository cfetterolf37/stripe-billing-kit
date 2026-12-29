import { beforeEach, describe, expect, it, vi } from 'vitest'

const create = vi.hoisted(() => vi.fn())
vi.mock('@/lib/stripe/client', () => ({ stripe: { checkout: { sessions: { create } } } }))

import { createCheckoutSession } from '@/lib/stripe/checkout'

const params = { userId: 'user_1', userEmail: 'a@example.com', priceId: 'price_pro' }

describe('createCheckoutSession', () => {
  beforeEach(() => {
    create.mockReset()
    create.mockResolvedValue({ url: 'https://checkout.stripe.com/x' })
  })

  it('sends only the email when the user has no Stripe customer yet', async () => {
    await createCheckoutSession(params)
    const sent = create.mock.calls[0][0]
    expect(sent).toMatchObject({ mode: 'subscription', customer_email: 'a@example.com' })
    expect(sent).not.toHaveProperty('customer')
    // Stripe only accepts customer_creation in payment and setup mode.
    expect(sent).not.toHaveProperty('customer_creation')
  })

  it('reuses an existing Stripe customer', async () => {
    await createCheckoutSession({ ...params, stripeCustomerId: 'cus_1' })
    const sent = create.mock.calls[0][0]
    expect(sent).toMatchObject({ customer: 'cus_1' })
    expect(sent).not.toHaveProperty('customer_email')
  })
})
