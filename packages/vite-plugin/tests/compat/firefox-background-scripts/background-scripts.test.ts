import { readFileSync, rmSync } from 'node:fs'
import { join } from 'pathe'
import { build, createServer, type InlineConfig } from 'vite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { allFilesReady, crx } from 'src/.'
import type { ManifestV3 } from 'src/manifest'

const outDir = join(__dirname, 'dist')
const cacheDir = join(__dirname, '.vite')

const config = (): InlineConfig => ({
  root: __dirname,
  cacheDir,
  configFile: false,
  envFile: false,
  logLevel: 'error',
  build: { outDir, minify: false },
  plugins: [
    crx({
      browser: 'firefox',
      manifest: {
        manifest_version: 3,
        name: 'firefox background scripts',
        version: '1.0.0',
        background: { scripts: ['src/first.js', 'src/second.js'] },
      },
    }),
  ],
})

const clean = () => {
  for (const dir of [outDir, cacheDir])
    rmSync(dir, { recursive: true, force: true })
}
beforeEach(clean)
afterEach(clean)

function readLoader() {
  const manifest: ManifestV3 = JSON.parse(
    readFileSync(join(outDir, 'manifest.json'), 'utf8'),
  )
  const { scripts } = manifest.background as { scripts: string[] }
  expect(scripts).toHaveLength(1)
  return readFileSync(join(outDir, scripts[0]), 'utf8')
}

test('build loads every background script in manifest order', async () => {
  await build(config())

  const sources = [...readLoader().matchAll(/import '(.+?)'/g)].map(
    ([, file]) => readFileSync(join(outDir, file), 'utf8'),
  )
  expect(sources).toHaveLength(2)
  expect(sources[0]).toMatch(/\[.first.\]/)
  expect(sources[1]).toMatch(/push\(.second.\)/)
})

test('serve loads and reloads every background script', async () => {
  const server = await createServer({ ...config(), server: { port: 5210 } })
  try {
    await server.listen()
    await allFilesReady()

    const origin = `http://localhost:${server.config.server.port}`
    const loader = readLoader()
    const first = loader.indexOf(`import '${origin}/src/first.js'`)
    const second = loader.indexOf(`import '${origin}/src/second.js'`)
    expect(first).toBeGreaterThan(-1)
    expect(second).toBeGreaterThan(first)

    await server.transformRequest('/src/second.js')
    const send = vi.spyOn(server.ws, 'send')
    server.watcher.emit('change', join(__dirname, 'src/second.js'))

    await vi.waitFor(() => {
      expect(readLoader()).toMatch(/\/src\/second\.js\?t=\d+'/)
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'crx:runtime-reload' }),
      )
    })
    expect(readLoader()).toContain(`import '${origin}/src/first.js'`)
  } finally {
    await server.close()
  }
})
