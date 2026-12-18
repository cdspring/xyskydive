// Host half of xyskydive — Phase 1 capability probe.
//
// Responsibilities:
//  - expose same-origin JSON endpoints on the DSH webserver
//    (/xyskydive/probe/start | /stop | /state) through the webserver/request hook
//  - hold exactly one probe run in memory; starting again aborts the previous run
//  - resolve provider config from the profile's cordis.patch.yml and the API key
//    through ctx.credentials (the key value is never logged or returned)
//  - run a short list of cheap chat/completions probes and record plain-text log lines

import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'xyskydive'

const PREFIX = '/xyskydive/probe/'
const CLIENT_HEADER = 'x-xyskydive-client'
const REQUEST_TIMEOUT_MS = 30000

/* ------------------------------------------------------------------ */
/* host load marker (diagnostic only)                                  */
/* ------------------------------------------------------------------ */

function markHostLoaded() {
  try {
    appendFileSync(
      join(tmpdir(), 'xyskydive-host.log'),
      `${new Date().toISOString()} pid=${process.pid} [xyskydive] host loaded\n`,
      'utf8',
    )
  } catch {
    // diagnostic only
  }
}

/* ------------------------------------------------------------------ */
/* minimal YAML subset parser (maps, lists, scalars — enough for       */
/* cordis.patch.yml rows)                                              */
/* ------------------------------------------------------------------ */

function stripYamlComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function parseYamlScalar(s) {
  const t = s.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1)
  if (t === '[]') return []
  if (t === '{}') return {}
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  return t
}

