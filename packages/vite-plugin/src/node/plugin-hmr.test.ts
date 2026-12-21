import type { HMRPayload, ViteDevServer } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contentScripts } from './contentScripts'
import { hmrPayload$ } from './fileWriter-hmr'
import { getFileName } from './fileWriter-utilities'
import { iifeDependencies } from './iifeDependencies'
import {
  crxRuntimeReload,
  getChangedFilePath,
  getHmrHostConfig,
  pluginHMR,
} from './plugin-hmr'
import { pluginOptionsProvider } from './plugin-optionsProvider'

vi.mock('./fileWriter', () => ({
  update: vi.fn(() => [{ file: Promise.resolve({}) }]),
}))
import { update } from './fileWriter'

describe('getHmrHostConfig', () => {
  it('uses the Vite 8 WebSocket options without writing deprecated HMR fields', () => {
    const hmr = {}
    Object.defineProperty(hmr, 'host', {
      enumerable: true,
      get() {
        throw new Error('deprecated HMR host was read')
      },
    })
    const server = { hmr, ws: { port: 24678 } }

    const result = getHmrHostConfig(server, '8.2.0')

    expect(result).toEqual({ ws: { host: 'localhost', port: 24678 } })
  })

  it.each(['8.1.0', '8.2.0', '9.0.0'])(
    'uses WebSocket options on Vite %s even when server.ws is absent',
    (version) => {
      expect(getHmrHostConfig({}, version)).toEqual({
        ws: { host: 'localhost' },
      })
    },
  )

  it.each([undefined, '3.2.11', '4.5.14', '5.4.0', '6.0.0', '7.3.1', '8.0.0'])(
    'keeps legacy HMR options on Vite %s even when server.ws is present',
    (version) => {
      const server = { hmr: { port: 24678 }, ws: undefined }

      expect(getHmrHostConfig(server, version)).toEqual({
        hmr: { host: 'localhost', port: 24678 },
      })
    },
  )

  it.each([undefined, '7.3.1', '8.0.0', '8.1.0', '8.2.0'])(
    'preserves disabled HMR and WebSocket settings on Vite %s',
    (version) => {
      expect(getHmrHostConfig({ hmr: false }, version)).toBeUndefined()
      expect(getHmrHostConfig({ ws: false }, version)).toBeUndefined()
    },
  )
})

describe('pluginHMR config hook', () => {
  it.each([
    { context: undefined, key: 'hmr' },
    { context: { meta: {} }, key: 'hmr' },
    { context: { meta: { viteVersion: '8.0.0' } }, key: 'hmr' },
    { context: { meta: { viteVersion: '8.1.0' } }, key: 'ws' },
    { context: { meta: { viteVersion: '8.2.0' } }, key: 'ws' },
  ])('selects $key using context $context', async ({ context, key }) => {
    const [plugin] = [pluginHMR()].flat()
    const configHook = plugin.config
    if (typeof configHook !== 'function') throw new Error('Missing config hook')

    const result = await Reflect.apply(configHook, context, [
      {
        plugins: [
          pluginOptionsProvider({
            manifest: { manifest_version: 3, name: 'test', version: '1.0.0' },
          }),
        ],
      },
      { command: 'serve', mode: 'development' },
    ])

    expect(result).toEqual({ server: { [key]: { host: 'localhost' } } })
  })
})

describe('getChangedFilePath', () => {
  it('normalizes Windows file paths to content script ids', () => {
    const root = String.raw`D:\a\chrome-extension-tools\chrome-extension-tools\packages\vite-plugin\tests\e2e\mv3-dynamic-script-iife`
    const file = String.raw`D:\a\chrome-extension-tools\chrome-extension-tools\packages\vite-plugin\tests\e2e\mv3-dynamic-script-iife\src\main-world.ts`

    expect(getChangedFilePath(root, file)).toBe('/src/main-world.ts')
  })

  it('normalizes POSIX file paths to content script ids', () => {
    const root =
      '/home/runner/work/chrome-extension-tools/chrome-extension-tools/packages/vite-plugin/tests/e2e/mv3-dynamic-script-iife'
    const file = `${root}/src/main-world.ts`

    expect(getChangedFilePath(root, file)).toBe('/src/main-world.ts')
  })

  it('returns null for files outside the root', () => {
    expect(
      getChangedFilePath('/repo/project', '/repo/other/src/main-world.ts'),
    ).toBe(null)
    expect(
      getChangedFilePath(
        '/repo/project',
        '/repo/project-other/src/main-world.ts',
      ),
    ).toBe(null)
  })
})

