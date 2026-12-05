// Component test for GlobalNav's responsive shape (2026-07-26).
//
// The bug this guards: nine header destinations overflowed a phone
// viewport. The fix collapses them into a drawer below `md`, and the risk
// that introduces is DRIFT — a destination added to the desktop row but
// forgotten in the drawer (or vice versa). These tests assert the two are
// built from the same list, plus the drawer's open/close contract.
//
// jsdom has no layout, so `hidden md:flex` can't be observed as visibility;
// what IS observable — and what actually matters — is that every
// destination appears in both surfaces and that the drawer mounts/unmounts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within, act, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../lib/agents', () => ({
  loadWorkforceManifest: vi.fn().mockResolvedValue({ generated_at: '', agents: [] }),
  fullName: (a: { first_name: string; last_name: string }) => `${a.first_name} ${a.last_name}`,
}))
vi.mock('../lib/skills', () => ({
  loadWorkforceSkillManifest: vi.fn().mockResolvedValue({ generated_at: '', skills: [] }),
}))
// The bell badge reads the live unread count. Only the network call is
// mocked; the badge formatting and change event are the real ones.
vi.mock('../lib/notifications', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/notifications')>()
  return {
    ...real,
    notificationsEnabled: vi.fn(() => true),
    fetchUnreadCount: vi.fn(),
  }
})

import GlobalNav from './GlobalNav'
import {
  announceNotificationsChanged,
  fetchUnreadCount,
  notificationsEnabled,
} from '../lib/notifications'

const mockedUnread = vi.mocked(fetchUnreadCount)
const mockedEnabled = vi.mocked(notificationsEnabled)

/** Every destination the console exposes from the header. */
const DESTINATIONS = [
  'Home',
  'My Network',
  'Projects',
  'Skills',
  'Reports',
  'Messaging',
  'Rooms',
  'Notifications',
  'Performance',
]

/** Matches MENU_ANIM_MS in GlobalNav.tsx. */
const ANIM_MS = 200

function renderNav(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <GlobalNav />
    </MemoryRouter>,
  )
}

/** The drawer stays mounted through its exit transition, so every close
 *  assertion has to let that transition finish first. */
function flushExit() {
  act(() => {
    vi.advanceTimersByTime(ANIM_MS)
  })
}

