import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'

/**
 * Whether the Host binds only a local loopback interface.
 *
 * Note: `ctx.connection.allowsRemoteAuthorities` can be `true` even on a local
 * desktop Host when Tailscale/LAN `trustedHosts` are configured while
 * `webServer.host` remains `127.0.0.1`, so locality is gated on the bind host.
 */
export function isLocalDeployment(ctx) {
  const webServer = ctx.get?.('webServer')
  if (webServer?.host !== undefined) {
    return isLoopbackHost(webServer.host)
  }
  return true
}
