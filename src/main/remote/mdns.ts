import mdns from 'multicast-dns'
import type { RemoteInfo } from 'node:dgram'

export class LocalNameResponder {
  private socket: ReturnType<typeof mdns> | undefined

  constructor(private readonly hostname: string, private readonly address: string, private readonly log: (error: unknown) => void) {}

  async start(): Promise<void> {
    const socket = mdns({ interface: this.address, reuseAddr: true })
    this.socket = socket
    socket.on('warning', this.log)
    socket.on('error', this.log)
    socket.on('query', (query, info) => {
      if (!query.questions.some((q) => q.name.toLowerCase().replace(/\.$/, '') === this.hostname &&
        (q.type === 'A' || String(q.type) === 'ANY'))) return
      const answer = [{ name: this.hostname, type: 'A' as const, ttl: 120, data: this.address, flush: true }]
      if (info.port !== 5353) socket.respond(answer, destination(info), (error) => { if (error) this.log(error) })
      else {
        socket.respond(answer, (error) => { if (error) this.log(error) })
        socket.respond(answer, destination(info), (error) => { if (error) this.log(error) })
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('ready', resolve)
      socket.once('error', reject)
    })
    socket.respond([{ name: this.hostname, type: 'A', ttl: 120, data: this.address, flush: true }],
      (error) => { if (error) this.log(error) })
  }

  async stop(): Promise<void> {
    const socket = this.socket
    if (!socket) return
    this.socket = undefined
    await new Promise<void>((resolve, reject) => {
      try { socket.destroy(resolve) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') resolve()
        else reject(error)
      }
    })
  }
}

function destination(info: RemoteInfo): { address: string; port: number } {
  return { address: info.address, port: info.port }
}
