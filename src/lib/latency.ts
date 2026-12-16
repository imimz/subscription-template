import type { ParsedLink } from '@/lib/linkParser'

/**
 * Approximate "ping" from the user's device to a config's server.
 *
 * A browser can't speak VLESS/VMess, so this times an HTTPS request to the server's
 * address: the request fails (wrong certificate or protocol), but how long it takes to
 * fail is the time to connect and finish a TLS handshake, roughly 2-3 round trips.
 * That only works for servers that answer a TLS handshake (TLS/Reality configs);
 * plain TCP servers keep unknown connections open on purpose, so they are skipped.
 */

export type PingResult = { state: 'ok'; ms: number } | { state: 'timeout' }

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

export const isPrivateHost = (host: string) =>
  /^(localhost$|0\.0\.0\.0$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:)/i.test(host)

const usesTls = (link: ParsedLink) => {
  if (link.protocol === 'vmess') {
    try {
      const config = JSON.parse(atob(link.raw.replace('vmess://', '').split('#')[0]))
      return config?.tls === 'tls' || config?.tls === 'reality'
    } catch {
      return false
    }
  }
  if (link.protocol === 'vless' || link.protocol === 'trojan') {
    try {
      const security = new URL(link.raw).searchParams.get('security')?.toLowerCase()
      // Trojan runs over TLS unless the link says otherwise.
      if (!security) return link.protocol === 'trojan'
      return security === 'tls' || security === 'reality' || security === 'xtls'
    } catch {
      return false
    }
  }
  // Shadowsocks has no TLS; Hysteria and WireGuard use UDP, which a browser can't time.
  return false
}

/** Address to time for this config, or null when it can't be measured from a browser. */
export const pingTarget = (link: ParsedLink): string | null => {
  const host = link.server?.replace(/^\[|\]$/g, '')
  const port = Number(link.port || 443)
  if (!host || isPrivateHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null
  if (BLOCKED_PORTS.has(port) || !usesTls(link)) return null
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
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

/** Two tries, keeping the faster one: the first also pays for the DNS lookup. */
export const measurePing = async (target: string): Promise<PingResult> => {
  const results: number[] = []
  for (let i = 0; i < 2; i++) {
    const ms = await probe(target)
    if (ms === null) continue
    if (ms >= MIN_REAL_MS) results.push(ms)
  }
  if (results.length === 0) return { state: 'timeout' }
  return { state: 'ok', ms: Math.round(Math.min(...results)) }
}
