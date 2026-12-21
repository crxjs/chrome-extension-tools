import fs from 'fs-extra'
import path from 'pathe'
import { expect, test, vi } from 'vitest'
import { createUpdate } from '../helpers'
import { serve } from '../runners'

test(
  'reloads the extension when an IIFE content script dependency changes',
  async () => {
    const src = path.join(__dirname, 'src')
    const src1 = path.join(__dirname, 'src1')
    const src2 = path.join(__dirname, 'src2')

    await fs.remove(src)
    await fs.copy(src1, src)

    const { browser, devServer } = await serve(__dirname)
    const page = await browser.newPage()
    const update = createUpdate({ target: src, src: src2 })

    await page.goto('https://example.com')

    const marker = page.locator('#crx-iife-dep-hmr')
    await marker.waitFor({ timeout: 15_000 })
    expect(await marker.textContent()).toBe('iife dependency before update')

    // A rendered content script does not prove the HMR socket is ready.
    await vi.waitFor(() => expect(devServer.ws.clients.size).toBeGreaterThan(0), {
      timeout: 5000,
    })

    // Edit only the dependency, never the IIFE entry. IIFE scripts are built in
    // a separate build, so this module is not in the dev server module graph;
    // without dependency tracking the extension never rebuilds or reloads.
    await Promise.all([
      page.waitForEvent('load', { timeout: 15_000 }),
      update('dep.ts'),
    ])

    await vi.waitFor(
      async () => {
        await marker.waitFor({ timeout: 2000 })
        expect(await marker.textContent()).toBe('iife dependency after update')
      },
      { timeout: 15_000 },
    )
  },
  { retry: process.env.CI ? 5 : 2 },
)
