import { message } from './dep'

const root =
  document.querySelector<HTMLDivElement>('#crx-iife-dep-hmr') ??
  document.createElement('div')

root.id = 'crx-iife-dep-hmr'
if (!root.parentElement) document.body.append(root)

root.textContent = message
