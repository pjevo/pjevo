import type { MessageKey } from './i18n.ts'
// Route the entire Web Audio graph (music, microphone monitor and speaker test)
// through one device. A sink change never restarts the transport.
type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> }
type SinkElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }

export function rememberDevice(kind: 'input' | 'output', value?: string) {
  try {
    const key = 'pjevo.device.' + kind
    if (value !== undefined) localStorage.setItem(key, value)
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

export class DeviceAudio {
  // Older TV engines expose EventTarget but reject its constructor.
  private events = document.createDocumentFragment()
  addEventListener = this.events.addEventListener.bind(this.events)
  removeEventListener = this.events.removeEventListener.bind(this.events)
  private ctx?: SinkContext
  private bridge?: { player: SinkElement; stream: MediaStreamAudioDestinationNode }
  destination!: GainNode
  output = ''
  problem: MessageKey | '' = ''
  switching = false
  get selectedOutput() {
    // On a restored party the mixer may mount before audio is unlocked.
    return this.ctx ? this.output : rememberDevice('output')
  }
  get canRoute() {
    return (
      !!this.ctx &&
      (typeof this.ctx.setSinkId === 'function' ||
        (typeof HTMLMediaElement.prototype.setSinkId === 'function' &&
          !!this.ctx.createMediaStreamDestination))
    )
  }
  setup(ctx: AudioContext) {
    this.ctx = ctx
    this.destination = ctx.createGain()
    this.destination.connect(ctx.destination)
    navigator.mediaDevices?.addEventListener?.('devicechange', this.reconcile)
    ctx.addEventListener('sinkchange', this.checkSink)
    const previous = rememberDevice('output')
    if (previous && this.canRoute) void this.route(previous)
    else this.changed()
  }
  private changed() {
    this.events.dispatchEvent(new Event('change'))
  }
  private checkSink = () => {
    const sink = (this.ctx as { sinkId?: unknown })?.sinkId
    if (this.switching) return
    if (this.output && sink === '') void this.fallback()
    else this.changed()
  }
  private reconcile = async () => {
    if (!this.output || this.switching) return
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => null)
    if (
      list &&
      this.output &&
      !list.some((d) => d.kind === 'audiooutput' && d.deviceId === this.output)
    )
      void this.fallback()
  }
  private async fallback() {
    await this.route('')
    this.problem = 'The selected speaker disconnected. Check your system output.'
    this.changed()
  }
  private stopBridge() {
    if (!this.bridge) return
    const { player, stream } = this.bridge
    player.pause()
    player.srcObject = null
    stream.stream.getTracks().forEach((t) => t.stop())
    this.bridge = undefined
  }
  async route(id: string) {
    const ctx = this.ctx
    if (!ctx || this.switching) return
    this.switching = true
    this.problem = ''
    this.changed()
    try {
      if (typeof ctx.setSinkId === 'function') {
        await ctx.setSinkId(id)
      } else if (id) {
        const player = new Audio() as SinkElement
        await player.setSinkId!(id)
        const stream = ctx.createMediaStreamDestination()
        player.srcObject = stream.stream
        try {
          await player.play()
          if (ctx !== this.ctx) throw new Error('Closed')
        } catch (error) {
          player.pause()
          player.srcObject = null
          stream.stream.getTracks().forEach((t) => t.stop())
          throw error
        }
        this.destination.disconnect()
        this.stopBridge()
        this.bridge = { player, stream }
        this.destination.connect(stream)
      } else {
        this.destination.disconnect()
        this.stopBridge()
        this.destination.connect(ctx.destination)
      }
      if (ctx !== this.ctx) return
      this.output = id
      rememberDevice('output', id)
    } catch (error) {
      this.problem =
        (error as Error).name === 'NotAllowedError'
          ? 'Speaker access was denied. Allow audio devices in your browser settings.'
          : 'Could not switch speakers. Reconnect the device and try again.'
    } finally {
      this.switching = false
      this.changed()
    }
  }
  close() {
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.reconcile)
    this.ctx?.removeEventListener('sinkchange', this.checkSink)
    this.stopBridge()
    this.destination?.disconnect()
    this.ctx = undefined
    this.output = ''
  }
}
