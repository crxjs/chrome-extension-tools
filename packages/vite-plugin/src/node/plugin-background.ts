import workerHmrClient from 'client/es/hmr-client-worker.ts'
import fs from 'fs-extra'
import type { PluginContext } from 'rollup'
import type { ResolvedConfig } from 'vite'
import { defineClientValues } from './defineClientValues'
import { getFileName, getOutputPath } from './fileWriter-utilities'
import { isString } from './helpers'
import { getCrxHmrToken } from './hmrToken'
import { isImporter } from './isImporter'
import { ChromeManifestBackground, FirefoxManifestBackground } from './manifest'
import { join, normalize } from './path'
import { getOptions } from './plugin-optionsProvider'
import type { Browser, CrxPluginFn, ResolvedConfigWithHMRToken } from './types'
import { workerClientId } from './virtualFileIds'

function addTimestamp(url: string, timestamp?: number): string {
  if (!timestamp) return url
  const [pathname, query] = url.replace(/[?&]t=\d+/, '').split('?')
  return `${pathname}?t=${timestamp}${query ? `&${query}` : ''}`
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * This plugin enables HMR during Vite serve mode by intercepting fetch requests
 * and routing them to the dev server.
 *
 * Service workers can only intercept requests inside their scope (folder), so
 * the service worker must be located at the root of the Chrome Extension to
 * handle all use cases.
 *
 * See https://stackoverflow.com/a/35780776/4842857 for more details.
 *
 * This code places a module loader at the root of the Chrome Extension to
 * guarantee that the background service worker will behave the same during
 * development and production.
 */
export const pluginBackground: CrxPluginFn = () => {
  let config: ResolvedConfig
  let browser: Browser
  let liveReload = true
  let devBackgroundLoader: { workers: string[]; fileName: string } | undefined

  return [
    {
      name: 'crx:background-client',
      apply: 'serve',
      resolveId(source) {
        if (source === `/${workerClientId}`) return workerClientId
      },
      load(this: PluginContext & { meta: { viteVersion?: string } }, id) {
        if (id === workerClientId) {
          const base = `${config.server.https ? 'https' : 'http'}://localhost:${
            config.server.port
          }/`
          return defineClientValues(
            workerHmrClient
              .replace('__BASE__', JSON.stringify(base))
              .replace(/__LIVE_RELOAD__/g, JSON.stringify(liveReload))
              .replace(
                '__CRX_HMR_TOKEN__',
                JSON.stringify(
                  getCrxHmrToken(config as ResolvedConfigWithHMRToken),
                ),
              ),
            config,
            this.meta?.viteVersion,
          )
        }
      },
    },
    {
      name: 'crx:background-loader-hmr',
      apply: 'serve',
      enforce: 'pre',
      async handleHotUpdate({ file, modules, server, timestamp }) {
        if (!devBackgroundLoader) return

        const updatedWorkers = devBackgroundLoader.workers.filter((worker) => {
          const background = join(server.config.root, worker)
          return (
            normalize(file) === normalize(background) ||
            modules.some(isImporter(background))
          )
        })

        if (!updatedWorkers.length) return

        const proto = server.config.server.https ? 'https' : 'http'
        const port = server.config.server.port?.toString()
        if (typeof port === 'undefined') return

        const loaderFile = getOutputPath(server, devBackgroundLoader.fileName)
        let loader = await fs.readFile(loaderFile, 'utf8')
        for (const worker of updatedWorkers) {
          const workerUrl = `${proto}://localhost:${port}/${worker}`
          const timestampedWorkerUrl = addTimestamp(workerUrl, timestamp)
          loader = loader.replace(
            new RegExp(`${escapeRegExp(workerUrl)}(?:[?&]t=\\d+)?`, 'g'),
            timestampedWorkerUrl,
          )
        }
        await fs.outputFile(loaderFile, loader, 'utf8')
      },
    },
    {
      name: 'crx:background-loader-file',
      // this should happen after other plugins; the loader file is an implementation detail
      enforce: 'post',
      async config(config) {
        const opts = await getOptions(config)
        browser = opts.browser || 'chrome'
        liveReload = opts.liveReload !== false
      },
      configResolved(_config) {
        config = _config
      },
      renderCrxManifest(manifest) {
        const workers = (
          browser === 'firefox'
            ? (manifest.background as FirefoxManifestBackground)?.scripts ?? []
            : [
                (manifest.background as ChromeManifestBackground)
                  ?.service_worker,
              ]
        ).filter(isString)

        let loader: string
        if (config.command === 'serve') {
          const proto = config.server.https ? 'https' : 'http'
          const port = config.server.port?.toString()
          if (typeof port === 'undefined')
            throw new Error('server port is undefined in watch mode')

          if (browser === 'firefox') {
            // Temporary Firefox MV3 extensions (147+) can load localhost
            // scripts only when the extension CSP explicitly permits them.
            const origin = `${proto}://localhost:${port}`
            const policy = manifest.content_security_policy ?? {}
            const directives = (
              policy.extension_pages ?? "script-src 'self'; object-src 'self'"
            )
              .split(';')
              .map((directive) => directive.trim())
              .filter(Boolean)
            const scriptIndex = directives.findIndex((directive) =>
              /^script-src(?:\s|$)/.test(directive),
            )
            if (scriptIndex === -1)
              directives.push(`script-src 'self' ${origin}`)
            else directives[scriptIndex] += ` ${origin}`
            manifest.content_security_policy = {
              ...policy,
              extension_pages: directives.join('; '),
            }

            // Static dependencies finish before Firefox dispatches startup events.
            // Dynamic top-level imports can miss runtime.onInstalled.
            loader = `import '${origin}/@vite/env';\n`
            loader += `import '${origin}${workerClientId}';\n`
            for (const worker of workers)
              loader += `import '${origin}/${worker}';\n`
          } else {
            // development, required to define env vars
            loader = `import '${proto}://localhost:${port}/@vite/env';\n`
            // development, required hmr client
            loader += `import '${proto}://localhost:${port}${workerClientId}';\n`
            // development, optional service worker
            for (const worker of workers)
              loader += `import '${proto}://localhost:${port}/${worker}';\n`
          }
        } else if (workers.length) {
          // production w/ service worker loader at root, see comment at top of file.
          loader = workers.map((worker) => `import './${worker}';\n`).join('')
        } else {
          // production w/o service worker, do nothing & early return
          return null
        }

        const refId = this.emitFile({
          type: 'asset',
          // fileName b/c service worker must be at root of crx
          fileName: getFileName({ type: 'loader', id: 'service-worker' }),
          source: loader,
        })
        const loaderFileName = this.getFileName(refId)
        devBackgroundLoader =
          config.command === 'serve' && workers.length
            ? { workers, fileName: loaderFileName }
            : undefined

        if (browser !== 'firefox') {
          manifest.background = {
            service_worker: loaderFileName,
            type: 'module',
          }
        } else {
          manifest.background = {
            scripts: [loaderFileName],
            type: 'module',
          }
        }

        return manifest
      },
    },
  ]
}
