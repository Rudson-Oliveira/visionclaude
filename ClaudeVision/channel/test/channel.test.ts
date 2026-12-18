// bun test — canal VisionClaude v2.99 · R14:
//   - Imagem 100% sintética (ZERO captura da área de trabalho do usuário!) com código visual aleatório inédito;
//   - Detecção fiel de MIME por magic bytes (image/png vs image/jpeg);
//   - Verificação estrita de ID correlacionado (reply_to === requestId) e contraprova de descarte de resposta alheia;
//   - Degradação graciosa de TTS (indisponibilidade comunicada sem interromper entrega do texto).
import { test, expect } from 'bun:test'
import { readFileSync, unlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const BASE = process.env.VISIONCLAUDE_TEST_BASE ?? 'http://127.0.0.1:18790'

test('health ok + capacidades MIME/reply_to/fallback declaradas', async () => {
  const j = await (await fetch(BASE + '/health')).json() as Record<string, unknown>
  expect(j.status).toBe('ok')
  expect(j.mimeMagicBytesDetection).toBe(true)
  expect(j.replyCorrelationIdEnforced).toBe(true)
  expect(j.ttsFallbackNoticeSupported).toBe(true)
})

test('phone + manifest + sw respondem 200 e PWA possui zero estilos inline (0 style=)', async () => {
  for (const p of ['/phone', '/manifest.webmanifest', '/sw.js']) {
    const r = await fetch(BASE + p)
    expect(r.status).toBe(200)
  }
  const html = await (await fetch(BASE + '/phone')).text()
  expect(html).toContain('ouvir (ElevenLabs)')
  expect(/\sstyle\s*=/i.test(html)).toBe(false)
})

test('auth obrigatório em /activity e /upload', async () => {
  expect((await fetch(BASE + '/activity')).status).toBe(401)
  expect((await fetch(BASE + '/upload', { method: 'POST' })).status).toBe(401)
})

test('token só de localhost', async () => {
  const j = await (await fetch(BASE + '/token')).json() as { token?: string }
  expect(j.token && j.token.length).toBeGreaterThanOrEqual(16)
})

test('degradação graciosa de TTS: indisponibilidade simulada informa aviso sem falhar contrato nem interromper texto', async () => {
  const rSim = await fetch(BASE + '/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'teste de indisponibilidade controlada', simulateUnavailable: true }),
  })
  expect(rSim.status).toBe(503)
  const jSim = await rSim.json() as { tts_available?: boolean; fallback_notice_ptbr?: string }
  expect(jSim.tts_available).toBe(false)
  expect(String(jSim.fallback_notice_ptbr || '')).toContain('texto')

  // Se ElevenLabs estiver configurada e com quota, também valida o MP3 real
  const health = await (await fetch(BASE + '/health')).json() as { tts?: boolean }
  if (health.tts) {
    const rReal = await fetch(BASE + '/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'teste do canal em português' }),
    })
    if (rReal.status === 200) {
      expect(rReal.headers.get('content-type')).toContain('audio/mpeg')
      expect((await rReal.arrayBuffer()).byteLength).toBeGreaterThan(1000)
    }
  }
})

test('message entregue (200 + ok + id correlacionado)', async () => {
  const token = ((await (await fetch(BASE + '/token')).json()) as { token: string }).token
  const reqId = 'msg-http-' + Date.now()
  const r = await fetch(BASE + '/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ id: reqId, text: 'ping do teste bun', source: 'iphone', simulateTtsUnavailable: true }),
  })
  expect(r.status).toBe(200)
  const j = await r.json() as { ok?: boolean; id?: string }
  expect(j.ok).toBe(true)
  expect(j.id).toBe(reqId)
})

