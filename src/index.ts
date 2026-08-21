/**
 * @dsh-external/dsh-fetch-url — fetch_url 工具（宿主进程内联网）。
 * 背景：执行沙箱（pwsh/子进程）TLS 凭据被禁用无法出网，但宿主 Node 进程有网，
 * 因此把网页抓取做成工具在宿主内执行，给 agent 提供可靠的联网能力。
 * 规范：资源注册挂 ctx.effect（热重载/卸载自动清理）。
 */
import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from 'schemastery'

export const name = "@dsh-external/dsh-fetch-url"
export const inject = ['tools']

export const Config = z.object({})

const UA = 'Mozilla/5.0 (compatible; dsh-fetch-url/0.0.1)'

const ENT: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  middot: '·', bull: '•', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', deg: '°', times: '×', divide: '÷', plusmn: '±',
  euro: '€', pound: '£', yen: '¥',
}

function safeFromCode(c: number): string {
  if (!Number.isInteger(c) || c === 0 || (c >= 0xd800 && c <= 0xdfff) || c > 0x10ffff) return '\uFFFD'
  try { return String.fromCodePoint(c) } catch { return '\uFFFD' }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => safeFromCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => safeFromCode(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, k: string) => ENT[k.toLowerCase()] ?? m)
}

function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : ''
  let s = html
    .replace(/<head[\s\S]*?<\/head>/i, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/tr|\/li|\/p|\/div|\/h[1-6]|\/section|\/article|\/header|\/footer|\/td|\/th)[^>]*>/gi, '\n')
    .replace(/<(p|div|li|tr|h[1-6]|section|article|header|footer|table|td|th|blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  s = s.replace(/[ \t\u00a0]+/g, ' ').replace(/\n[ \n]*\n+/g, '\n').trim()
  return { title, text: s }
}

async function fetchPage(args: { url: string; maxChars?: number; raw?: boolean }): Promise<string> {
  const maxChars = args.maxChars ?? 30000
  const raw = args.raw ?? false
  let parsed: URL
  try {
    parsed = new URL(args.url)
  } catch {
    return `[fetch_url] 非法 URL: ${args.url}`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `[fetch_url] 仅支持 http/https，收到协议: ${parsed.protocol}`
  }

  let res: Response
  try {
    res = await fetch(args.url, {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    })
  } catch (e) {
    return `[fetch_url] 请求失败: ${e instanceof Error ? e.message : String(e)}`
  }

  const ct = (res.headers.get('content-type') ?? '').toLowerCase()
  const declaredLen = res.headers.get('content-length')
  const header = [
    `状态: ${res.status} ${res.statusText}`,
    `最终URL: ${res.url}`,
    `类型: ${ct || '(未声明)'}`,
  ]
  if (declaredLen) header.push(`长度: ${declaredLen} bytes`)

  const isText = !ct || /text|json|html|xml|javascript|x-www-form/.test(ct)
  if (!isText) {
    return header.join('\n') + '\n[fetch_url] 二进制内容（如图片/压缩包），不返回正文'
  }

  const body = await res.text()
  let out: string

  if (/json/i.test(ct) || (!/html|xml/i.test(ct) && body.trimStart().startsWith('{'))) {
    try {
      out = JSON.stringify(JSON.parse(body), null, 2)
    } catch {
      out = body
    }
    return header.join('\n') + `\n----\n${truncate(out, maxChars)}`
  }

  if (raw) {
    out = body
    return header.join('\n') + `\n----\n${truncate(out, maxChars)}`
  }

  const { title, text } = htmlToText(body)
  header.push(`标题: ${title || '(无)'}`)
  header.push(`正文长度: ${text.length} 字符`)
  return header.join('\n') + `\n----\n${truncate(text, maxChars)}`
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + `\n\n…[已截断，原长 ${s.length} 字符]`
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'fetch_url',
    description: '抓取任意 http/https 网页或 API，返回标题与纯文本正文（宿主进程内联网，可访问外网）',
    parameters: {
      url: { type: 'string', required: true, description: '目标 URL' },
      maxChars: { type: 'number', description: '正文截断上限，默认 30000' },
      raw: { type: 'boolean', description: 'true=返回原始文本（HTML/JSON 不做提取），默认 false' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    async execute(args: { url: string; maxChars?: number; raw?: boolean }) {
      return fetchPage(args)
    },
  })), '@dsh-external/dsh-fetch-url: fetch_url tool')
}