describe('pluginHMR handleHotUpdate IIFE dependency reload', () => {
  const ROOT = '/root'

  type HookFns = {
    configResolved: (config: unknown) => void
    transformCrxManifest: (manifest: unknown) => Promise<unknown>
    handleHotUpdate: (ctx: unknown) => void
  }

  const setup = async () => {
    const [pre, post] = [pluginHMR()].flat() as unknown as [HookFns, HookFns]
    pre.configResolved({ root: ROOT, server: {}, build: { outDir: 'dist' } })
    await post.transformCrxManifest({
      manifest_version: 3,
      name: 'test',
      version: '1.0.0',
    })
    const send = vi.fn()
    const server = { config: { root: ROOT, server: {} }, ws: { send } }
    return { pre, server, send }
  }

  afterEach(() => {
    contentScripts.clear()
    iifeDependencies.clear()
    vi.mocked(update).mockClear()
  })

  const addIifeScript = (id: string, deps: string[]) => {
    contentScripts.set(id, { type: 'iife', id, refId: 'ref', matches: [] })
    iifeDependencies.set(getFileName({ id, type: 'iife' }), new Set(deps))
  }

  it('reloads the extension when an IIFE dependency changes', async () => {
    const { pre, server, send } = await setup()
    const scriptId = '/src/content-end.iife.ts'
    const dep = `${ROOT}/lib/injected.ts`
    addIifeScript(scriptId, [dep])

    pre.handleHotUpdate({ file: dep, modules: [], server })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(update).toHaveBeenCalledWith(scriptId)
    expect(send).toHaveBeenCalledWith(crxRuntimeReload)
  })

  it('does not reload for a file that is not an IIFE dependency', async () => {
    const { pre, server, send } = await setup()
    addIifeScript('/src/content-end.iife.ts', [`${ROOT}/lib/injected.ts`])

    pre.handleHotUpdate({ file: `${ROOT}/lib/unrelated.ts`, modules: [], server })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(send).not.toHaveBeenCalledWith(crxRuntimeReload)
  })
})

describe('pluginHMR configureServer ws.send', () => {
  const setupServer = () => {
    const send = vi.fn()
    const server = { ws: { send } } as unknown as ViteDevServer
    const [plugin] = [pluginHMR()].flat()
    const configureServer = plugin.configureServer
    if (typeof configureServer !== 'function') {
      throw new Error('Missing configureServer hook')
    }
    Reflect.apply(configureServer, {}, [server])
    return { plugin, server, send }
  }

  const closePlugin = (plugin: ReturnType<typeof setupServer>['plugin']) => {
    const closeBundle = plugin.closeBundle
    if (typeof closeBundle === 'function') {
      Reflect.apply(closeBundle, {}, [])
    }
  }

  it('forwards custom event name and data arguments to ws.send and hmrPayload$', () => {
    const { plugin, server, send } = setupServer()
    const observed: HMRPayload[] = []
    const sub = hmrPayload$.subscribe((payload) => observed.push(payload))

    try {
      const checkerData = { event: 'ERROR', payload: { message: 'type error' } }
      server.ws.send('vite-plugin-checker', checkerData)

      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith({
        type: 'custom',
        event: 'vite-plugin-checker',
        data: checkerData,
      })
      expect(observed).toEqual([
        {
          type: 'custom',
          event: 'vite-plugin-checker',
          data: checkerData,
        },
      ])

      server.ws.send('custom:ping')
      expect(send).toHaveBeenNthCalledWith(2, {
        type: 'custom',
        event: 'custom:ping',
        data: undefined,
      })
    } finally {
      sub.unsubscribe()
      closePlugin(plugin)
    }
  })

  it('preserves standard payload and error payload forwarding', () => {
    const { plugin, server, send } = setupServer()

    try {
      const fullReload: HMRPayload = { type: 'full-reload' }
      server.ws.send(fullReload)
      expect(send).toHaveBeenNthCalledWith(1, fullReload)

      const errPayload: HMRPayload = {
        type: 'error',
        err: { message: 'boom', stack: '' },
      }
      server.ws.send(errPayload)
      expect(send).toHaveBeenNthCalledWith(2, {
        type: 'custom',
        event: 'crx:content-script-payload',
        data: errPayload,
      })
      expect(send).toHaveBeenNthCalledWith(3, errPayload)
    } finally {
      closePlugin(plugin)
    }
  })
})