beforeEach(() => {
  document.body.style.overflow = ''
  vi.useFakeTimers({ shouldAdvanceTime: true })
  mockedEnabled.mockReturnValue(true)
  mockedUnread.mockReset()
  mockedUnread.mockResolvedValue(0)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('GlobalNav', () => {
  it('renders every destination in the desktop row', () => {
    renderNav()
    const nav = screen.getByRole('navigation')
    for (const label of DESTINATIONS) {
      expect(within(nav).getByText(label)).toBeInTheDocument()
    }
    expect(within(nav).getByText('Me')).toBeInTheDocument()
  })

  it('keeps the drawer closed until the hamburger is pressed', () => {
    renderNav()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeInTheDocument()
  })

  it('offers the same destinations in the drawer as in the desktop row', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    for (const label of DESTINATIONS) {
      expect(within(drawer).getByText(label)).toBeInTheDocument()
    }
    // "Me" is the operator card at the top of the drawer rather than a row.
    expect(within(drawer).getByText('Koh Uehara')).toBeInTheDocument()
  })

  it('closes on Escape and restores body scrolling', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    flushExit()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.body.style.overflow).not.toBe('hidden')
  })

  it('closes when the backdrop is clicked', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    // Two "Close menu" controls: the backdrop and the ✕ in the header.
    const closers = screen.getAllByRole('button', { name: 'Close menu' })
    expect(closers.length).toBe(2)
    fireEvent.click(closers[0])
    flushExit()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  // ── Open/close animation ────────────────────────────────────────────
  // The drawer slides; the risk that introduces is a drawer that never
  // finishes leaving (stuck mounted over the page) or one that unmounts
  // instantly (no exit transition to see). Both are asserted here.

  it('keeps the scroll lock held while the exit transition plays', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    fireEvent.keyDown(document, { key: 'Escape' })

    // Mid-flight: still mounted, page still locked — otherwise the page
    // lurches under a drawer that is visibly still on screen.
    act(() => {
      vi.advanceTimersByTime(ANIM_MS / 2)
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(document.body.style.overflow).toBe('hidden')

    flushExit()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('animates in from off-screen rather than appearing', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    const panel = screen.getByRole('dialog').lastElementChild as HTMLElement

    // The panel must paint off-screen for one frame, or the browser has
    // no start value to interpolate from and the drawer just pops in.
    expect(panel.className).toContain('translate-x-full')
    expect(panel.className).toContain('transition-transform')

    act(() => {
      vi.advanceTimersByTime(50) // let the queued rAF run
    })
    expect(panel.className).toContain('translate-x-0')
  })

  it('slides back out before unmounting', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    act(() => {
      vi.advanceTimersByTime(50)
    })
    const panel = screen.getByRole('dialog').lastElementChild as HTMLElement
    expect(panel.className).toContain('translate-x-0')

    fireEvent.keyDown(document, { key: 'Escape' })
    // Still mounted, but already travelling back off-screen.
    expect(panel.className).toContain('translate-x-full')
    flushExit()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  // ── Unread badge ────────────────────────────────────────────────────
  // The badge is the live `unread` from GET /notifications. It must never
  // show an invented number: hidden at 0, hidden when the read fails.

  it('surfaces the live unread count on the bell and the collapsed hamburger', async () => {
    mockedUnread.mockResolvedValue(3)
    renderNav()
    const hamburger = screen.getByRole('button', { name: 'Open menu' })
    // The badge has to survive the collapse — otherwise a phone user loses
    // the only unread signal the header carries.
    expect(await within(hamburger).findByText('3')).toBeInTheDocument()
    const bell = within(screen.getByRole('navigation')).getByText('Notifications').closest('a') as HTMLElement
    expect(within(bell).getByText('3')).toBeInTheDocument()
  })

  it('shows the count in the drawer too', async () => {
    mockedUnread.mockResolvedValue(7)
    renderNav()
    await within(screen.getByRole('button', { name: 'Open menu' })).findByText('7')
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    const row = within(drawer).getByText('Notifications').closest('a') as HTMLElement
    expect(within(row).getByText('7')).toBeInTheDocument()
  })

  it('caps the display at 99+', async () => {
    mockedUnread.mockResolvedValue(250)
    renderNav()
    expect(
      await within(screen.getByRole('button', { name: 'Open menu' })).findByText('99+'),
    ).toBeInTheDocument()
  })

  it('hides the badge at zero', async () => {
    mockedUnread.mockResolvedValue(0)
    renderNav()
    await waitFor(() => expect(mockedUnread).toHaveBeenCalled())
    await act(async () => {})
    expect(within(screen.getByRole('button', { name: 'Open menu' })).queryByText(/\d/)).toBeNull()
  })

  it('shows no number when the count cannot be fetched', async () => {
    mockedUnread.mockRejectedValue(new Error('agents-api GET /notifications → 404'))
    renderNav()
    await waitFor(() => expect(mockedUnread).toHaveBeenCalled())
    await act(async () => {})
    expect(within(screen.getByRole('button', { name: 'Open menu' })).queryByText(/\d/)).toBeNull()
  })

  it('does not call the API when this build cannot reach it', async () => {
    mockedEnabled.mockReturnValue(false)
    renderNav()
    await act(async () => {})
    expect(mockedUnread).not.toHaveBeenCalled()
  })

  it('re-reads the count when the Notifications page marks something read', async () => {
    mockedUnread.mockResolvedValueOnce(2).mockResolvedValueOnce(1)
    renderNav()
    const hamburger = screen.getByRole('button', { name: 'Open menu' })
    await within(hamburger).findByText('2')
    act(() => announceNotificationsChanged())
    expect(await within(hamburger).findByText('1')).toBeInTheDocument()
    expect(mockedUnread).toHaveBeenCalledTimes(2)
  })

  it('re-reads the count on navigation', async () => {
    mockedUnread.mockResolvedValueOnce(4).mockResolvedValueOnce(5)
    renderNav('/feed')
    const hamburger = screen.getByRole('button', { name: 'Open menu' })
    await within(hamburger).findByText('4')
    fireEvent.click(within(screen.getByRole('navigation')).getByText('Projects'))
    expect(await within(hamburger).findByText('5')).toBeInTheDocument()
  })

  // ── Way out to the public site ──────────────────────────────────────
  // The feed is gated; the landing page lives at the apex. Home already
  // covers /feed, so the brand mark is the console's link to the public
  // site — on phones too, via the drawer's footer brand.

  it('links the brand mark to the public landing page, not the feed', () => {
    renderNav('/feed')
    const brand = screen.getByRole('link', { name: /public site/i })
    expect(brand).toHaveAttribute('href', '/')
    expect(within(screen.getByRole('navigation')).getByText('Home').closest('a')).toHaveAttribute('href', '/feed')
  })

  it('offers the public site from the drawer', () => {
    renderNav('/feed')
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    expect(within(drawer).getByText(/Public site/).closest('a')).toHaveAttribute('href', '/')
  })
})
