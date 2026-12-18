#!/usr/bin/env bun
/**
 * VisionClaude Channel + CHICA Central Bridge (v2.99 · R14)
 *
 * Bridges iOS / Meta Ray-Ban / Web PWA (camera + voice + text) into CHICA Central (:8125 / erp-turn)
 * and MCP sessions, with:
 *  - Accurate magic-byte MIME detection (image/png, image/jpeg, image/webp, image/gif);
 *  - Strict correlation ID (`reply_to === requestId`) so clients discard alien replies;
 *  - Graceful TTS degradation (ElevenLabs when configured; non-blocking text delivery + explicit notice when unavailable);
 *  - Headless standalone daemon mode (`VISIONCLAUDE_STANDALONE_DAEMON=1`) that survives closed IDEs and never pops open unsolicited browser tabs.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { join, extname } from 'path'
import type { ServerWebSocket } from 'bun'

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = Number(process.env.VISIONCLAUDE_PORT ?? 18790)
const STATE_DIR = join(homedir(), '.claude', 'channels', 'visionclaude')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const OUTBOX_DIR = join(STATE_DIR, 'outbox')
const ENV_FILE = join(STATE_DIR, '.env')

try {
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim()
  }
} catch {}

let ELEVENLABS_KEY = process.env.ELEVENLABS_API_KEY ?? ''
const ELEVENLABS_VOICE = process.env.ELEVENLABS_VOICE_ID ?? 'XB0fDUnXU5powFXDhCwa'
const ELEVENLABS_MODEL = 'eleven_flash_v2_5'

export function sniffImageMimeAndExtFromBytes(buf: Buffer, fallbackName = ''): { mime: string; ext: string } {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' }
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return { mime: 'image/gif', ext: '.gif' }
  }
  const low = fallbackName.toLowerCase()
  if (low.endsWith('.png')) return { mime: 'image/png', ext: '.png' }
  if (low.endsWith('.webp')) return { mime: 'image/webp', ext: '.webp' }
  if (low.endsWith('.gif')) return { mime: 'image/gif', ext: '.gif' }
  return { mime: 'image/jpeg', ext: '.jpg' }
}

// ── Auth ──────────────────────────────────────────────────────────────────
function loadOrCreateToken(): string {
  const tokenFile = join(STATE_DIR, '.channel-token')
  try {
    const existing = readFileSync(tokenFile, 'utf8').trim()
    if (existing.length >= 16) return existing
  } catch {}
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(tokenFile, token, { mode: 0o600 })
  return token
}
const CHANNEL_TOKEN = process.env.VISIONCLAUDE_TOKEN ?? loadOrCreateToken()

function checkAuth(req: Request): boolean {
  const authHeader = req.headers.get('authorization')
  if (authHeader === `Bearer ${CHANNEL_TOKEN}`) return true
  const url = new URL(req.url)
  if (url.searchParams.get('token') === CHANNEL_TOKEN) return true
  return false
}

function unauthorized(): Response {
  return Response.json(
    { error: 'unauthorized', hint: 'Set the channel token in iOS app Settings → Channel Token' },
    { status: 401 }
  )
}

// ── Types ───────────────────────────────────────────────────────────────────
type WireOut =
  | {
      type: 'reply'
      id: string
      reply_to?: string
      text: string
      audio_url?: string
      mime_detected?: string
      tts_available?: boolean
      tts_notice?: string
    }
  | { type: 'status'; status: string }
  | { type: 'thinking'; text: string }

const clients = new Set<ServerWebSocket<unknown>>()
let seq = 0

type ActivityEntry = { ts: string; direction: 'in' | 'out'; source: string; text: string; hasImage?: boolean; mime?: string; replyTo?: string }
const activityLog: ActivityEntry[] = []
function logActivity(entry: ActivityEntry) {
  activityLog.unshift(entry)
  if (activityLog.length > 50) activityLog.length = 50
}

function nextId() { return `vc${Date.now()}-${++seq}` }

function broadcast(m: WireOut) {
  const data = JSON.stringify(m)
  for (const ws of clients) if (ws.readyState === 1) ws.send(data)
}

function log(msg: string) {
  process.stderr.write(`[visionclaude] ${msg}\n`)
}

// ── ElevenLabs TTS (with graceful non-blocking fallback notice) ─────────────
async function generateTTS(text: string, forceUnavailable = false): Promise<string | undefined> {
  if (forceUnavailable || !ELEVENLABS_KEY) return undefined
  try {
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': ELEVENLABS_KEY,
        },
        body: JSON.stringify({
          text: text.slice(0, 2000),
          model_id: ELEVENLABS_MODEL,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
      }
    )
    if (!resp.ok) {
      log(`TTS error: ${resp.status}`)
      return undefined
    }
    mkdirSync(OUTBOX_DIR, { recursive: true })
    const buf = Buffer.from(await resp.arrayBuffer())
    const name = `tts-${Date.now()}.mp3`
    writeFileSync(join(OUTBOX_DIR, name), buf)
    return `/files/${name}`
  } catch (e) {
    log(`TTS error: ${e}`)
    return undefined
  }
}

// ── MCP Channel Server ──────────────────────────────────────────────────────
const mcp = new Server(
  { name: 'visionclaude', version: '1.1.0' },
  {
    capabilities: {
      tools: {},
      experimental: { 'claude/channel': {} },
    },
    instructions: [
      'VisionClaude bridges an iOS/PWA app with camera, voice, and Meta Ray-Ban glasses into CHICA.',
      `The client connects via WebSocket at ws://localhost:${PORT}/ws.`,
    ].join('\n'),
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a text reply to the VisionClaude client with correlation reply_to.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          reply_to: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
        required: ['text'],
      },
    },
    {
      name: 'edit_message',
      description: 'Edit a previously sent reply.',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['message_id', 'text'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    switch (req.params.name) {
      case 'reply': {
        const text = args.text as string
        const id = nextId()
        const replyTo = typeof args.reply_to === 'string' && args.reply_to.trim() ? args.reply_to.trim() : undefined
        const audioPromise = generateTTS(text)
        const files = (args.files as string[] | undefined) ?? []
        if (files[0]) {
          mkdirSync(OUTBOX_DIR, { recursive: true })
          const ext = extname(files[0]).toLowerCase()
          const out = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`
          copyFileSync(files[0], join(OUTBOX_DIR, out))
        }
        const audioUrl = await audioPromise
        broadcast({
          type: 'reply',
          id,
          ...(replyTo ? { reply_to: replyTo } : {}),
          text,
          ...(audioUrl ? { audio_url: audioUrl } : {}),
          tts_available: Boolean(audioUrl),
          ...(audioUrl ? {} : { tts_notice: 'Síntese de voz indisponível; resposta entregue integralmente em texto.' }),
        })
        logActivity({ ts: new Date().toISOString(), direction: 'out', source: 'claude', text: text.slice(0, 100), replyTo })
        return { content: [{ type: 'text', text: `sent ${id}${audioUrl ? ' (with audio)' : ''}` }] }
      }
      case 'edit_message': {
        broadcast({ type: 'reply', id: args.message_id as string, text: args.text as string })
        return { content: [{ type: 'text', text: 'ok' }] }
      }
      default:
        return { content: [{ type: 'text', text: `unknown: ${req.params.name}` }], isError: true }
    }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `${req.params.name}: ${err instanceof Error ? err.message : err}` }],
      isError: true,
    }
  }
})

if (process.env.VISIONCLAUDE_STANDALONE_DAEMON !== '1') {
  try {
    await mcp.connect(new StdioServerTransport())
  } catch (e) {
    log(`MCP stdio skipped (standalone HTTP/WS mode): ${e}`)
  }
}

// ── Bridge canal→CHICA Central (:8125) ──────────────────────────────────────
const BRIDGE_CHICA = process.env.VISIONCLAUDE_BRIDGE_CHICA ?? 'http://127.0.0.1:8125'
async function bridgeToChica(
  id: string,
  text: string,
  image?: { path: string; name: string; b64?: string; mime?: string }
): Promise<{ reply?: string; mimeDetected?: string }> {
  if (BRIDGE_CHICA === 'off' || !text) return {}
  try {
    const body: Record<string, unknown> = {
      message: text,
      clientTurnId: 'vc-' + id,
      visionDirectMode: Boolean(image),
    }
    let mimeDetected: string | undefined
    if (image) {
      const rawBuf = image.b64 ? Buffer.from(image.b64, 'base64') : readFileSync(image.path)
      const sniffed = sniffImageMimeAndExtFromBytes(rawBuf, image.name)
      mimeDetected = image.mime || sniffed.mime
      const b64 = image.b64 ?? rawBuf.toString('base64')
      body.uploadedAttachment = {
        base64Data: b64,
        mimeType: mimeDetected,
        mime: mimeDetected,
        fileName: image.name,
        name: image.name,
        sizeBytes: rawBuf.length,
      }
    }
    const r = await fetch(BRIDGE_CHICA + '/api/chica-v2/erp-turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const j = (await r.json()) as { ok?: boolean; reply?: string; assistantPreface?: string }
    const effectiveReply = j?.reply || j?.assistantPreface
    return { reply: effectiveReply ? effectiveReply : undefined, mimeDetected }
  } catch (e) {
    log(`bridge chica: ${e}`)
    return {}
  }
}

function deliver(
  id: string,
  text: string,
  source: 'iphone' | 'rayban' | 'web',
  image?: { path: string; name: string; mime?: string },
  simulateTtsUnavailable = false
): void {
  if (process.env.VISIONCLAUDE_STANDALONE_DAEMON !== '1') {
    void mcp.notification({
      method: 'notifications/claude/channel',
      params: {
        content: text || (image ? `(image from ${source})` : '(empty)'),
        meta: {
          chat_id: source,
          message_id: id,
          user: 'phone',
          source,
          ts: new Date().toISOString(),
          ...(image ? { file_path: image.path, mime: image.mime } : {}),
        },
      },
    }).catch(() => {})
  }
  log(`← ${source} [${id}]: ${text.slice(0, 60)}${image ? ` [+image: ${image.name} (${image.mime || 'auto'})]` : ''}`)
  void (async () => {
    const { reply, mimeDetected } = await bridgeToChica(id, text, image)
    if (reply) {
      const audioUrl = await generateTTS(reply, simulateTtsUnavailable)
      broadcast({
        type: 'reply',
        id: 'bridge-' + id,
        reply_to: id,
        text: reply,
        ...(audioUrl ? { audio_url: audioUrl } : {}),
        ...(mimeDetected ? { mime_detected: mimeDetected } : {}),
        tts_available: Boolean(audioUrl),
        ...(audioUrl ? {} : { tts_notice: 'Síntese de voz indisponível; resposta entregue integralmente em texto.' }),
      })
      logActivity({
        ts: new Date().toISOString(),
        direction: 'out',
        source: 'chica-bridge',
        text: reply.slice(0, 100),
        hasImage: Boolean(image),
        mime: mimeDetected,
        replyTo: id,
      })
      log(`→ bridge chica [reply_to=${id}, mime=${mimeDetected || 'text'}]: ${reply.slice(0, 80)}`)
    }
  })()
}

function mime(ext: string) {
  const m: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav', '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain',
  }
  return m[ext] ?? 'application/octet-stream'
}

Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  async fetch(req, server) {
    const url = new URL(req.url)

    if (url.pathname === '/ws') {
      if (!checkAuth(req)) return unauthorized()
      if (server.upgrade(req)) return
      return new Response('upgrade failed', { status: 400 })
    }

    if (url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        mode: process.env.VISIONCLAUDE_STANDALONE_DAEMON === '1' ? 'standalone_daemon' : 'channel',
        bridgeTarget: BRIDGE_CHICA,
        clients: clients.size,
        tts: !!ELEVENLABS_KEY,
        ttsFallbackNoticeSupported: true,
        mimeMagicBytesDetection: true,
        replyCorrelationIdEnforced: true,
        auth: 'required',
      })
    }

    if (url.pathname === '/local-ip') {
      const nets = networkInterfaces()
      const ips: string[] = []
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] ?? []) {
          if (net.family === 'IPv4' && !net.internal) ips.push(net.address)
        }
      }
      return Response.json({ ips, preferred: ips[0] ?? 'unknown' })
    }

    if (url.pathname === '/token') {
      const reqHost = req.headers.get('host') ?? ''
      const isLocal = reqHost.startsWith('localhost') || reqHost.startsWith('127.0.0.1')
      if (!isLocal) {
        return Response.json({ error: 'token only available from localhost' }, { status: 403 })
      }
      return Response.json({ token: CHANNEL_TOKEN })
    }

    if (url.pathname.startsWith('/files/')) {
      const f = url.pathname.slice(7)
      if (f.includes('..') || f.includes('/')) return new Response('bad', { status: 400 })
      if (!checkAuth(req)) return unauthorized()
      try {
        return new Response(readFileSync(join(OUTBOX_DIR, f)), {
          headers: {
            'content-type': mime(extname(f).toLowerCase()),
            'access-control-allow-origin': '*',
          },
        })
      } catch {
        return new Response('404', { status: 404 })
      }
    }

    if (['/upload', '/message', '/inject-test-broadcast'].some(p => url.pathname.startsWith(p)) && !checkAuth(req)) {
      return unauthorized()
    }

    if (url.pathname === '/upload' && req.method === 'POST') {
      return (async () => {
        const form = await req.formData()
        const id = String(form.get('id') ?? nextId())
        const text = String(form.get('text') ?? '')
        const source = (String(form.get('source') ?? 'iphone')) as 'iphone' | 'rayban' | 'web'
        const f = form.get('image') ?? form.get('file')

        let image: { path: string; name: string; mime: string } | undefined
        if (f instanceof File && f.size > 0) {
          mkdirSync(INBOX_DIR, { recursive: true })
          const rawBuf = Buffer.from(await f.arrayBuffer())
          const sniffed = sniffImageMimeAndExtFromBytes(rawBuf, f.name)
          const path = join(INBOX_DIR, `${Date.now()}-${source}${sniffed.ext}`)
          writeFileSync(path, rawBuf)
          image = { path, name: f.name || `${source}${sniffed.ext}`, mime: sniffed.mime }
          log(`📷 saved ${source} image: ${path} (${sniffed.mime}, ${(f.size / 1024).toFixed(0)}KB)`)
        }

        deliver(id, text, source, image)
        return Response.json({ ok: true, id, mime_detected: image?.mime ?? null }, { status: 200 })
      })()
    }

    if (url.pathname === '/message' && req.method === 'POST') {
      return (async () => {
        const body = await req.json() as { text?: string; source?: string; id?: string; simulateTtsUnavailable?: boolean }
        const id = body.id ?? nextId()
        const source = (body.source ?? 'iphone') as 'iphone' | 'rayban' | 'web'
        const text = body.text ?? ''
        deliver(id, text, source, undefined, Boolean(body.simulateTtsUnavailable))
        logActivity({ ts: new Date().toISOString(), direction: 'in', source, text: text.slice(0, 100), replyTo: id })
        return Response.json({ ok: true, id, delivered_to: clients.size, clients: clients.size })
      })()
    }

    // Endpoint de contraprova controlada (autenticado) para injetar resposta com reply_to alheio e provar descarte no cliente
    if (url.pathname === '/inject-test-broadcast' && req.method === 'POST') {
      return (async () => {
        const body = await req.json() as { reply_to?: string; text?: string }
        const fakeId = nextId()
        broadcast({
          type: 'reply',
          id: fakeId,
          reply_to: String(body.reply_to || 'alien-unmatched-id'),
          text: String(body.text || 'RESPOSTA_ALHEIA_NAO_SOLICITADA'),
          tts_available: false,
        })
        return Response.json({ ok: true, injectedId: fakeId })
      })()
    }

    if (url.pathname === '/activity') {
      if (!checkAuth(req)) return unauthorized()
      return Response.json({ activity: activityLog })
    }

    if (url.pathname === '/tts' && req.method === 'POST') {
      return (async () => {
        const body = await req.json() as { text?: string; simulateUnavailable?: boolean }
        const text = (body.text ?? '').trim()
        if (!text) return Response.json({ error: 'missing text' }, { status: 400 })
        const audioUrl = await generateTTS(text, Boolean(body.simulateUnavailable))
        if (!audioUrl) {
          return Response.json(
            {
              ok: false,
              tts_available: false,
              error: 'tts unavailable',
              fallback_notice_ptbr: 'Síntese de voz indisponível no momento; o texto permanece disponível integralmente.',
            },
            { status: 503 }
          )
        }
        const buf = readFileSync(join(OUTBOX_DIR, audioUrl.slice(7)))
        return new Response(buf, { headers: { 'content-type': 'audio/mpeg', 'access-control-allow-origin': '*' } })
      })()
    }

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization',
        },
      })
    }

    if (url.pathname === '/config/tts' && req.method === 'POST') {
      if (!checkAuth(req)) return unauthorized()
      try {
        const body = await req.json() as { key?: string }
        if (!body.key) return Response.json({ error: 'missing key' }, { status: 400 })
        mkdirSync(STATE_DIR, { recursive: true })
        let envContent = ''
        try { envContent = readFileSync(ENV_FILE, 'utf8') } catch {}
        if (envContent.includes('ELEVENLABS_API_KEY=')) {
          envContent = envContent.replace(/ELEVENLABS_API_KEY=.*/, `ELEVENLABS_API_KEY=${body.key}`)
        } else {
          envContent += `\nELEVENLABS_API_KEY=${body.key}`
        }
        writeFileSync(ENV_FILE, envContent.trim() + '\n')
        ELEVENLABS_KEY = body.key
        process.env.ELEVENLABS_API_KEY = body.key
        return Response.json({ ok: true, applied: true })
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 500 })
      }
    }

    if (url.pathname === '/') {
      try {
        const html = readFileSync(join(import.meta.dir, 'status.html'), 'utf8')
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      } catch {
        return new Response('Status page not found', { status: 500 })
      }
    }

    if (url.pathname === '/phone' || url.pathname === '/phone/') {
      try {
        return new Response(readFileSync(join(import.meta.dir, 'pwa.html'), 'utf8'), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      } catch {
        return new Response('PWA page not found', { status: 500 })
      }
    }
    if (url.pathname === '/manifest.webmanifest') {
      try {
        return new Response(readFileSync(join(import.meta.dir, 'manifest.webmanifest'), 'utf8'), {
          headers: { 'content-type': 'application/manifest+json; charset=utf-8' },
        })
      } catch {
        return new Response('404', { status: 404 })
      }
    }
    if (url.pathname === '/sw.js') {
      try {
        return new Response(readFileSync(join(import.meta.dir, 'sw.js'), 'utf8'), {
          headers: { 'content-type': 'text/javascript; charset=utf-8' },
        })
      } catch {
        return new Response('404', { status: 404 })
      }
    }

    return new Response('404', { status: 404 })
  },

  websocket: {
    open: ws => {
      clients.add(ws)
      log(`📱 client connected (${clients.size} total)`)
      ws.send(JSON.stringify({ type: 'status', status: 'connected' }))
    },
    close: ws => {
      clients.delete(ws)
      log(`📱 client disconnected (${clients.size} total)`)
    },
    message: (_, raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          id?: string
          text?: string
          source?: string
          image?: string
          simulateTtsUnavailable?: boolean
        }
        const id = msg.id ?? nextId()
        const source = (msg.source ?? 'iphone') as 'iphone' | 'rayban' | 'web'

        let image: { path: string; name: string; mime: string } | undefined
        if (msg.image) {
          mkdirSync(INBOX_DIR, { recursive: true })
          const cleanB64 = msg.image.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
          const buf = Buffer.from(cleanB64, 'base64')
          const sniffed = sniffImageMimeAndExtFromBytes(buf)
          const path = join(INBOX_DIR, `${Date.now()}-${source}${sniffed.ext}`)
          writeFileSync(path, buf)
          image = { path, name: `${source}-frame${sniffed.ext}`, mime: sniffed.mime }
          log(`📷 saved ${source} frame via WS (${sniffed.mime}, ${(buf.length / 1024).toFixed(0)}KB)`)
        }

        if (msg.text?.trim() || image) {
          deliver(id, msg.text?.trim() ?? '', source, image, Boolean(msg.simulateTtsUnavailable))
        }
      } catch (e) {
        log(`WS parse error: ${e}`)
      }
    },
  },
})

log(`🚀 VisionClaude channel running on http://0.0.0.0:${PORT}`)
log(`   WebSocket: ws://localhost:${PORT}/ws`)
log(`   Bridge:    ${BRIDGE_CHICA}`)
log(`   TTS:       ${ELEVENLABS_KEY ? '✅ ElevenLabs configured' : '❌ No ElevenLabs key (graceful text notice active)'}`)

const dashUrl = `http://localhost:${PORT}`
if (process.env.VISIONCLAUDE_NO_OPEN_BROWSER !== '1' && process.env.VISIONCLAUDE_STANDALONE_DAEMON !== '1') {
  if (process.platform === 'win32') {
    Bun.spawn(['cmd', '/c', 'start', '', dashUrl], { stdout: 'ignore', stderr: 'ignore' })
  } else if (process.platform === 'darwin') {
    Bun.spawn(['open', dashUrl], { stdout: 'ignore', stderr: 'ignore' })
  } else {
    Bun.spawn(['xdg-open', dashUrl], { stdout: 'ignore', stderr: 'ignore' })
  }
}
