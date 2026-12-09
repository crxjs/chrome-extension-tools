import { Subscription } from 'rxjs'
import { HMRPayload, ResolvedConfig, UserConfig, ViteDevServer } from 'vite'
import { contentScripts } from './contentScripts'
import { manifestFiles } from './files'
import { update } from './fileWriter'
import { crxHMRPayload$, hmrPayload$ } from './fileWriter-hmr'
import { fileWriterError$ } from './fileWriter-rxjs'
import { getFileName, prefix } from './fileWriter-utilities'
import { _debug } from './helpers'
import { iifeDependencies } from './iifeDependencies'
import { isImporter } from './isImporter'
import { isAbsolute, join, normalize, relative } from './path'
import { getContentCssEntries } from './plugin-contentScripts_declared'
import { getOptions } from './plugin-optionsProvider'
import type { CrxHMRPayload, CrxPluginFn, ManifestFiles } from './types'
import { isContentCssId } from './virtualFileIds'
import { supportsWebSocketConfig } from './viteVersion'

const debug = _debug('hmr')

type HmrOptions = Exclude<
  NonNullable<UserConfig['server']>['hmr'],
  boolean | undefined
>
type WebSocketOptions = Pick<
  HmrOptions,
  'clientPort' | 'host' | 'path' | 'port' | 'protocol' | 'server' | 'timeout'
>
type ServerOptionsWithWebSocket = NonNullable<UserConfig['server']> & {
  ws?: false | WebSocketOptions
}

export const crxRuntimeReload: CrxHMRPayload = {
  type: 'custom',
  event: 'crx:runtime-reload',
}

export function getHmrHostConfig(
  server: ServerOptionsWithWebSocket,
  viteVersion: string | undefined,
): ServerOptionsWithWebSocket | undefined {
  if (server.hmr === false || server.ws === false) return undefined

  if (supportsWebSocketConfig(viteVersion)) {
    return {
      ws: { ...server.ws, host: 'localhost' },
    }
  }

  const hmr = typeof server.hmr === 'object' ? server.hmr : {}
  return {
    hmr: { ...hmr, host: 'localhost' },
  }
}

export function getChangedFilePath(
  root: string,
  file?: string | null,
): string | null {
  if (!file) return null

  const normalizedRoot = normalize(root)
  const normalizedFile = normalize(file)
  const relativeFile = relative(normalizedRoot, normalizedFile)
  if (
    !relativeFile ||
    relativeFile.startsWith('..') ||
    isAbsolute(relativeFile)
  ) {
    return null
  }

  return prefix('/', relativeFile)
}

