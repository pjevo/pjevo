import { maxTimingMs } from './party.ts'

type Output = Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'groupId' | 'label'>
const alias = (id: string) => !id || id === 'default' || id === 'communications'

// The "default" alias can be the built-in speaker one minute and Bluetooth
// the next. Group IDs only link entries in this enumeration, never store one.
export function identifyOutput(selected: string, devices: Output[]) {
  const outputs = devices.filter((d) => d.kind === 'audiooutput')
  const chosen = selected && selected !== 'default'
    ? outputs.find((d) => d.deviceId === selected)
    : outputs.find((d) => d.deviceId === 'default') ?? outputs[0]
  if (!alias(selected)) return { key: 'id:' + selected, label: chosen?.label }
  if (chosen) {
    if (!alias(chosen.deviceId)) return { key: 'id:' + chosen.deviceId, label: chosen.label }
    const match = outputs.find((d) => !alias(d.deviceId) && chosen.groupId && d.groupId === chosen.groupId)
    if (match) return { key: 'id:' + match.deviceId, label: match.label || chosen.label }
    // Some mobile browsers expose only a named default output.
    if (chosen.label) return { key: 'label:' + chosen.label, label: chosen.label }
  }
  return { key: 'system', label: '' }
}

export const modes = {
  auto: 'Automatic',
  speaker: 'Built-in speaker',
  bluetooth: 'Bluetooth headphones',
  wired: 'Wired headphones',
  external: 'External speaker',
} as const
export type Mode = keyof typeof modes

type Profile = {
  key: string
  id: string
  values: Record<string, number>
  mode?: Mode
}
const key = 'pjevo.soundProfiles'
const oldKey = 'pjevo.partyAdvance'
const valid = (value: number) => Number.isInteger(value) && Math.abs(value) <= maxTimingMs

function newId() {
  // The only part shared with other party members is this random reference
  // for a stage output. No speakers, hardware IDs or labels leave the browser.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
}

export class Calibrations {
  private profiles: Profile[] = []
  private legacy?: number

  constructor() {
    try {
      const data = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (Array.isArray(data?.profiles)) {
        this.profiles = data.profiles.filter((p: Profile) =>
          typeof p?.key === 'string' && /^[a-f0-9]{32}$/.test(p.id) && p.values && typeof p.values === 'object')
        if (valid(data.legacy)) this.legacy = data.legacy
      } else {
        const old = JSON.parse(localStorage.getItem(oldKey) ?? 'null')
        if (valid(old)) this.legacy = old
      }
    } catch { /* Storage is optional. */ }
  }

  private persist() {
    try {
      localStorage.setItem(key, JSON.stringify({ profiles: this.profiles, legacy: this.legacy }))
    } catch { /* Keep the same profiles in memory for this visit. */ }
  }

  private profile(key: string) {
    let entry = this.profiles.find((item) => item.key === key)
    if (!entry) {
      entry = { key, id: newId(), values: {} }
      this.profiles.push(entry)
      this.persist()
    }
    return entry
  }

  select(key: string, mode?: Mode) {
    const auto = this.profile(key)
    if (mode && mode !== auto.mode) {
      auto.mode = mode
      this.persist()
    }
    const selected = auto.mode && Object.hasOwn(modes, auto.mode) ? auto.mode : 'auto'
    const profile = selected === 'auto' ? auto : this.profile(selected + ':' + key)
    return { mode: selected, profile }
  }

  read(profile?: Profile, target?: string) {
    const value = profile && target ? profile.values[target] : undefined
    return value !== undefined && valid(value) ? value : this.legacy
  }

  // Import the old browser-wide offset once, for the first resolved pair.
  // Never apply it to a new pair just because the previous devices used it.
  migrate(profile: Profile, target: string) {
    if (this.legacy !== undefined) this.save(profile, target, this.legacy)
  }

  save(profile: Profile, target: string, advance: number) {
    if (!valid(advance)) return
    this.legacy = undefined
    profile.values[target] = advance
    this.persist()
    // Older tabs still read the last adjustment from this key.
    try { localStorage.setItem(oldKey, String(advance)) } catch {}
  }
}
