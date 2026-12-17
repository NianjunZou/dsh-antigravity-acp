import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'

/** Whether the Host binds only a local loopback interface (or has no remote authority). */
export function isLocalDeployment(ctx) {
  const connection = ctx.get?.('connection')
  if (connection && typeof connection.allowsRemoteAuthorities === 'boolean') {
    if (connection.allowsRemoteAuthorities) return false
  }
  const webServer = ctx.get?.('webServer')
  return webServer === undefined || isLoopbackHost(webServer.host)
}