function stripTimestamp(id: string) {
  return id
    .replace(/([?&])t=\d+&/, '$1')
    .replace(/[?&]t=\d+$/, '')
    .replace(/\?$/, '')
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const pluginHMR: CrxPluginFn = () => {
  let inputManifestFiles: ManifestFiles
  let decoratedSend: ViteDevServer['ws']['send'] | undefined
  let config: ResolvedConfig
  let subs: Subscription
  let liveReload = true
  let hasSandboxPages = false

  return [
    {
      name: 'crx:hmr',
      apply: 'serve',
      enforce: 'pre',
      // server hmr host should be localhost
      async config(
        this: { meta?: { viteVersion?: string } } | void,
        { server = {}, ...config },
      ) {
        const opts = await getOptions({ ...config, server })
        liveReload = opts.liveReload !== false
        const hmrConfig = getHmrHostConfig(server, this?.meta?.viteVersion)

        return hmrConfig && { server: hmrConfig }
      },
      // server should ignore outdir
      configResolved(_config) {
        config = _config
        const { watch = {} } = config.server
        config.server.watch = watch
        watch.ignored = watch.ignored
          ? [...new Set([watch.ignored].flat())]
          : []
        const outDir = isAbsolute(config.build.outDir)
          ? config.build.outDir
          : join(config.root, config.build.outDir, '**/*')
        if (!watch.ignored.includes(outDir)) watch.ignored.push(outDir)
      },
      configureServer(server) {
        if (server.ws.send !== decoratedSend) {
          // decorate server websocket send method
          const { send } = server.ws
          decoratedSend = ((
            payloadOrEvent: HMRPayload | string,
            data?: unknown,
          ) => {
            const payload: HMRPayload =
              typeof payloadOrEvent === 'string'
                ? {
                    type: 'custom',
                    event: payloadOrEvent,
                    data,
                  }
                : payloadOrEvent

            if (payload.type === 'error') {
              send({
                type: 'custom',
                event: 'crx:content-script-payload',
                data: payload,
              })
            } else {
              hmrPayload$.next(payload) // sniff hmr events
            }

            send(payload) // don't interfere with normal hmr
          }) as ViteDevServer['ws']['send']
          server.ws.send = decoratedSend

          subs = new Subscription(() => (subs = new Subscription()))
          subs.add(fileWriterError$.subscribe(send))
          subs.add(
            crxHMRPayload$.subscribe((payload) => {
              // keep subscription alive for file writer side effects,
              // but skip sending HMR payloads when liveReload is disabled
              if (liveReload) {
                send(payload) // send crx hmr and error events
              }
            }),
          )
        }
      },
      closeBundle() {
        subs.unsubscribe()
      },
      // background changes require a full extension reload
      handleHotUpdate({ file, modules, server }) {
        const { root } = server.config

        const changedFilePath = getChangedFilePath(root, file)

        const relFiles = new Set<string>()
        const fsFiles = new Set<string>()
        const virtualModules = new Set<string>()

        for (const m of modules) {
          const relFile = getChangedFilePath(root, m.id)
          if (relFile) {
            relFiles.add(relFile)
          } else if (m.url?.startsWith('/@fs')) {
            fsFiles.add(m.url)
          } else if (
            m.id?.startsWith('\0') ||
            m.url?.startsWith('/@id/__x00__')
          ) {
            // Virtual modules (like UnoCSS's __uno.css) have IDs starting with \0
            // or URLs starting with /@id/__x00__
            // These need to be handled separately for HMR to work correctly
            const virtualId = m.url ?? m.id
            if (virtualId) {
              virtualModules.add(virtualId)
              debug('virtual module detected:', virtualId)
            }
          }
        }

        // Sandbox modules are emitted locally because their requests bypass
        // the extension service worker.
        if (hasSandboxPages) relFiles.forEach((file) => update(file))

        // update local vendor build if change detected from monorepo packages
        fsFiles.forEach((file) => update(file))

        // update virtual modules (like UnoCSS, TailwindCSS virtual CSS)
        virtualModules.forEach((file) => update(file))

        // check if changed file is a background dependency
        if (inputManifestFiles.background.length) {
          const background = prefix('/', inputManifestFiles.background[0])
          if (
            relFiles.has(background) ||
            modules.some(isImporter(join(server.config.root, background)))
          ) {
            if (liveReload) {
              debug('sending runtime reload')
              server.ws.send(crxRuntimeReload)
            } else {
              debug('skipping runtime reload (liveReload disabled)')
            }
          }
        }

        for (const [key, script] of contentScripts)
          if (key === script.id) {
            // Handle synthetic CSS content script entries (virtual modules)
            if (isContentCssId(script.id)) {
              // Check if any of the CSS files associated with this synthetic entry changed
              const cssEntries = getContentCssEntries()
              const entry = cssEntries.find((e) => e.virtualId === script.id)
              if (entry) {
                // Check if any changed file is a CSS file that this entry imports
                const changedCssFiles = [...relFiles].filter((relFile) =>
                  entry.cssFiles.some(
                    (cssFile) =>
                      relFile === prefix('/', cssFile) ||
                      relFile.endsWith(cssFile),
                  ),
                )
                if (changedCssFiles.length > 0) {
                  // Update the CSS module files
                  changedCssFiles.forEach((relFile) => update(relFile))
                  // Also update the synthetic entry to ensure the import chain is refreshed
                  update(script.id)
                  // Also update virtual modules if content script CSS dependencies change
                  virtualModules.forEach((file) => update(file))
                }
              }
            } else {
              // Regular content script - check if changed file is a dependency
              if (
                relFiles.has(script.id) ||
                modules.some(isImporter(join(server.config.root, script.id)))
              ) {
                relFiles.forEach((relFile) => update(relFile))
                // Also update virtual modules if content script dependencies change
                virtualModules.forEach((file) => update(file))
              }
            }

            // For IIFE scripts, check the raw file path since they're not in the
            // module graph. The changed file may be the entry itself or any module
            // inlined into the IIFE bundle (recorded in iifeDependencies, because
            // those imports never enter the dev server module graph).
            // IIFE scripts need a runtime reload after rebuild because Chrome caches
            // the content script files registered via registerContentScripts / executeScript.
            const scriptPath = prefix('/', script.id)
            const iifeDeps = iifeDependencies.get(
              getFileName({ id: script.id, type: 'iife' }),
            )
            const changedIifeDep =
              file != null && iifeDeps?.has(normalize(file.split('?')[0]))
            if (
              script.type === 'iife' &&
              (changedFilePath === scriptPath || changedIifeDep)
            ) {
              debug('IIFE script changed, triggering rebuild: %s', script.id)
              const updatedFiles = update(scriptPath)
              // Wait for the IIFE rebuild (which inlines everything) to complete, then reload.
              Promise.all(updatedFiles.map((f) => f.file)).then(() => {
                if (liveReload) {
                  debug('IIFE rebuild complete, sending runtime reload')
                  server.ws.send(crxRuntimeReload)
                }
              })
            }
          }
      },
    },
    {
      name: 'crx:hmr',
      apply: 'serve',
      enforce: 'post',
      // get final output manifest for handleHotUpdate 👆
      async transformCrxManifest(manifest) {
        hasSandboxPages = Boolean(manifest.sandbox?.pages?.length)
        inputManifestFiles = await manifestFiles(manifest, { cwd: config.root })
        return null
      },
      renderCrxDevScript(code, { id: _id, type }) {
        if (
          type === 'module' &&
          _id !== '/@vite/client' &&
          code.includes('createHotContext')
        ) {
          const id = stripTimestamp(_id)
          const escaped = escapeRegExp(id)
          const regexp = new RegExp(
            `(createHotContext\\(")${escaped}("\\))`,
            'g',
          )
          const fileUrl = prefix('/', getFileName({ id, type }))
          const replaced = code.replace(regexp, `$1${fileUrl}$2`)
          return replaced
        } else {
          return code
        }
      },
    },
  ]
}
