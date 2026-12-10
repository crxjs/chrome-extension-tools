---
'@crxjs/vite-plugin': patch
---

Reload the extension when a module imported by an IIFE content script changes.
IIFE scripts are built in a separate build, so their dependencies are not in the
dev server module graph; previously only editing the entry file triggered a
reload. Their inlined module paths are now tracked and matched in handleHotUpdate.
