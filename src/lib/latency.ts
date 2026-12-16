import type { ParsedLink } from '@/lib/linkParser'

/**
 * Approximate "ping" from the user's device to a config's server.
 *
 * A browser can't speak VLESS/VMess, so this times an HTTPS request to the server's
 * address. The request always fails, but how long it takes to fail is the time to reach
 * the server:
 * - TLS/Reality servers finish a TLS handshake first (roughly 2-3 round trips).
 * - Plain HTTP-based transports (WebSocket, xhttp, httpupgrade, gRPC, HTTP header) get the
 *   browser's TLS hello instead of a request and reject it right away ("400 Bad Request").
 * - Plain VMess-TCP and Shadowsocks servers keep unknown connections open on purpose, and
 *   Hysteria/WireGuard/KCP/QUIC use UDP, so those can't be measured.
 */

export type PingResult = { state: 'ok'; ms: number } | { state: 'timeout' }

/**
 * exact: the server always answers (TLS/Reality), so no answer means it's unreachable.
 * Otherwise no answer may just mean the server stayed silent, so it isn't shown as down.
 */
export interface PingTarget {
  address: string
  exact: boolean
}

const TIMEOUT_MS = 5000
// A "failure" faster than this didn't reach the network (blocked port, DNS error, ...).
const MIN_REAL_MS = 8

// Ports browsers refuse to connect to (fetch fails instantly, which would read as 0 ms).
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

const HTTP_TRANSPORTS = new Set(['ws', 'httpupgrade', 'xhttp', 'splithttp', 'grpc', 'gun', 'h2', 'http'])
const UDP_TRANSPORTS = new Set(['kcp', 'mkcp', 'quic'])

export const isPrivateHost = (host: string) =>
  /^(localhost$|0\.0\.0\.0$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:)/i.test(host)

interface LinkTransport {
  tls: boolean
  network: string
  headerType: string
}

const readTransport = (link: ParsedLink): LinkTransport | null => {
  try {
    if (link.protocol === 'vmess') {
      const config = JSON.parse(atob(link.raw.replace('vmess://', '').split('#')[0]))
      return {
        tls: config?.tls === 'tls' || config?.tls === 'reality',
        network: String(config?.net || 'tcp').toLowerCase(),
        headerType: String(config?.type || 'none').toLowerCase(),
      }
    }
    if (link.protocol === 'vless' || link.protocol === 'trojan') {
      const params = new URL(link.raw).searchParams
      const security = params.get('security')?.toLowerCase()
      return {
        // Trojan runs over TLS unless the link says otherwise.
        tls: security ? ['tls', 'reality', 'xtls'].includes(security) : link.protocol === 'trojan',
        network: (params.get('type') || 'tcp').toLowerCase(),
        headerType: (params.get('headerType') || 'none').toLowerCase(),
      }
    }
  } catch {
    return null
  }
  // Shadowsocks holds unknown connections open; Hysteria and WireGuard use UDP.
  return null
}

const classify = (link: ParsedLink): boolean | null => {
  const transport = readTransport(link)
  if (!transport || UDP_TRANSPORTS.has(transport.network)) return null
  if (transport.tls) return true
  if (HTTP_TRANSPORTS.has(transport.network) || transport.headerType === 'http') return false
  // Raw TCP without TLS: VLESS/Trojan reject a bad request; VMess keeps it open (anti-probing).
  return link.protocol === 'vmess' ? null : false
}

/** What to time for this config, or null when it can't be measured from a browser. */
export const pingTarget = (link: ParsedLink): PingTarget | null => {
  const host = link.server?.replace(/^\[|\]$/g, '')
  const port = Number(link.port || 443)
  if (!host || isPrivateHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null
  if (BLOCKED_PORTS.has(port)) return null
  const exact = classify(link)
  if (exact === null) return null
  return { address: `${host.includes(':') ? `[${host}]` : host}:${port}`, exact }
}

const probe = async (target: string): Promise<number | null> => {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS)
  const start = performance.now()
  try {
    await fetch(`https://${target}/?ping=${Date.now()}`, {
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    })
  } catch {
    if (controller.signal.aborted) return null
  } finally {
    window.clearTimeout(timer)
  }
  return performance.now() - start
}

// Chromium (Chrome, Edge, Android WebView) retries once, on a new connection, when a server
// answers its TLS hello with plain HTTP, so a non-TLS probe takes two connections there.
const retriesPlainServers = () => typeof navigator !== 'undefined' && 'userAgentData' in navigator

/** Two tries, keeping the faster one: the first also pays for the DNS lookup. */
export const measurePing = async ({ address, exact }: PingTarget): Promise<PingResult> => {
  const results: number[] = []
  for (let i = 0; i < 2; i++) {
    const ms = await probe(address)
    if (ms === null) continue
    if (ms >= MIN_REAL_MS) results.push(ms)
  }
  if (results.length === 0) return { state: 'timeout' }
  const best = Math.min(...results)
  return { state: 'ok', ms: Math.round(!exact && retriesPlainServers() ? best / 2 : best) }
}
