/**
 * Fake `ExternalOpener` (ports.ts) for the OneDrive OAuth loopback flow.
 *
 * Records every URL the service tries to open (so a test can drive the loopback
 * callback with the authorization `redirect_uri` / `state`) and optionally
 * invokes an `onOpen` hook. Opening never touches the real browser.
 */

import type { ExternalOpener } from '../ports'

export interface FakeOpener extends ExternalOpener {
  /** URLs in open order. */
  readonly opened: string[]
  /** Last opened URL, or null. */
  last(): string | null
  /** Inject a side effect (e.g. perform the loopback HTTP callback). */
  onOpen?: (url: string) => void | Promise<void>
  /** Reject the next open call with this error (once). */
  failNextWith?: Error
}

export interface FakeOpenerOptions {
  onOpen?: (url: string) => void | Promise<void>
}

export function createFakeOpener(options: FakeOpenerOptions = {}): FakeOpener {
  const opened: string[] = []
  const opener: FakeOpener = {
    opened,
    last(): string | null {
      return opened.length > 0 ? (opened[opened.length - 1] as string) : null
    },
    async open(url: string): Promise<void> {
      if (opener.failNextWith) {
        const error = opener.failNextWith
        opener.failNextWith = undefined
        throw error
      }
      opened.push(url)
      if (opener.onOpen) await opener.onOpen(url)
    }
  }
  if (options.onOpen) opener.onOpen = options.onOpen
  return opener
}
