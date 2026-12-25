import { id, valid, type Doc } from "./state.ts"

// Only the explicitly selected, authenticated processor can opt into text
// searches. Replies are ephemeral and bound to the exact socket and request.
export class ProcessorSearch {
  private pending = new Map<string, { socket: WebSocket; finish: (reply?: Doc) => void }>()
  constructor(private ctx: DurableObjectState) {}

  lookup(provider: string, q: string, video: boolean) {
    if (this.pending.size >= 4 || q.startsWith("__pjevo_") || q.includes("://") ||
        /[\p{C}\p{Z}]/u.test(q.replaceAll(" ", ""))) return
    const socket = this.ctx.getWebSockets("search:" + provider).find(ws => ws.readyState === 1)
    if (!socket) return
    const key = id()
    return new Promise<Doc | undefined>(resolve => {
      const finish = (reply?: Doc) => {
        clearTimeout(timer)
        this.pending.delete(key)
        resolve(reply)
      }
      const timer = setTimeout(finish, 5000)
      this.pending.set(key, { socket, finish })
      try {
        socket.send(JSON.stringify({ id: key, provider, q, surface: video ? "video" : "music" }))
      } catch {
        finish()
      }
    })
  }

  reply(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > 65536) return false
    try {
      const frame = JSON.parse(message)
      if (!valid(frame?.id)) return false
      const request = this.pending.get(frame.id)
      if (!request) return true // Late response, including after hibernation.
      if (request.socket !== socket) return false
      request.finish(frame)
      return true
    } catch {
      return false
    }
  }

  disconnect(socket: WebSocket) {
    for (const request of this.pending.values()) if (socket === request.socket) request.finish()
  }
}
