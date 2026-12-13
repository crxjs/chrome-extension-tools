/**
 * Build the dev server URL for a request to an extension page. A new URL is
 * constructed because assigning `protocol` on a `chrome-extension:` URL is
 * ignored when switching to a special scheme such as `http:`.
 */
export function toDevServerUrl(
  requestUrl: string,
  protocol: string,
  port: string,
): URL {
  const { pathname, search } = new URL(requestUrl)
  return new URL(pathname + search, `${protocol}://localhost:${port}`)
}
