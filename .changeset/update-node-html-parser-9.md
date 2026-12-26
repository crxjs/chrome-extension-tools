---
"@crxjs/vite-plugin": patch
---

Update `node-html-parser` from `^7.1.0` to `^9.0.20`. This moves its `css-select` dependency to v7, which resolves the open `css-what` and `domutils` security advisories for projects that install `@crxjs/vite-plugin`.