export function parseYaml(text) {
  const rows = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = stripYamlComment(raw).replace(/\s+$/, '')
    if (!line.trim()) continue
    const indent = line.match(/^\s*/)[0].length
    rows.push({ indent, content: line.slice(indent) })
  }
  let pos = 0

  function parseMapEntries(mapIndent, obj) {
    while (pos < rows.length) {
      const r = rows[pos]
      if (r.indent !== mapIndent) break
      if (r.content === '-' || r.content.startsWith('- ')) break
      const ci = r.content.indexOf(':')
      if (ci < 0) {
        pos++
        continue
      }
      const k = r.content.slice(0, ci).trim()
      const v = r.content.slice(ci + 1).trim()
      pos++
      if (v === '') obj[k] = pos < rows.length && rows[pos].indent > mapIndent ? parseBlock(rows[pos].indent) : null
      else obj[k] = parseYamlScalar(v)
    }
    return obj
  }

  function parseList(indent) {
    const arr = []
    while (pos < rows.length) {
      const r = rows[pos]
      if (r.indent < indent) break
      if (r.indent > indent) {
        pos++
        continue
      }
      if (!(r.content === '-' || r.content.startsWith('- '))) break
      pos++
      const rest = r.content === '-' ? '' : r.content.slice(1).trim()
      if (rest === '') {
        arr.push(pos < rows.length && rows[pos].indent > indent ? parseBlock(rows[pos].indent) : null)
        continue
      }
      const m = rest.match(/^([^\s:#][^:#]*):(?:\s+(.*))?$/)
      if (m) {
        const obj = {}
        const k = m[1].trim()
        const v = (m[2] ?? '').trim()
        if (v === '') obj[k] = pos < rows.length && rows[pos].indent > indent ? parseBlock(rows[pos].indent) : null
        else obj[k] = parseYamlScalar(v)
        if (pos < rows.length && rows[pos].indent > indent) parseMapEntries(rows[pos].indent, obj)
        arr.push(obj)
      } else {
        arr.push(parseYamlScalar(rest))
      }
    }
    return arr
  }

  function parseBlock(indent) {
    const first = rows[pos]
    if (!first || first.indent < indent) return null
    if (first.content === '-' || first.content.startsWith('- ')) return parseList(first.indent)
    return parseMapEntries(first.indent, {})
  }

  return rows.length ? parseBlock(rows[0].indent) : null
}

/* ------------------------------------------------------------------ */
/* provider discovery from profile patch files                         */
/* ------------------------------------------------------------------ */

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function findProfileDir() {
  const profiles = join(dshHome(), 'profiles')
  if (!existsSync(profiles)) return null
  let names = []
  try {
    names = readdirSync(profiles)
  } catch {
    return null
  }
  for (const n of names) {
    try {
      const pkg = JSON.parse(readFileSync(join(profiles, n, 'package.json'), 'utf8'))
      const bundles = pkg?.dsh?.profile?.bundles
      if (Array.isArray(bundles) && bundles.includes('xyskydive')) return join(profiles, n)
    } catch {
      // ignore unreadable profile
    }
  }
  const fallback = join(profiles, 'desktop')
  return existsSync(fallback) ? fallback : null
}

function collectRows(rows, out) {
  if (!Array.isArray(rows)) return
  for (const r of rows) {
    if (r && typeof r === 'object' && Array.isArray(r.insert)) {
      collectRows(r.insert, out)
      continue
    }
    if (r && typeof r === 'object' && (r.id || r.name)) out.push(r)
  }
}

export function discoverTarget() {
  const home = dshHome()
  const files = []
  const prof = findProfileDir()
  if (prof) files.push(join(prof, 'cordis.patch.yml'))
  files.push(join(home, 'cordis.patch.yml'))

  const rows = []
  for (const f of files) {
    if (!existsSync(f)) continue
    try {
      collectRows(parseYaml(readFileSync(f, 'utf8')), rows)
    } catch {
      // unreadable patch: keep going with the other layers
    }
  }

  let providers = null
  let defaultRow = null
  for (const r of rows) {
    const nm = typeof r.name === 'string' ? r.name : ''
    if ((nm === '@deepseek-ai/dsh-llm-pi-ai' || r.id === 'llm-pi-ai') && r.config && typeof r.config.providers === 'object' && r.config.providers) {
      providers = r.config.providers
    }
    if (r.id === 'agent-default-model' && r.config && typeof r.config === 'object') defaultRow = r.config
  }
  if (!providers) return { error: '未在 profile 的 cordis.patch.yml 中找到 llm-pi-ai 的 providers 配置' }
  const keys = Object.keys(providers)
  if (!keys.length) return { error: 'llm-pi-ai 的 providers 为空' }
  const providerKey = defaultRow && defaultRow.provider && providers[defaultRow.provider] ? defaultRow.provider : keys[0]
  const p = providers[providerKey] || {}
  const models = Array.isArray(p.models)
    ? p.models.map(m => (typeof m === 'string' ? m : m && m.id)).filter(Boolean)
    : []
  const model = (defaultRow && typeof defaultRow.model === 'string' && defaultRow.model) || models[0] || ''
  if (!model) return { error: `provider ${providerKey} 未声明可用的模型 id` }
  return {
    providerKey,
    baseURL: typeof p.baseURL === 'string' ? p.baseURL.replace(/\/+$/, '') : '',
    apiKeyEnv: typeof p.apiKeyEnv === 'string' ? p.apiKeyEnv : '',
    models,
    model,
  }
}

function safeUrl(u) {
  try {
    const x = new URL(u)
    return `${x.protocol}//${x.host}${x.pathname === '/' ? '' : x.pathname}`
  } catch {
    return String(u || '').replace(/\/\/[^/@]+@/, '//')
  }
}

/* ------------------------------------------------------------------ */
/* probe execution                                                     */
/* ------------------------------------------------------------------ */

const RED_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function nowHHMMSS() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function describeError(e) {
  if (!e) return 'unknown error'
  const cause = e.cause && (e.cause.code || e.cause.message)
  return `${e.name || 'Error'}: ${e.message || String(e)}${cause ? ` (${cause})` : ''}`
}

function errText(j, raw) {
  const m = j && j.error && (j.error.message || j.error)
  const s = typeof m === 'string' ? m : JSON.stringify(m ?? null)
  return (s && s !== 'null' ? s : String(raw || '')).slice(0, 400)
}

function findUsage(j) {
  const u = j && j.usage
  return u && typeof u === 'object' ? u : null
}

function cachedTokens(u) {
  if (!u) return undefined
  if (typeof u.prompt_cache_hit_tokens === 'number') return u.prompt_cache_hit_tokens
  if (u.prompt_tokens_details && typeof u.prompt_tokens_details.cached_tokens === 'number') return u.prompt_tokens_details.cached_tokens
  return undefined
}

function createProbeService(ctx) {
  let counter = 0
  let current = null

  function log(run, level, text) {
    run.lines.push(`[${nowHHMMSS()}] [${level}] ${text}`)
  }

  function snapshot() {
    if (!current) return { runId: 0, status: 'idle', lines: [], startedAt: null, endedAt: null }
    return {
      runId: current.id,
      status: current.status,
      lines: current.lines.slice(),
      startedAt: current.startedAt,
      endedAt: current.endedAt,
    }
  }

  function finish(run, status) {
    run.status = status
    run.endedAt = Date.now()
    if (current === run) {
      // keep lines stable
    }
  }

  async function resolveKey(apiKeyEnv) {
    if (!apiKeyEnv) return { value: undefined, source: 'none' }
    try {
      const cred = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
      if (cred && typeof cred.resolve === 'function') {
        const hit = await cred.resolve(apiKeyEnv)
        if (hit && typeof hit.value === 'string' && hit.value.length > 0) {
          return { value: hit.value, source: hit.source || 'credentials' }
        }
      }
    } catch {
      // fall through to environment
    }
    const env = process.env[apiKeyEnv]
    if (typeof env === 'string' && env.length > 0) return { value: env, source: 'env' }
    return { value: undefined, source: 'none' }
  }

  function makeRequester(run) {
    const url = run.baseURL + '/chat/completions'
    return async function request(body, timeoutMs = REQUEST_TIMEOUT_MS) {
      const signals = [run.controller.signal]
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        signals.push(AbortSignal.timeout(timeoutMs))
      }
      const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]
      const started = Date.now()
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${run.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
      const raw = await res.text()
      const ms = Date.now() - started
      let json = null
      try {
        json = JSON.parse(raw)
      } catch {
        // keep raw
      }
      return { ok: res.ok, status: res.status, ms, raw, json }
    }
  }

  async function streamRequest(run, body, timeoutMs = REQUEST_TIMEOUT_MS) {
    const url = run.baseURL + '/chat/completions'
    const signals = [run.controller.signal]
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(timeoutMs))
    }
    const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]
    const started = Date.now()
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${run.apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const raw = await res.text()
      let j = null
      try {
        j = JSON.parse(raw)
      } catch {}
      return { ok: false, status: res.status, raw, json: j, ms: Date.now() - started }
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let firstAt = null
    let chunks = 0
    let usage = null
    let model = ''
    let content = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const obj = JSON.parse(payload)
          chunks++
          if (firstAt === null) firstAt = Date.now()
          if (obj.model) model = obj.model
          const d = obj.choices && obj.choices[0] && obj.choices[0].delta
          if (d && typeof d.content === 'string') content += d.content
          if (obj.usage) usage = obj.usage
        } catch {
          // ignore partial / non-JSON keepalive lines
        }
      }
    }
    return {
      ok: true,
      status: res.status,
      ms: Date.now() - started,
      firstTokenMs: firstAt === null ? null : firstAt - started,
      chunks,
      usage,
      model,
      content,
    }
  }

  async function execute(run) {
    let stepNo = 0
    const step = (title) => log(run, 'STEP', `${++stepNo}. ${title}`)
    try {
      const target = discoverTarget()
      if (target.error) {
        log(run, 'FAIL', target.error)
        finish(run, 'failed')
        return
      }
      log(run, 'INFO', `provider=${target.providerKey} model=${target.model} baseURL=${safeUrl(target.baseURL)}`)
      log(run, 'INFO', `该 provider 声明的模型: ${target.models.join(', ') || '(无)'}`)
      if (!target.baseURL) {
        log(run, 'FAIL', 'provider 未配置 baseURL')
        finish(run, 'failed')
        return
      }
      const keyInfo = await resolveKey(target.apiKeyEnv)
      if (!keyInfo.value) {
        log(run, 'FAIL', `密钥引用 ${target.apiKeyEnv || '(未配置 apiKeyEnv)'} 无法解析；请确认该凭据已配置`)
        finish(run, 'failed')
        return
      }
      log(run, 'INFO', `密钥引用 ${target.apiKeyEnv} 已解析（来源 ${keyInfo.source}，值不记录）`)

      run.baseURL = target.baseURL
      run.apiKey = keyInfo.value
      const request = makeRequester(run)
      const model = target.model
      const prompt = [{ role: 'user', content: 'ping' }]

      // 1. basic connectivity ------------------------------------------------
      step('基础连通性（非流式，max_tokens=8）')
      let r = await request({ model, messages: prompt, max_tokens: 8 })
      if (!r.ok) {
        log(run, 'FAIL', `HTTP ${r.status} ${errText(r.json, r.raw)}`)
        if ([401, 403, 404].includes(r.status) || r.status >= 500) {
          log(run, 'WARN', '关键步骤失败，终止后续探测')
          finish(run, 'failed')
          return
        }
      } else {
        const j = r.json || {}
        const msg = j.choices && j.choices[0] && j.choices[0].message
        log(run, 'PASS', `HTTP ${r.status}，耗时 ${r.ms}ms，返回 model=${j.model ?? '(无)'}`)
        log(run, 'INFO', `usage=${JSON.stringify(findUsage(j))}`)
        log(run, 'INFO', `响应里 cached_tokens 字段=${cachedTokens(findUsage(j)) === undefined ? '未出现' : cachedTokens(findUsage(j))}`)
        if (msg && msg.reasoning_content) log(run, 'WARN', '未要求思考却返回了 reasoning_content')
      }

      // 2. streaming + usage ------------------------------------------------
      step('流式输出（stream:true + stream_options.include_usage，max_tokens=16）')
      try {
        const s = await streamRequest(run, {
          model,
          messages: [{ role: 'user', content: '从 1 数到 5，用逗号分隔' }],
          max_tokens: 16,
          stream: true,
          stream_options: { include_usage: true },
        })
        if (!s.ok) {
          log(run, 'FAIL', `HTTP ${s.status} ${errText(s.json, s.raw)}`)
        } else {
          log(
            run,
            'PASS',
            `收到 ${s.chunks} 个 SSE chunk，首 token ${s.firstTokenMs ?? '?'}ms，总耗时 ${s.ms}ms，内容="${String(s.content).slice(0, 40)}"`,
          )
          log(run, 'INFO', `流内 usage=${JSON.stringify(s.usage)}${s.usage ? '' : '（未收到 usage）'}`)
          if (!s.usage) log(run, 'WARN', '流式响应未带 usage：stream_options.include_usage 可能不支持')
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `流式请求异常: ${describeError(e)}`)
      }

      // 3. thinking disabled ------------------------------------------------
      step('思考开关 thinking:{type:"disabled"}（max_tokens=8）')
      try {
        const t = await request({ model, messages: prompt, max_tokens: 8, thinking: { type: 'disabled' } })
        if (t.ok) {
          const m = t.json && t.json.choices && t.json.choices[0] && t.json.choices[0].message
          log(run, 'PASS', `接受 thinking:{type:"disabled"}；reasoning_content=${m && m.reasoning_content ? '有' : '无'}`)
        } else {
          log(run, 'FAIL', `HTTP ${t.status} ${errText(t.json, t.raw)}`)
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }

      // 4. thinking enabled + reasoning_effort ------------------------------
      step('思考开启 thinking:{type:"enabled"} + reasoning_effort:"low"（max_tokens=48）')
      try {
        const t = await request({
          model,
          messages: [{ role: 'user', content: '1+1 等于几？' }],
          max_tokens: 48,
          thinking: { type: 'enabled' },
          reasoning_effort: 'low',
        })
        if (t.ok) {
          const m = t.json && t.json.choices && t.json.choices[0] && t.json.choices[0].message
          const u = findUsage(t.json)
          log(run, 'PASS', `HTTP ${t.status}，耗时 ${t.ms}ms；reasoning_content=${m && m.reasoning_content ? '有' : '无'}`)
          log(run, 'INFO', `usage=${JSON.stringify(u)}`)
        } else {
          log(run, 'FAIL', `HTTP ${t.status} ${errText(t.json, t.raw)}`)
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }

      // 5. reasoning_effort alone -------------------------------------------
      step('单独传 reasoning_effort:"low"（不带 thinking 字段，max_tokens=16）')
      try {
        const t = await request({ model, messages: prompt, max_tokens: 16, reasoning_effort: 'low' })
        if (t.ok) {
          const m = t.json && t.json.choices && t.json.choices[0] && t.json.choices[0].message
          log(run, 'PASS', `接受顶层 reasoning_effort；reasoning_content=${m && m.reasoning_content ? '有' : '无'}；usage=${JSON.stringify(findUsage(t.json))}`)
        } else {
          log(run, 'FAIL', `HTTP ${t.status} ${errText(t.json, t.raw)}`)
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }

      // 6. image input ------------------------------------------------------
      step('图像输入（1×1 红色 PNG data URL，max_tokens=8）')
      try {
        const t = await request({
          model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '这张图是什么颜色？只回答颜色。' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${RED_PIXEL_PNG}` } },
              ],
            },
          ],
          max_tokens: 8,
        })
        if (t.ok) {
          const m = t.json && t.json.choices && t.json.choices[0] && t.json.choices[0].message
          log(run, 'PASS', `接受 image_url；回答="${String((m && m.content) || '').slice(0, 40)}"`)
        } else {
          log(run, 'FAIL', `HTTP ${t.status} ${errText(t.json, t.raw)}`)
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }

      // 7. context cache ----------------------------------------------------
      step('上下文缓存（同一长前缀连发两次，看 cached_tokens / prompt_cache_hit_tokens）')
      try {
        const filler = 'The quick brown fox jumps over the lazy dog. '.repeat(70)
        const cacheBody = {
          model,
          messages: [
            { role: 'system', content: `以下是固定前缀，请忽略其内容。\n${filler}` },
            { role: 'user', content: '只回复 OK' },
          ],
          max_tokens: 4,
        }
        const a = await request(cacheBody)
        if (!a.ok) {
          log(run, 'FAIL', `第一次 HTTP ${a.status} ${errText(a.json, a.raw)}`)
        } else {
          const ua = findUsage(a.json)
          log(run, 'INFO', `第一次 prompt_tokens=${ua && ua.prompt_tokens} cached_tokens=${cachedTokens(ua) ?? '未出现'}`)
          const b = await request(cacheBody)
          if (!b.ok) {
            log(run, 'FAIL', `第二次 HTTP ${b.status} ${errText(b.json, b.raw)}`)
          } else {
            const ub = findUsage(b.json)
            const hit = cachedTokens(ub)
            log(run, 'INFO', `第二次 prompt_tokens=${ub && ub.prompt_tokens} cached_tokens=${hit ?? '未出现'}；usage=${JSON.stringify(ub)}`)
            if (typeof hit === 'number' && hit > 0) log(run, 'PASS', `缓存命中：第二次 cached_tokens=${hit}`)
            else log(run, 'WARN', '第二次未见缓存命中计数（可能该路由不透传缓存字段，或前缀未达最小缓存长度）')
          }
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }

      // 8. logprobs ---------------------------------------------------------
      step('logprobs:true + top_logprobs:2（max_tokens=4）')
      try {
        const t = await request({ model, messages: prompt, max_tokens: 4, logprobs: true, top_logprobs: 2 })
        if (t.ok) {
          const lp = t.json && t.json.choices && t.json.choices[0] && t.json.choices[0].logprobs
          log(run, lp ? 'PASS' : 'WARN', lp ? '返回了 logprobs' : 'HTTP 200 但响应中没有 logprobs 字段')
        } else {
          log(run, 'FAIL', `HTTP ${t.status} ${errText(t.json, t.raw)}`)
        }
      } catch (e) {
        if (run.controller.signal.aborted) throw e
        log(run, 'FAIL', `请求异常: ${describeError(e)}`)
      }
    } catch (e) {
      if (run.stopRequested || run.controller.signal.aborted) {
        log(run, 'WARN', `已停止：用户点击了「停止探测」（在第 ${stepNo || 1} 步中断）`)
        finish(run, 'stopped')
        return
      }
      log(run, 'FAIL', `探测异常: ${describeError(e)}`)
      finish(run, 'failed')
      return
    }

    if (run.stopRequested || run.controller.signal.aborted) {
      log(run, 'WARN', `已停止：用户点击了「停止探测」（在第 ${stepNo} 步中断）`)
      finish(run, 'stopped')
      return
    }

    log(run, 'INFO', '计费：兼容接口不返回单价，这里只能统计 usage tokens，成本需按供应商账单换算')
    log(run, 'DONE', `探测完成，共 ${stepNo} 步，耗时 ${Date.now() - run.startedAt}ms`)
    finish(run, 'done')
  }

  function start() {
    const previous = current
    if (previous && (previous.status === 'running' || previous.status === 'stopping')) {
      previous.stopRequested = true
      previous.abortedByRestart = true
      try {
        previous.controller.abort()
      } catch {}
    }
    counter++
    const run = {
      id: counter,
      status: 'running',
      lines: [],
      stopRequested: false,
      startedAt: Date.now(),
      endedAt: null,
      controller: new AbortController(),
      baseURL: '',
      apiKey: '',
    }
    current = run
    log(run, 'INFO', `开始探测 #${run.id}${previous ? '（上一轮如仍在运行已中止）' : ''}`)
    // Run detached; errors are captured inside execute()
    execute(run).catch(e => {
      log(run, 'FAIL', `未捕获异常: ${describeError(e)}`)
      finish(run, 'failed')
    })
    return run
  }

  function stop() {
    if (!current || current.status !== 'running') {
      return { stopped: false, message: '当前没有进行中的探测', status: current ? current.status : 'idle' }
    }
    current.stopRequested = true
    current.status = 'stopping'
    try {
      current.controller.abort()
    } catch {}
    return { stopped: true, message: '已请求停止探测', status: 'stopping' }
  }

  function sendJson(response, status, obj) {
    const body = JSON.stringify(obj)
    response.statusCode = status
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(body)
  }

  async function handle(request, response, next) {
    let url
    try {
      url = new URL(request.url ?? '/', 'http://dsh.invalid')
    } catch {
      await next()
      return
    }
    if (!url.pathname.startsWith(PREFIX)) {
      await next()
      return
    }
    const action = url.pathname.slice(PREFIX.length).replace(/\/+$/, '')
    if (request.headers[CLIENT_HEADER] !== '1') {
      sendJson(response, 403, { error: `missing ${CLIENT_HEADER} header` })
      return
    }
    try {
      if (request.method === 'POST' && action === 'start') {
        const run = start()
        sendJson(response, 200, { ok: true, runId: run.id, status: run.status })
        return
      }
      if (request.method === 'POST' && action === 'stop') {
        sendJson(response, 200, stop())
        return
      }
      if (request.method === 'GET' && action === 'state') {
        sendJson(response, 200, snapshot())
        return
      }
      sendJson(response, 404, { error: 'unknown xyskydive probe action' })
    } catch (e) {
      sendJson(response, 500, { error: describeError(e) })
    }
  }

  return { handle }
}

/* ------------------------------------------------------------------ */
/* Phase 2: observation window — staged timing and estimated cost      */
/* ------------------------------------------------------------------ */

const OFFICIAL_RATES = {
  flash: { hit: 0.003, miss: 0.15, out: 0.6, label: 'deepseek-flash' },
  pro: { hit: 0.022, miss: 0.66, out: 1.98, label: 'deepseek-v4-pro' },
}

function utcIsPeak(ms) {
  const d = new Date(ms)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  const h = d.getUTCHours()
  return (h >= 1 && h < 4) || (h >= 6 && h < 10)
}

function rateFor(model, override) {
  if (override && typeof override.inputPerM === 'number') {
    return {
      hit: typeof override.cacheReadPerM === 'number' ? override.cacheReadPerM : 0,
      miss: override.inputPerM,
      out: typeof override.outputPerM === 'number' ? override.outputPerM : 0,
      label: 'custom',
      custom: true,
    }
  }
  return /pro/i.test(String(model || '')) ? OFFICIAL_RATES.pro : OFFICIAL_RATES.flash
}

function estimateCost(model, usage, atMs, override) {
  if (!usage) return null
  const r = rateFor(model, override)
  // DSH's parseChunkUsage already splits provider prompt_tokens into
  // inputTokens (uncached), cacheReadTokens and cacheWriteTokens, so
  // inputTokens is the cache-miss part and the three are additive.
  const uncached = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
  const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0
  const miss = uncached + cacheWrite
  const peak = !r.custom && utcIsPeak(atMs)
  const mult = peak ? 2 : 1
  return {
    cost: ((miss * r.miss + cacheRead * r.hit + output * r.out) / 1e6) * mult,
    peak,
    rateLabel: r.label,
    custom: !!r.custom,
  }
}

function createObserveService(ctx, config) {
  const override = config && config.price && typeof config.price === 'object' ? config.price : null
  const LINE_LIMIT = 600
  let windowId = 0
  const state = { open: false, openedAt: 0, endedAt: 0, lines: [], llm: [], tools: [], cua: [], overflow: 0, pendingLlm: 0, pendingTools: 0 }

  function log(level, text) {
    if (state.lines.length < LINE_LIMIT) state.lines.push(`[${nowHHMMSS()}] [${level}] ${text}`)
    else state.overflow++
  }

  function recordLlm(rec) {
    if (rec.windowId !== windowId) return
    state.llm.push(rec)
    const u = rec.usage
    const tokens = u
      ? `in=${u.inputTokens ?? '?'} out=${u.outputTokens ?? '?'}` +
        (typeof u.cacheReadTokens === 'number' ? ` cache=${u.cacheReadTokens}` : '') +
        (typeof u.reasoningTokens === 'number' ? ` reasoning=${u.reasoningTokens}` : '')
      : 'usage 未回传'
    const costTxt = rec.cost ? ` 估算 $${rec.cost.cost.toFixed(5)}${rec.cost.peak ? '(峰时×2)' : ''}` : ''
    const label = rec.aux ? `辅助调用 purpose=${rec.purpose || '?'}` : `#${state.llm.filter(x => !x.aux).length}`
    const late = state.open ? '' : ' [关闭后补记]'
    log(
      rec.error ? 'WARN' : 'LLM',
      `${rec.model} ${label} 耗时 ${rec.ms}ms（首 token ${rec.ttft == null ? '—' : rec.ttft + 'ms'}） ${tokens}${costTxt}${rec.error ? ' 错误: ' + rec.error : ''}${late}`,
    )
  }

  function streamHook(options, next) {
    if (!state.open) return next()
    const wid = windowId
    const startedAt = Date.now()
    state.pendingLlm++
    const inner = next()
    return (async function* () {
      let firstAt = null
      let usage = null
      let error = null
      try {
        for await (const chunk of inner) {
          if (chunk && chunk.type === 'usage' && chunk.usage) usage = chunk.usage
          if (firstAt === null && chunk && chunk.type !== 'usage') firstAt = Date.now()
          yield chunk
        }
      } catch (e) {
        error = describeError(e)
        throw e
      } finally {
        if (wid === windowId) state.pendingLlm = Math.max(0, state.pendingLlm - 1)
        const endedAt = Date.now()
        const cost = estimateCost(options && options.model, usage, endedAt, override)
        recordLlm({
          windowId: wid,
          start: startedAt,
          end: endedAt,
          ms: endedAt - startedAt,
          ttft: firstAt === null ? null : firstAt - startedAt,
          model: (options && options.model) || '?',
          provider: (options && options.provider) || '',
          purpose: options && options.purpose,
          aux: !!(options && options.purpose),
          usage,
          cost,
          error,
        })
      }
    })()
  }

  async function toolHook(exec, next) {
    if (!state.open) return next()
    const wid = windowId
    const startedAt = Date.now()
    state.pendingTools++
    let isError = false
    try {
      const result = await next()
      isError = !!(result && result.isError)
      return result
    } catch (e) {
      isError = true
      throw e
    } finally {
      if (wid === windowId) {
        state.pendingTools = Math.max(0, state.pendingTools - 1)
        const endedAt = Date.now()
        const ms = endedAt - startedAt
        const name = (exec && exec.name) || 'unknown'
        state.tools.push({ name, ms, isError, start: startedAt, end: endedAt })
        log(isError ? 'WARN' : 'TOOL', `${name} 耗时 ${ms}ms${isError ? ' [失败]' : ''}`)
      }
    }
  }

  function cuaHook(event) {
    if (!state.open || !event) return
    const wid = windowId
    const startedAt = Date.now()
    const method = String(event.method || 'unknown')
    const appName = event.target && (event.target.appName || event.target.appId)
    const finish = failed => {
      if (wid !== windowId) return
      const endedAt = Date.now()
      const ms = endedAt - startedAt
      state.cua.push({ method, ms, failed, start: startedAt, end: endedAt })
      log(failed ? 'WARN' : 'CUA', `${method}${appName ? ' @' + appName : ''} 耗时 ${ms}ms${failed ? ' [失败]' : ''}`)
    }
    try {
      Promise.resolve(event.finished).then(() => finish(false), () => finish(true))
    } catch {
      finish(true)
    }
  }

  // Wall-clock length of the union of [start, end] intervals. Overlapping or
  // nested spans are counted once, so nested tool calls (cua_run_code → cua)
  // can never push stage percentages past 100%.
  function unionMs(intervals) {
    const list = intervals
      .filter(x => Array.isArray(x) && x.length === 2 && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > x[0])
      .sort((a, b) => a[0] - b[0])
    let total = 0
    let curStart = null
    let curEnd = null
    for (const pair of list) {
      const s = pair[0]
      const e = pair[1]
      if (curStart === null) {
        curStart = s
        curEnd = e
        continue
      }
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e
        continue
      }
      total += curEnd - curStart
      curStart = s
      curEnd = e
    }
    if (curStart !== null) total += curEnd - curStart
    return total
  }

  function isNestedTool(t, all) {
    for (const o of all) {
      if (o === t) continue
      if (o.start <= t.start && o.end >= t.end && (o.start < t.start || o.end > t.end)) return true
    }
    return false
  }

  function groupTools(list) {
    const byName = new Map()
    for (const t of list) {
      const e = byName.get(t.name) || { name: t.name, count: 0, ms: 0, errors: 0 }
      e.count++
      e.ms += t.ms
      if (t.isError) e.errors++
      byName.set(t.name, e)
    }
    return Array.from(byName.values())
  }

  function buildReport() {
    const end = state.endedAt || Date.now()
    const windowMs = Math.max(0, end - state.openedAt)
    const main = state.llm.filter(x => !x.aux)
    const aux = state.llm.filter(x => x.aux)
    const sum = (arr, pick) => arr.reduce((n, x) => n + (pick(x) || 0), 0)
    const nestedFlag = new Map(state.tools.map(t => [t, isNestedTool(t, state.tools)]))
    const topTools = state.tools.filter(t => !nestedFlag.get(t))
    const nestedTools = state.tools.filter(t => nestedFlag.get(t))
    const llmMs = unionMs(main.map(x => [x.start, x.end]))
    const toolMs = unionMs(topTools.map(x => [x.start, x.end]))
    const auxMs = unionMs(aux.map(x => [x.start, x.end]))
    const cuaMs = unionMs(state.cua.map(x => [x.start, x.end]))
    const busyIntervals = main.concat(topTools).map(x => [x.start, x.end])
    const busyMs = unionMs(busyIntervals)
    const latestEnd = busyIntervals.reduce((m, x) => (Number.isFinite(x[1]) && x[1] > m ? x[1] : m), state.openedAt)
    // Calls that started inside the window but finished after stop extend the
    // timeline past endedAt; measure shares against that horizon so the
    // stage percentages still add up to 100%.
    const horizonMs = Math.max(windowMs, latestEnd - state.openedAt)
    const overrunMs = state.endedAt ? Math.max(0, latestEnd - state.endedAt) : 0
    const idleMs = Math.max(0, horizonMs - busyMs)
    const pct = ms => (horizonMs > 0 ? Math.min(100, Math.round((ms / horizonMs) * 1000) / 10) : 0)
    const uncachedInputTokens = sum(main, x => x.usage && x.usage.inputTokens)
    const cacheReadTokens = sum(main, x => x.usage && x.usage.cacheReadTokens)
    const cacheWriteTokens = sum(main, x => x.usage && x.usage.cacheWriteTokens)
    const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
    const outputTokens = sum(main, x => x.usage && x.usage.outputTokens)
    const costUsd = sum(main, x => x.cost && x.cost.cost)
    const auxCostUsd = sum(aux, x => x.cost && x.cost.cost)
    return {
      open: state.open,
      openedAt: state.openedAt,
      endedAt: state.endedAt || null,
      windowMs,
      horizonMs,
      overrunMs,
      models: Array.from(new Set(main.map(x => x.model))),
      rows: [
        {
          key: 'llm',
          label: 'LLM 推理',
          count: main.length,
          ms: llmMs,
          pct: pct(llmMs),
          inputTokens,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          costUsd,
        },
        {
          key: 'tools',
          label: '工具执行',
          count: topTools.length,
          ms: toolMs,
          pct: pct(toolMs),
          tools: groupTools(topTools),
          nested: groupTools(nestedTools),
        },
        { key: 'cua', label: 'CUA 原生操作', count: state.cua.length, ms: cuaMs, pct: pct(cuaMs), note: '发生在工具执行内部，不重复计入合计' },
        { key: 'idle', label: '等待/其他', count: 0, ms: idleMs, pct: pct(idleMs) },
      ],
      totals: { count: main.length + topTools.length, ms: windowMs, inputTokens, outputTokens, costUsd },
      aux: { count: aux.length, ms: auxMs, costUsd: auxCostUsd },
      pricing: {
        label: override
          ? '自定义单价（profile 中 xyskydive 行 config.price，美元 / 1M tokens）'
          : '按 DeepSeek 官方标价估算：deepseek-flash 每 1M cache hit $0.003 / cache miss $0.15 / output $0.60；deepseek-v4-pro $0.022 / $0.66 / $1.98；工作日 UTC 01–04、06–10 峰时 ×2',
        assumption:
          'DSH 已把 prompt_tokens 拆成未命中缓存的 inputTokens 与 cacheReadTokens/cacheWriteTokens；估算时 inputTokens 与 cacheWriteTokens 按 cache miss 价、cacheReadTokens 按 cache hit 价、outputTokens 按输出价；未扣中国法定节假日；非 v4-pro 模型按 flash 价；实际以路由账单为准',
      },
    }
  }

  function snapshot() {
    return {
      open: state.open,
      startedAt: state.openedAt || null,
      endedAt: state.endedAt || null,
      pending: state.pendingLlm + state.pendingTools,
      pendingLlm: state.pendingLlm,
      pendingTools: state.pendingTools,
      lines: state.lines.slice(),
      overflow: state.overflow,
      report: state.openedAt ? buildReport() : null,
    }
  }

  function start() {
    windowId++
    state.open = true
    state.openedAt = Date.now()
    state.endedAt = 0
    state.lines = []
    state.llm = []
    state.tools = []
    state.cua = []
    state.overflow = 0
    state.pendingLlm = 0
    state.pendingTools = 0
    log('INFO', `观测已打开 #${windowId}：开始记录 LLM / 工具 / CUA 调用，关闭时产出分阶段耗时与成本表`)
    return { ok: true, windowId, open: true, startedAt: state.openedAt }
  }

  function stop() {
    if (!state.open) {
      return { open: false, stopped: false, message: '观测当前未打开', pending: state.pendingLlm + state.pendingTools, report: state.openedAt ? buildReport() : null }
    }
    state.open = false
    state.endedAt = Date.now()
    log('INFO', '观测已关闭：分阶段耗时与成本表已生成（若仍有进行中的调用，结束后会补记并标记 [关闭后补记]）')
    return {
      open: false,
      stopped: true,
      message: '观测已关闭',
      endedAt: state.endedAt,
      pending: state.pendingLlm + state.pendingTools,
      report: buildReport(),
    }
  }

  function sendJson(response, status, obj) {
    const body = JSON.stringify(obj)
    response.statusCode = status
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(body)
  }

  const OBS_PREFIX = '/xyskydive/observe/'

  async function handle(request, response, next) {
    let url
    try {
      url = new URL(request.url ?? '/', 'http://dsh.invalid')
    } catch {
      await next()
      return
    }
    if (!url.pathname.startsWith(OBS_PREFIX)) {
      await next()
      return
    }
    if (request.headers[CLIENT_HEADER] !== '1') {
      sendJson(response, 403, { error: `missing ${CLIENT_HEADER} header` })
      return
    }
    const action = url.pathname.slice(OBS_PREFIX.length).replace(/\/+$/, '')
    try {
      if (request.method === 'POST' && action === 'start') {
        sendJson(response, 200, start())
        return
      }
      if (request.method === 'POST' && action === 'stop') {
        sendJson(response, 200, stop())
        return
      }
      if (request.method === 'GET' && action === 'state') {
        sendJson(response, 200, snapshot())
        return
      }
      sendJson(response, 404, { error: 'unknown xyskydive observe action' })
    } catch (e) {
      sendJson(response, 500, { error: describeError(e) })
    }
  }

  return { streamHook, toolHook, cuaHook, handle }
}

export function apply(ctx, config) {
  markHostLoaded()
  const probe = createProbeService(ctx)
  const observe = createObserveService(ctx, config)
  ctx.on('llm/stream', (options, next) => observe.streamHook(options, next))
  ctx.on('tools/execute', (exec, next) => observe.toolHook(exec, next))
  ctx.on('cua/operation-submit', event => observe.cuaHook(event))
  ctx.on('webserver/request', (request, response, next) => probe.handle(request, response, () => observe.handle(request, response, next)))
}
