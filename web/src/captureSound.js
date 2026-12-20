// Collect one bounded, gap-free mono sample on the audio thread. The output
// stays silent. Nothing from the microphone is routed to either speaker.
class CaptureSound extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.frames = new Float32Array(options.processorOptions.frames)
    this.position = 0
    this.port.onmessage = () => { this.frames = null }
  }

  process(inputs, outputs) {
    if (!this.frames) return false
    const input = inputs[0][0]
    const remaining = this.frames.length - this.position
    if (input) this.frames.set(input.length > remaining ? input.subarray(0, remaining) : input, this.position)
    this.position += outputs[0][0].length
    if (this.position < this.frames.length) return true
    this.port.postMessage(this.frames, [this.frames.buffer])
    this.frames = null
    return false
  }
}

registerProcessor('capture-sound', CaptureSound)
