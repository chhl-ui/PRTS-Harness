/**
 * K2b SSRF 私有/回环/保留地址硬拦截（纯函数，无网络 I/O）。
 *
 * 为什么不能依赖上游 fetch provider 的 URL 校验：`@deepseek-ai/dsh-web-fetch-http`
 * 只拦非 http/https、URL 内嵌凭据与超长 URL，不拦 `127.0.0.1` / `localhost` /
 * `169.254.169.254` / RFC1918。本模块在 `Authority.evalCap('net')` 最前执行，
 * 命中即同步 `deny`（不可被 `PRTS_NET_ALLOW` 或 grant 绕过），防止模型通过
 * `web_fetch` 探测本机 Strata/Ollama/桌面服务或内网元数据端点。
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata.google.internal',
  'metadata.goog',
])

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
] as const

/** 去掉外层方括号、末尾根点并转小写。 */
function normalizeHost(raw: string): string {
  let h = raw.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  const zoneIdx = h.indexOf('%')
  if (zoneIdx >= 0) {
    h = h.slice(0, zoneIdx)
  }
  while (h.endsWith('.')) {
    h = h.slice(0, -1)
  }
  return h
}

/** 解析单个 IPv4 数值段（支持十进制、0x 十六进制、0 前导八进制，用于识别混淆写法）。 */
function parseIpv4Part(part: string): number | undefined {
  if (part === '') return undefined
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = Number.parseInt(part.slice(2), 16)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = Number.parseInt(part, 8)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  if (/^\d+$/.test(part)) {
    const n = Number.parseInt(part, 10)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  return undefined
}

/**
 * 尽力将标准或混淆 IPv4 字面量（如 `127.0.0.1`、`2130706433`、`0x7f000001`、`127.1`）
 * 解析为四个 0..255 字节；非 IPv4 字面量返回 undefined。
 */
function parseIpv4Bytes(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4) return undefined
  const nums: number[] = []
  for (const p of parts) {
    const n = parseIpv4Part(p)
    if (n === undefined) return undefined
    nums.push(n)
  }
  if (nums.length === 1) {
    const v = nums[0]!
    if (v > 0xffffffff) return undefined
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number]
    if (a > 0xff || b > 0xffffff) return undefined
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff]
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number]
    if (a > 0xff || b > 0xff || c > 0xffff) return undefined
    return [a, b, (c >>> 8) & 0xff, c & 0xff]
  }
  const [a, b, c, d] = nums as [number, number, number, number]
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return undefined
  return [a, b, c, d]
}

function isBlockedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8 (this network)
  if (a === 10) return true // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false
}

/** 展开 IPv6 为 8 个 16-bit 整数；不合法返回 undefined。 */
function parseIpv6Groups(host: string): number[] | undefined {
  if (!host.includes(':')) return undefined
  // 支持 ::ffff:127.0.0.1 形式的 IPv4 映射后缀
  let normalized = host
  const lastColon = host.lastIndexOf(':')
  const tail = host.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIpv4Bytes(tail)
    if (v4 === undefined) return undefined
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    normalized = `${host.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (s: string): number[] | undefined => {
    if (s === '') return []
    const segs = s.split(':')
    const out: number[] = []
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/i.test(seg)) return undefined
      out.push(Number.parseInt(seg, 16))
    }
    return out
  }
  const left = parseSide(halves[0]!)
  if (left === undefined) return undefined
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined
  }
  const right = parseSide(halves[1]!)
  if (right === undefined) return undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isBlockedIpv6(groups: number[]): boolean {
  const allZero = groups.every((g) => g === 0)
  if (allZero) return true // :: (unspecified)
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
  if (isLoopback) return true // ::1
  // ::ffff:0:0/96 (IPv4-mapped) 或 ::/96 (IPv4-compatible)
  const firstFiveZero = groups.slice(0, 5).every((g) => g === 0)
  if (firstFiveZero && (groups[5] === 0xffff || groups[5] === 0)) {
    const hi = groups[6]!
    const lo = groups[7]!
    const v4: [number, number, number, number] = [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff]
    if (isBlockedIpv4(v4)) return true
  }
  const first = groups[0]!
  if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 (ULA)
  if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 (link-local)
  if ((first & 0xff00) === 0xff00) return true // ff00::/8 (multicast)
  return false
}

/** 判断主机名/IP 是否落入禁止出站访问的本机/私有/保留地址段。 */
export function isBlockedPrivateHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost)
  if (host === '' || host === '*') return false
  if (BLOCKED_HOSTNAMES.has(host)) return true
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true
  const v4 = parseIpv4Bytes(host)
  if (v4 !== undefined) return isBlockedIpv4(v4)
  const v6 = parseIpv6Groups(host)
  if (v6 !== undefined) return isBlockedIpv6(v6)
  return false
}

/** 命中私有/回环地址时返回拒绝理由串；否则返回 undefined。 */
export function blockedPrivateHostReason(rawHost: string): string | undefined {
  if (!isBlockedPrivateHost(rawHost)) return undefined
  return `ssrf guard denied private/loopback host: ${rawHost}`
}
