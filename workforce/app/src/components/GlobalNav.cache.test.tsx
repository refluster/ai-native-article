// The bell's count lifecycle through the REAL lib/notifications (cache,
// announce epoch, failure handling) — only signedFetch and build config are
// mocked. Guards two races:
//   - success, then a failed re-read: a navigation inside the 30 s cache
//     window must show the degraded "!" again, never the old number;
//   - a read in flight when the page announces a count: the late result
//     (and its cache write) must not overwrite the announced count.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, within, act, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../config/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/api')>()),
  WORKFORCE_AGENTS_API_BASE: 'https://agents.example/prod',
}))
vi.mock('../config/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/auth')>()),
  SIGV4_IS_CONFIGURED: true,
}))
vi.mock('../lib/sigv4', () => ({ signedFetch: vi.fn() }))
vi.mock('../lib/agents', () => ({
  loadWorkforceManifest: vi.fn().mockResolvedValue({ generated_at: '', agents: [] }),
  fullName: (a: { first_name: string; last_name: string }) => `${a.first_name} ${a.last_name}`,
}))
vi.mock('../lib/skills', () => ({
  loadWorkforceSkillManifest: vi.fn().mockResolvedValue({ generated_at: '', skills: [] }),
}))

import GlobalNav from './GlobalNav'
import { signedFetch } from '../lib/sigv4'
import { announceNotificationsChanged, resetUnreadCache } from '../lib/notifications'

const mFetch = vi.mocked(signedFetch)
const MENU = { name: /^Open menu/ }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
const unread = (n: number) => json({ notifications: [], unread: n, next_cursor: null })

beforeEach(() => {
  resetUnreadCache()
  mFetch.mockReset()
})
afterEach(cleanup)

describe('GlobalNav bell — real cache and epoch', () => {
  it('success, then a failed re-read: navigation within 30 s shows "!", not the old number', async () => {
    mFetch.mockResolvedValueOnce(unread(4))
    render(
      <MemoryRouter initialEntries={['/feed']}>
        <GlobalNav />
      </MemoryRouter>,
    )
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('4')

    mFetch.mockResolvedValue(json({ error: 'internal_error' }, 503))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await within(hamburger).findByText('!')

    // Navigate immediately (well inside the cache window).
    fireEvent.click(within(screen.getByRole('navigation')).getByText('Projects'))
    await act(async () => {})
    expect(within(hamburger).queryByText('4')).toBeNull()
    expect(await within(hamburger).findByText('!')).toBeInTheDocument()
  })

  it('a read in flight when the page announces a count does not overwrite it', async () => {
    let resolve!: (r: Response) => void
    mFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)))
    render(
      <MemoryRouter initialEntries={['/notifications']}>
        <GlobalNav />
      </MemoryRouter>,
    )
    const hamburger = screen.getByRole('button', MENU)
    act(() => announceNotificationsChanged(1))
    expect(await within(hamburger).findByText('1')).toBeInTheDocument()
    await act(async () => resolve(unread(9)))
    expect(within(hamburger).queryByText('9')).toBeNull()
    expect(within(hamburger).getByText('1')).toBeInTheDocument()

    // …and the stale 9 did not land in the cache either: a fresh mount on
    // navigation reuses the announced 1 without a request.
    cleanup()
    render(
      <MemoryRouter initialEntries={['/feed']}>
        <GlobalNav />
      </MemoryRouter>,
    )
    expect(within(screen.getByRole('button', MENU)).getByText('1')).toBeInTheDocument()
    expect(mFetch).toHaveBeenCalledTimes(1)
  })
})
