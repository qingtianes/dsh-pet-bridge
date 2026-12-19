/**
 * pet-auth 回归测试：覆盖 petTokenFile 留空时回落读取配对上报落盘的 pet-token.json。
 * 纯 Node 运行：node test/pet-auth.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { petToken, petTokenFileInUse, setPetTokenFile, withPetToken } from '../lib/pet-auth.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-bridge-auth-'))
const pairedFile = join(dir, 'pet-token.json')
const explicitFile = join(dir, 'explicit-token.json')
const fixedTime = new Date('2026-12-19T12:00:00Z')

function writeToken(file, token, time = null) {
  writeFileSync(file, JSON.stringify({ token }), 'utf8')
  if (time) utimesSync(file, time, time)
}

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

try {
  test('留空且两侧文件都不存在 → 返回空串且不带头', () => {
    setPetTokenFile('', pairedFile)
    assert.equal(petToken(), '')
    assert.equal(petTokenFileInUse(), '')
    assert.deepEqual(withPetToken({ 'content-type': 'application/json' }), {
      'content-type': 'application/json',
    })
  })

  test('首次配对后生成 pet-token.json → 立即可读且带 x-dsh-pet-token', () => {
    writeToken(pairedFile, 'paired-token-1', fixedTime)
    assert.equal(petToken(), 'paired-token-1')
    assert.equal(petTokenFileInUse(), pairedFile)
    assert.equal(withPetToken({})['x-dsh-pet-token'], 'paired-token-1')
  })

  test('显式配置存在 → 优先读显式文件，即使与配对文件 mtime 相同也不串缓存', () => {
    writeToken(explicitFile, 'explicit-token-1', fixedTime)
    setPetTokenFile(explicitFile, pairedFile)
    assert.equal(petToken(), 'explicit-token-1')
    assert.equal(petTokenFileInUse(), explicitFile)
  })

  test('显式配置指向不存在的文件 → 回落到配对落盘文件', () => {
    setPetTokenFile(join(dir, 'missing.json'), pairedFile)
    assert.equal(petToken(), 'paired-token-1')
    assert.equal(petTokenFileInUse(), pairedFile)
  })

  test('配对文件被覆写且 mtime 变化 → 自动刷新令牌', () => {
    setPetTokenFile('', pairedFile)
    assert.equal(petToken(), 'paired-token-1')
    writeToken(pairedFile, 'paired-token-2', new Date(fixedTime.getTime() + 5000))
    assert.equal(petToken(), 'paired-token-2')
  })

  test('未传 fallbackFile 时保持旧行为（留空返回空串）', () => {
    setPetTokenFile('')
    assert.equal(petToken(), '')
  })

  console.log(`\npet-auth.test.mjs: ${passed}/${passed} passed`)
} finally {
  setPetTokenFile('', '')
  rmSync(dir, { recursive: true, force: true })
}
