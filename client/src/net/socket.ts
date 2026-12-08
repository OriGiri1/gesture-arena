/** Thin WebSocket wrapper: typed send, parsed receive, and a ping loop for the lobby's RTT readout. */
import { parseServerMessage, type ClientMessage, type ServerMessage } from './protocol'

export interface GameSocket {
  send(msg: ClientMessage): void
  /** Subscribes to server messages; returns an unsubscribe. */
  on(fn: (msg: ServerMessage) => void): () => void
  /** Called once when the connection drops or fails. */
  onClose(fn: (reason: string) => void): void
  close(): void
  /** Latest round-trip time, ms (0 until the first pong). */
  readonly rttMs: number
  readonly opened: Promise<void>
}

export function serverUrl(): string {
  const env = import.meta.env.VITE_SERVER_URL as string | undefined
  const ws = location.protocol === 'https:' ? 'wss' : 'ws'
  // Dev: Vite and uvicorn run side by side. Built: the server serves this page, so /ws is same-origin.
  return env ?? (import.meta.env.DEV ? `${ws}://${location.hostname}:8000/ws` : `${ws}://${location.host}/ws`)
}

export function connect(url = serverUrl()): GameSocket {
  const ws = new WebSocket(url)
  const listeners = new Set<(msg: ServerMessage) => void>()
  let closeFn: ((reason: string) => void) | null = null
  let rtt = 0
  let ping = 0

  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error(`Can't reach the match server at ${url}.`)), { once: true })
  })
  opened.then(() => {
    const tick = () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping', t0: performance.now() }))
    tick()
    ping = window.setInterval(tick, 2000)
  }, () => undefined)

  ws.addEventListener('message', (e) => {
    const msg = parseServerMessage(String(e.data))
    if (!msg) return
    if (msg.type === 'pong') rtt = performance.now() - msg.t0
    for (const fn of listeners) fn(msg)
  })
  ws.addEventListener('close', (e) => {
    clearInterval(ping)
    closeFn?.(e.reason || 'The connection to the match server closed.')
    closeFn = null
  })

  return {
    send: (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg)),
    on(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    onClose(fn) {
      closeFn = fn
    },
    close() {
      closeFn = null
      clearInterval(ping)
      ws.close(1000)
    },
    get rttMs() {
      return rtt
    },
    opened,
  }
}
