import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { getCurrentUser } from '@/lib/auth'

/**
 * Root page — redirects authenticated users to /dashboard,
 * unauthenticated users to /login.
 *
 * Replace this with your own landing page if needed.
 */
export default function RootPage() {
  return (
    <Suspense>
      <RedirectUser />
    </Suspense>
  )
}

async function RedirectUser(): Promise<never> {
  const user = await getCurrentUser()

  redirect(user ? '/dashboard' : '/login')
}
