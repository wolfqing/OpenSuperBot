import { describe, expect, it } from 'vitest'
import { zhCN } from './zh-CN'
import { en, type MessageKey } from './en'

const BANNED_TERMS: ReadonlyArray<{ term: string; preferred: string }> = [
  { term: '机器人', preferred: '同事' },
  { term: '智能体', preferred: '同事' },
  { term: '操作员', preferred: '你' },
  { term: '容器电脑', preferred: '密封电脑' },
  { term: '沙盒电脑', preferred: '密封电脑' },
  { term: '艾特', preferred: '点名' },
  { term: '线程', preferred: '对话' },
  { term: '会话', preferred: '对话' },
  { term: 'MCP 服务器', preferred: 'MCP 服务' },
  { term: 'MCP服务器', preferred: 'MCP 服务' },
  { term: '供应商', preferred: '服务商' },
  { term: '提供方', preferred: '服务商' },
  { term: '多模态', preferred: '看截图' },
  { term: '上传附件', preferred: '添加文件' },
  { term: '删除附件', preferred: '移除文件' },
  { term: '丢弃', preferred: '驳回 / 放弃' },
]

const ALLOWED_YONGHU_TERMS = ['用户命名空间', '用户名']
const DIGIT_UNIT_NO_SPACE_RE = /(?<![0-9A-Za-z_.-])\d+[秒步条个篇项次位天周月年]/

const CANONICAL_ZH_TERMS: Partial<Record<MessageKey, string>> = {
  'sidebar.section.teammates': '同事',
  'sidebar.wiki': '团队知识库',
  'connectors.tab.mcp': 'MCP 服务',
  'connectors.tab.channels': '通讯渠道',
  'approval.approve': '批准',
  'approval.discard': '驳回',
  'approval.reset': '还原',
}

describe('zh-CN glossary & style invariants', () => {
  it('uses canonical OpenSuperBot Chinese terms and avoids banned literal translations', () => {
    const violations: string[] = []

    for (const [key, value] of Object.entries(zhCN) as [MessageKey, string][]) {
      for (const { term, preferred } of BANNED_TERMS) {
        if (value.includes(term)) {
          violations.push(`${key}: contains banned term "${term}" (use "${preferred}") in "${value}"`)
        }
      }

      // Check standalone "用户" outside approved OS technical compounds
      let sanitized = value
      for (const allowed of ALLOWED_YONGHU_TERMS) {
        sanitized = sanitized.replaceAll(allowed, '')
      }
      if (sanitized.includes('用户')) {
        violations.push(`${key}: contains banned "用户" (use "你") in "${value}"`)
      }

      if (key.startsWith('approval.') && value.includes('重置')) {
        violations.push(`${key}: approval reset must use "还原", not "重置"`)
      }
    }

    expect(violations).toEqual([])
  })

  it('uses Chinese corner quotes 「」 (never ASCII " or curly “”) and spaces between digits and Chinese units', () => {
    const styleViolations: string[] = []

    for (const [key, value] of Object.entries(zhCN)) {
      if (value.includes('"') || value.includes('“') || value.includes('”')) {
        styleViolations.push(`${key}: uses non-「」 quote in "${value}"`)
      }
      const match = DIGIT_UNIT_NO_SPACE_RE.exec(value)
      if (match) {
        styleViolations.push(`${key}: missing space between digit and unit "${match[0]}" in "${value}"`)
      }
    }

    expect(styleViolations).toEqual([])
  })

  it('locks canonical core terminology keys', () => {
    for (const [key, expected] of Object.entries(CANONICAL_ZH_TERMS) as [MessageKey, string][]) {
      expect(zhCN[key]).toBe(expected)
    }
  })

  it('preserves exact placeholder names and multiplicity between en and zh-CN', () => {
    const extractPlaceholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    const mismatches: string[] = []
    for (const key of Object.keys(en) as MessageKey[]) {
      const enPh = extractPlaceholders(en[key])
      const zhPh = extractPlaceholders(zhCN[key])
      if (JSON.stringify(enPh) !== JSON.stringify(zhPh)) {
        mismatches.push(`${key}: en=${JSON.stringify(enPh)} vs zh-CN=${JSON.stringify(zhPh)}`)
      }
    }
    expect(mismatches).toEqual([])
  })
})
