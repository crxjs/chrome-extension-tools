/**
 * Maps an IIFE content script's output fileName (as produced by getFileName with
 * type 'iife') to the absolute, query-stripped paths of every module inlined into
 * its bundle.
 *
 * IIFE scripts are built in a separate Vite build (see bundleIife), so their
 * imports never enter the dev server module graph. This map is the only record of
 * what a changed source file belongs to, letting handleHotUpdate rebuild and
 * reload the extension when an IIFE dependency — not just its entry — changes.
 */
export const iifeDependencies = new Map<string, Set<string>>()
