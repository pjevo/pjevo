const key = 'pjevo.playback'

type Playback = {
  id: string
  duration: number
  time: number
  playing: boolean
  played: boolean
}

// Each tab owns its transport. A normal visit or a duplicated tab must not
// start audio from a previous performance, even if it inherited sessionStorage.
export function readPlayback(): Playback | null {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as
      PerformanceNavigationTiming | undefined
    if (nav ? nav.type !== 'reload' : performance.navigation?.type !== 1) return null
    const saved: Playback | null = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (
      saved &&
      typeof saved.id === 'string' &&
      saved.id &&
      Number.isFinite(saved.duration) &&
      Number.isFinite(saved.time) &&
      saved.time >= 0 &&
      saved.time < saved.duration &&
      typeof saved.played === 'boolean' &&
      typeof saved.playing === 'boolean' &&
      (!saved.playing || saved.played)
    )
      return saved
  } catch {
    // The browser may disable session storage or navigation timing.
  }
  return null
}

export function savePlayback(saved: Playback | null) {
  try {
    if (saved) sessionStorage.setItem(key, JSON.stringify(saved))
    else sessionStorage.removeItem(key)
  } catch {
    // Private browsing and storage quotas must not block playback.
  }
}

// Some autoplay policies leave resume() pending until an unrelated user
// gesture. Give the context a chance to start, but never schedule sources on
// the eventual resolution of a blocked attempt.
export async function tryResume(ctx: AudioContext) {
  if (ctx.state === 'running') return true
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      ctx.resume().then(() => ctx.state === 'running'),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 500)
      }),
    ])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
