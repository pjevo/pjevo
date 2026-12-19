// One clock per metric in a running phase. All times are monotonic seconds.
const horizon = 3.5 // about three normal polls without a real advance
const finishSeconds = 0.45

export class ProgressTrack {
  private at = 0
  private advancedAt = 0
  private until = 0
  private from = 0
  private reported = -1
  private recent = 0
  private velocity = 0
  private limit = 0
  private finishedAt?: number

  report(
    value: number,
    now: number,
    eta?: number,
    end = 100,
    ahead = 3,
    start?: number,
    progressRate?: number,
  ) {
    // Even the final byte/window can precede validation. Only a confirmed
    // change of status calls finish().
    value = Math.max(0, Math.min(99, value))
    if (this.finishedAt != null || value < this.reported) return

    const first = this.reported < 0
    const elapsed = now - this.advancedAt
    const predicted = progressRate ?? (eta && eta > 0 ? Math.max(0, end - value) / eta : 0)
    // An ETA can arrive a poll after the counter. Let it start a static
    // clock once, but never refresh the deadline on repeated readings.
    if (value === this.reported && (this.velocity || !predicted || elapsed >= horizon)) return

    const advancing = value > this.reported
    if (advancing && !first) {
      // Average out integer rounding and closely spaced polls. Old samples
      // don't describe the speed of a job resuming after a long pause.
      if (elapsed >= 12) this.recent = 0
      else if (elapsed >= 0.15) {
        const observed = (value - this.reported) / elapsed
        this.recent = this.recent ? 0.65 * this.recent + 0.35 * observed : observed
      }
    }
    const measured = predicted ? Math.min(this.recent, 2 * predicted) : this.recent
    const pace =
      !value || progressRate === 0
        ? 0
        : measured && predicted
          ? 0.35 * measured + 0.65 * predicted
          : measured || predicted

    this.from = first ? (start ?? value) : this.read(now)
    this.at = now
    if (advancing) {
      this.advancedAt = now
      // Slow operations may take several polls to move a whole percent.
      const forecast = progressRate && progressRate > 0 ? 1.25 / progressRate : 0
      this.until = now + Math.max(horizon, Math.min(8, forecast))
    }
    this.reported = value
    // One slope covers both the estimate and any discrepancy with the
    // server. Give corrections a full poll instead of racing to the new
    // number, then stopping. Faster passes need room for a whole poll too.
    const interval = first ? 1.2 : Math.max(0.65, Math.min(1.6, elapsed))
    const room = !pace
      ? 0
      : progressRate || (measured && predicted)
        ? Math.max(ahead, Math.min(2 * ahead, pace * 1.5))
        : ahead
    this.limit = Math.max(this.from, value, Math.min(end - 1, value + room))
    const gap = value - this.from
    // Rounding jitter of half a point shouldn't change the speed each poll.
    const tolerance = pace && value < 99 ? 0.5 : 0
    const correction = (Math.sign(gap) * Math.max(0, Math.abs(gap) - tolerance)) / interval
    const speed = Math.max(0.2 * pace, pace + correction)
    this.velocity = Math.min(speed, (this.limit - this.from) / interval)
  }

  finish(now: number) {
    if (this.finishedAt != null) return
    this.from = this.read(now)
    this.finishedAt = now
  }

  read(now: number) {
    if (this.finishedAt != null) {
      const t = Math.max(0, (now - this.finishedAt) / finishSeconds)
      return t >= 1 ? 100 : this.from + (100 - this.from) * (1 - (1 - t) ** 2)
    }
    const age = Math.max(0, Math.min(now, this.until) - this.at)
    const value = this.from + this.velocity * age
    if (this.limit === 99 && this.reported < 99 && value > 94) {
      // Taper only the last few estimated points. Keep the rest linear,
      // including a new phase that is already well advanced at first poll.
      const start = Math.max(94, this.from)
      const room = 99 - start
      if (room > 0) return 99 - room * Math.exp(-(value - start) / room)
    }
    return Math.min(this.limit, value)
  }

  moving(now: number) {
    if (this.finishedAt != null) return this.read(now) < 100
    return this.read(now) < this.read(this.until)
  }
}
