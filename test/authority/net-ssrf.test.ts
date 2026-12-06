import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Authority, cap, classify, isBlockedPrivateHost } from '../../src/authority/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('SSRF1 私有/回环/保留主机名与 IPv4/IPv6/混淆写法一律识别为禁止地址', () => {
  const blocked = [
    'localhost',
    'LOCALHOST.',
    'sub.localhost',
    'printer.local',
    'metadata.google.internal',
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.100',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    // 数值/进制混淆 IPv4
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
    '127.1',
    // IPv6 与 IPv4-mapped IPv6
    '::1',
    '[::1]',
    '::',
    '::ffff:127.0.0.1',
    '[::ffff:169.254.169.254]',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1%eth0',
  ]
  for (const h of blocked) {
    assert.equal(isBlockedPrivateHost(h), true, `应拦住私有/回环地址：${h}`)
  }

  const allowed = [
    'example.com',
    'arxiv.org',
    'html.duckduckgo.com',
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '*',
  ]
  for (const h of allowed) {
    assert.equal(isBlockedPrivateHost(h), false, `不应误拦公网地址：${h}`)
  }
})

test('SSRF2 Authority.decide/guard 同步拒绝私有/回环地址，即使配了白名单或持久 Grant 也绝不放行', () => {
  const t = makeTmp('prts-ssrf-')
  const auth = Authority.open(t.db(), {
    workspaceRoots: [t.dir],
    protectedRoots: [],
    // 故意把 localhost / 127.0.0.1 / *.local 放进白名单，验证硬拦截优先于白名单
    netAllowHosts: ['localhost', '127.0.0.1', '169.254.169.254', '*.local'],
  })
  try {
    auth.issueGrant({ subject: 'model', capability: cap.net('127.0.0.1'), expiresAt: null })
    for (const url of [
      'http://127.0.0.1:8080/v1/models',
      'http://localhost:18080/health',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'http://192.168.1.1/admin',
      'http://router.local/',
    ]) {
      const caps = classify('web_fetch', { url })
      const dec = auth.decide({ sessionId: 's1', callId: `c-${url}`, tool: 'web_fetch', capabilities: caps })
      assert.equal(dec.kind, 'deny', `${url} 必须被硬拒绝`)
      const reason = auth.guard({ sessionId: 's1', callId: `g-${url}`, tool: 'web_fetch', capabilities: caps })
      assert.ok(reason !== undefined && reason.includes('ssrf'), `guard 应返回 ssrf 拒绝理由：${url} -> ${String(reason)}`)
    }
    // 公网域名不受影响（仍按常规 ask 走审批）
    const pubDec = auth.decide({
      sessionId: 's1',
      callId: 'c-pub',
      tool: 'web_fetch',
      capabilities: classify('web_fetch', { url: 'https://example.com/report' }),
    })
    assert.equal(pubDec.kind, 'ask')
  } finally {
    auth.close()
    t.cleanup()
  }
})
