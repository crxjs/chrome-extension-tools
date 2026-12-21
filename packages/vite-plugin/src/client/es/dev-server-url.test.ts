import { expect, test } from 'vitest'
import { toDevServerUrl } from './dev-server-url'

test('rewrites a chrome-extension URL to the dev server origin', () => {
  const url = toDevServerUrl(
    'chrome-extension://abcdefgh/src/popup/index.html?a=1',
    'http',
    '5173',
  )
  expect(url.protocol).toBe('http:')
  expect(url.href).toBe('http://localhost:5173/src/popup/index.html?a=1')
})

test('supports an https dev server', () => {
  const url = toDevServerUrl(
    'chrome-extension://abcdefgh/@crx/client-worker',
    'https',
    '3000',
  )
  expect(url.href).toBe('https://localhost:3000/@crx/client-worker')
})
