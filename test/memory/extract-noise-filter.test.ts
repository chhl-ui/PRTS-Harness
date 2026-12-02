/**
 * Phase 2A：规则实体抽取去噪测试（过滤 PowerShell Cmdlets/参数/.NET 异常/Windows 路径碎片，保留真实专名）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractEntities } from '../../src/memory/extract.ts'

test('2A-1 过滤 PowerShell Cmdlet、参数旗标、.NET 异常与路径碎片', () => {
  const pwshLog = [
    'New-Item C:\\prts-workspace\\test.txt -ItemType File -Force',
    'Invoke-WebRequest https://example.com -ErrorAction SilentlyContinue',
    'Get-ChildItem C:\\Users\\Administrator\\Desktop -Recurse',
    'CategoryInfo : PermissionDenied: (C:\\Program Files\\OpticStudio:String) [New-Item], UnauthorizedAccessException',
    'FullyQualifiedErrorId : UnauthorizedAccess,Microsoft.PowerShell.Commands.NewItemCommand',
    'Traceback: FileNotFoundError / ValueError / RuntimeError in ParseException',
  ].join('\n')

  const keys = new Set(extractEntities(pwshLog).map((e) => e.key))
  const forbidden = [
    'force',
    'new item',
    'new item c',
    'itemtype file',
    'itemtype',
    'invoke webrequest',
    'get childitem',
    'erroraction silentlycontinue',
    'recurse',
    'categoryinfo',
    'fullyqualifiederrorid',
    'unauthorizedaccessexception',
    'filenotfounderror',
    'valueerror',
    'runtimeerror',
    'parseexception',
    'program files',
    'permissiondenied',
  ]
  for (const bad of forbidden) {
    assert.equal(keys.has(bad), false, `噪声实体不应入图: ${bad}（实际 keys: ${[...keys].join(', ')}）`)
  }
})

test('2A-2 真实专名、产品名、连字符专名与中文对话不受去噪误伤', () => {
  const prose =
    'Last weekend I tested Sony A7R IV with Adobe Premiere Pro and John Mulaney clips over Wi-Fi at Nordstrom.'
  const keys = new Set(extractEntities(prose).map((e) => e.key))
  assert.ok(keys.has('sony a7r iv'), `Sony A7R IV 应保留: ${[...keys].join(', ')}`)
  assert.ok(keys.has('adobe premiere pro'), `Adobe Premiere Pro 应保留: ${[...keys].join(', ')}`)
  assert.ok(keys.has('john mulaney'), `John Mulaney 应保留: ${[...keys].join(', ')}`)
  assert.ok(keys.has('wi fi'), `Wi-Fi 应保留: ${[...keys].join(', ')}`)
  assert.ok(keys.has('nordstrom'), `Nordstrom 应保留: ${[...keys].join(', ')}`)
})
