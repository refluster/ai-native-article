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
// The bell reads its state through loadUnreadState (the network read). Only
// that is mocked; the cache, badge formatting and change event are real.
// GlobalNav.session.test.tsx drives the real read down to an expired session.
vi.mock('../lib/notifications', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/notifications')>()
  return { ...real, loadUnreadState: vi.fn() }
})

import GlobalNav from './GlobalNav'
import {
  announceNotificationsChanged,
  loadUnreadState,
  resetUnreadCache,
  type UnreadState,
} from '../lib/notifications'

const mockedLoad = vi.mocked(loadUnreadState)
const count = (n: number): UnreadState => ({ kind: 'count', count: n })
const MENU = { name: /^Open menu/ }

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
  resetUnreadCache()
  mockedLoad.mockReset()
  mockedLoad.mockResolvedValue(count(0))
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
    fireEvent.click(screen.getByRole('button', MENU))
    expect(screen.getByRole('dialog', { name: 'Menu' })).toBeInTheDocument()
  })

  it('offers the same destinations in the drawer as in the desktop row', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', MENU))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    for (const label of DESTINATIONS) {
      expect(within(drawer).getByText(label)).toBeInTheDocument()
    }
    // "Me" is the operator card at the top of the drawer rather than a row.
    expect(within(drawer).getByText('Koh Uehara')).toBeInTheDocument()
  })

  it('closes on Escape and restores body scrolling', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', MENU))
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    flushExit()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.body.style.overflow).not.toBe('hidden')
  })

  it('closes when the backdrop is clicked', () => {
    renderNav()
    fireEvent.click(screen.getByRole('button', MENU))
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
    fireEvent.click(screen.getByRole('button', MENU))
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
    fireEvent.click(screen.getByRole('button', MENU))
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
    fireEvent.click(screen.getByRole('button', MENU))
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
  // show an invented number, and a failed read must never look like zero.

  it('surfaces the live unread count on the bell and the collapsed hamburger', async () => {
    mockedLoad.mockResolvedValue(count(3))
    renderNav()
    const hamburger = screen.getByRole('button', MENU)
    // The badge has to survive the collapse — otherwise a phone user loses
    // the only unread signal the header carries.
    expect(await within(hamburger).findByText('3')).toBeInTheDocument()
    expect(hamburger).toHaveAccessibleName('Open menu, 3 unread notifications')
    const bell = within(screen.getByRole('navigation')).getByText('Notifications').closest('a') as HTMLElement
    expect(within(bell).getByText('3')).toBeInTheDocument()
  })

  it('shows the count in the drawer too', async () => {
    mockedLoad.mockResolvedValue(count(7))
    renderNav()
    await within(screen.getByRole('button', MENU)).findByText('7')
    fireEvent.click(screen.getByRole('button', MENU))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    const row = within(drawer).getByText('Notifications').closest('a') as HTMLElement
    expect(within(row).getByText('7')).toBeInTheDocument()
  })

  it('caps the display at 99+', async () => {
    mockedLoad.mockResolvedValue(count(250))
    renderNav()
    expect(await within(screen.getByRole('button', MENU)).findByText('99+')).toBeInTheDocument()
  })

  it('hides the badge at zero, with no degraded marker', async () => {
    renderNav()
    await waitFor(() => expect(mockedLoad).toHaveBeenCalled())
    await act(async () => {})
    const hamburger = screen.getByRole('button', MENU)
    expect(within(hamburger).queryByText(/\d|!/)).toBeNull()
    expect(screen.queryByTestId('unread-unavailable')).toBeNull()
    expect(hamburger).toHaveAccessibleName('Open menu')
  })

  it('shows a distinct degraded marker — not "zero" — when the count cannot be read', async () => {
    mockedLoad.mockResolvedValue({ kind: 'unavailable', message: 'agents-api GET /notifications → 500' })
    renderNav()
    const hamburger = screen.getByRole('button', MENU)
    expect(await within(hamburger).findByText('!')).toBeInTheDocument()
    expect(hamburger).toHaveAccessibleName('Open menu, unread count unavailable')
    expect(hamburger).toHaveAttribute('title', expect.stringContaining('→ 500'))
    // Desktop bell: marker + sr-only text, the error in the marker's title.
    const bell = within(screen.getByRole('navigation')).getByText('Notifications').closest('a') as HTMLElement
    const marker = within(bell).getByTestId('unread-unavailable')
    expect(marker).toHaveTextContent('!')
    expect(marker).toHaveAttribute('title', 'Unread count unavailable: agents-api GET /notifications → 500')
    expect(within(bell).getByText(/unread count unavailable/)).toHaveClass('sr-only')
    // Drawer too.
    fireEvent.click(hamburger)
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    const row = within(drawer).getByText('Notifications').closest('a') as HTMLElement
    expect(within(row).getByTestId('unread-unavailable')).toBeInTheDocument()
    // The drawer has room to say it in words, not just "!".
    expect(within(row).getByText('unavailable')).toBeInTheDocument()
  })

  it('shows nothing (no marker) when this build cannot reach the API', async () => {
    mockedLoad.mockResolvedValue({ kind: 'off' })
    renderNav()
    await waitFor(() => expect(mockedLoad).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('unread-unavailable')).toBeNull()
    expect(within(screen.getByRole('button', MENU)).queryByText(/\d|!/)).toBeNull()
  })

  it('adopts the count the page announces, without re-reading', async () => {
    mockedLoad.mockResolvedValue(count(2))
    renderNav()
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('2')
    act(() => announceNotificationsChanged(1))
    expect(await within(hamburger).findByText('1')).toBeInTheDocument()
    expect(mockedLoad).toHaveBeenCalledTimes(1)
  })

  it('reuses a fresh count across navigation instead of re-reading', async () => {
    mockedLoad.mockImplementation(async () => {
      announceNotificationsChanged(4) // same caching a real successful read does
      return count(4)
    })
    renderNav('/feed')
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('4')
    fireEvent.click(within(screen.getByRole('navigation')).getByText('Projects'))
    await act(async () => {})
    expect(mockedLoad).toHaveBeenCalledTimes(1)
    expect(within(hamburger).getByText('4')).toBeInTheDocument()
  })

  it('re-reads on navigation once the cached count is older than 30 s', async () => {
    mockedLoad.mockImplementation(async () => {
      announceNotificationsChanged(4) // same caching a real successful read does
      return count(4)
    })
    renderNav('/feed')
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('4')
    mockedLoad.mockResolvedValue(count(5))
    const now = Date.now()
    vi.setSystemTime(now + 31_000)
    fireEvent.click(within(screen.getByRole('navigation')).getByText('Projects'))
    expect(await within(hamburger).findByText('5')).toBeInTheDocument()
    expect(mockedLoad).toHaveBeenCalledTimes(2)
  })

  it('coalesces visibilitychange + focus into one read', async () => {
    mockedLoad.mockImplementation(async () => {
      announceNotificationsChanged(4)
      return count(4)
    })
    renderNav()
    await within(screen.getByRole('button', MENU)).findByText('4')
    expect(mockedLoad).toHaveBeenCalledTimes(1)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange')) // jsdom: visibilityState 'visible'
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => {})
    expect(mockedLoad).toHaveBeenCalledTimes(2)
  })

  it('ignores a read that the lib reports as superseded (null)', async () => {
    mockedLoad.mockResolvedValueOnce(count(2)).mockResolvedValueOnce(null)
    renderNav()
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('2')
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(mockedLoad).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(within(hamburger).getByText('2')).toBeInTheDocument()
  })

  it('re-reads on window focus even with a fresh cache', async () => {
    mockedLoad.mockImplementation(async () => {
      announceNotificationsChanged(4)
      return count(4)
    })
    renderNav()
    const hamburger = screen.getByRole('button', MENU)
    await within(hamburger).findByText('4')
    mockedLoad.mockResolvedValue(count(6))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(await within(hamburger).findByText('6')).toBeInTheDocument()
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
    fireEvent.click(screen.getByRole('button', MENU))
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    expect(within(drawer).getByText(/Public site/).closest('a')).toHaveAttribute('href', '/')
  })
})
