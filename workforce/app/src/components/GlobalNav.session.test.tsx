// The bell's expired-session path, end to end through the REAL
// lib/notifications → lib/sigv4 chain: the build is fully configured, but
// the Cognito session is gone, so getAwsCredentials() throws before any
// request is made. The bell must show the degraded "!" marker carrying that
// reason — never a silent "no badge" that reads as zero unread (C-4).
//
// Only the edges are mocked: build config (configured), lib/auth (no
// signed-in user), and the roster/skills loaders GlobalSearch pulls in.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../config/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/api')>()),
  WORKFORCE_AGENTS_API_BASE: 'https://agents.example/prod',
}))
vi.mock('../config/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/auth')>()),
  AUTH_IS_CONFIGURED: true,
  AUTH_USER_POOL_ID: 'us-west-2_TEST',
  AUTH_IDENTITY_POOL_ID: 'us-west-2:test',
  AUTH_ISSUER_URL: 'https://cognito-idp.us-west-2.amazonaws.com/us-west-2_TEST',
  SIGV4_IS_CONFIGURED: true,
}))
vi.mock('../lib/auth', () => ({
  getCurrentUser: vi.fn().mockResolvedValue(null), // session expired
}))
vi.mock('../lib/agents', () => ({
  loadWorkforceManifest: vi.fn().mockResolvedValue({ generated_at: '', agents: [] }),
  fullName: (a: { first_name: string; last_name: string }) => `${a.first_name} ${a.last_name}`,
}))
vi.mock('../lib/skills', () => ({
  loadWorkforceSkillManifest: vi.fn().mockResolvedValue({ generated_at: '', skills: [] }),
}))

import GlobalNav from './GlobalNav'

afterEach(cleanup)

describe('GlobalNav bell — expired operator session', () => {
  it('shows the degraded marker with the session reason, not an empty badge', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    render(
      <MemoryRouter initialEntries={['/feed']}>
        <GlobalNav />
      </MemoryRouter>,
    )
    const hamburger = screen.getByRole('button', { name: /^Open menu/ })
    expect(await within(hamburger).findByText('!')).toBeInTheDocument()
    expect(hamburger).toHaveAccessibleName('Open menu, unread count unavailable notifications')
    const bell = within(screen.getByRole('navigation')).getByText('Notifications').closest('a') as HTMLElement
    expect(within(bell).getByTestId('unread-unavailable')).toHaveAttribute(
      'title',
      expect.stringMatching(/session has expired.*Cognito session missing or expired/),
    )
    // getAwsCredentials threw before signing: nothing reached the API.
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/notifications'))).toBe(false)
    fetchSpy.mockRestore()
  })
})