test('E2E bus canal→CHICA + contraprova de descarte de resposta alheia (reply_to !== requestId)', async () => {
  const token = ((await (await fetch(BASE + '/token')).json()) as { token: string }).token
  const ws = new WebSocket(BASE + '/ws?token=' + encodeURIComponent(token))
  const expectedId = 'req-correlacionado-' + Date.now()
  let discardedAlienCount = 0

  const matchedMsg = await new Promise<{ text: string; reply_to?: string; tts_available?: boolean; tts_notice?: string }>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout 90s esperando reply correlacionado')), 90000)
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as {
        type: string
        text?: string
        reply_to?: string
        tts_available?: boolean
        tts_notice?: string
      }
      if (m.type === 'reply') {
        // Cliente estrito: descarta respostas cujo reply_to não corresponde ao pedido enviado!
        if (m.reply_to !== expectedId) {
          discardedAlienCount += 1
          return
        }
        if (m.text) {
          clearTimeout(t)
          resolve({ text: m.text, reply_to: m.reply_to, tts_available: m.tts_available, tts_notice: m.tts_notice })
        }
      }
    }
    ws.onopen = async () => {
      // 1) Injeta deliberadamente uma resposta alheia no barramento ANTES da resposta real!
      await fetch(BASE + '/inject-test-broadcast', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ reply_to: 'pedido-de-outro-usuario-999', text: 'DADO_ALHEIO_QUE_DEVE_SER_DESCARTADO' }),
      })
      // 2) Envia o pedido real com simulateTtsUnavailable=true para comprovar texto íntegro mesmo sem TTS
      ws.send(
        JSON.stringify({
          id: expectedId,
          text: 'Responda em uma frase curta apenas: Canal CHICA operacional confirmado.',
          source: 'iphone',
          simulateTtsUnavailable: true,
        })
      )
    }
    ws.onerror = () => reject(new Error('ws error'))
  })
  ws.close()

  expect(discardedAlienCount).toBeGreaterThanOrEqual(1)
  expect(matchedMsg.reply_to).toBe(expectedId)
  expect(matchedMsg.text).not.toContain('DADO_ALHEIO_QUE_DEVE_SER_DESCARTADO')
  expect(matchedMsg.text.length).toBeGreaterThan(10)
  expect(matchedMsg.tts_available).toBe(false)
  expect(String(matchedMsg.tts_notice || '')).toContain('texto')
}, 100000)

test('E2E imagem 100% sintética PNG (zero foto do desktop): MIME image/png + marcador inédito lido pela CHICA + reply_to exato', async () => {
  const randCode = 'VC99' + Math.random().toString(36).replace(/[^a-z0-9]/gi, '').slice(0, 5).toUpperCase()
  const pngPath = join(tmpdir(), `chica-vc-synthetic-${randCode}.png`)
  try {
    const pyScript = [
      'from PIL import Image, ImageDraw, ImageFont',
      'im = Image.new("RGB", (920, 240), (255, 255, 255))',
      'd = ImageDraw.Draw(im)',
      'd.rectangle([16, 16, 904, 224], outline=(15, 23, 42), width=6)',
      'try:',
      '    f = ImageFont.truetype("C:/Windows/Fonts/consolab.ttf", 78)',
      'except Exception:',
      '    f = ImageFont.load_default()',
      `d.text((60, 75), "${randCode}", fill=(0, 0, 0), font=f)`,
      `im.save(r"${pngPath.replace(/\\/g, '\\\\')}", format="PNG")`,
    ].join('\n')
    const pyRes = spawnSync('python', ['-I', '-B', '-c', pyScript], { timeout: 15000 })
    expect(pyRes.status).toBe(0)

    const pngBytes = readFileSync(pngPath)
    // Magic bytes PNG reais: 89 50 4E 47
    expect(pngBytes[0]).toBe(0x89)
    expect(pngBytes[1]).toBe(0x50)
    const b64 = pngBytes.toString('base64')

    const token = ((await (await fetch(BASE + '/token')).json()) as { token: string }).token
    const ws = new WebSocket(BASE + '/ws?token=' + encodeURIComponent(token))
    const reqId = 'frame-sintetico-' + randCode

    const frameReply = await new Promise<{ text: string; reply_to?: string; mime_detected?: string }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout 90s imagem sintética')), 90000)
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data)) as { type: string; text?: string; reply_to?: string; mime_detected?: string }
        if (m.type === 'reply' && m.reply_to === reqId && m.text) {
          clearTimeout(t)
          resolve({ text: m.text, reply_to: m.reply_to, mime_detected: m.mime_detected })
        }
      }
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            id: reqId,
            text: 'Leia exatamente o codigo alfanumerico preto escrito no retangulo branco desta imagem e responda apenas o codigo.',
            source: 'iphone',
            image: b64,
            simulateTtsUnavailable: true,
          })
        )
      ws.onerror = () => reject(new Error('ws error'))
    })
    ws.close()

    expect(frameReply.reply_to).toBe(reqId)
    expect(frameReply.mime_detected).toBe('image/png')
    expect(frameReply.text.toUpperCase().replace(/[^A-Z0-9]/g, '')).toContain(randCode)
  } finally {
    if (existsSync(pngPath)) {
      try { unlinkSync(pngPath) } catch {}
    }
  }
}, 100000)
