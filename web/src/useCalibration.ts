import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Calibrations, identifyOutput, type Mode } from './calibration'
import { DeviceAudio } from './DeviceAudio'
import type { Room } from './party'

type Route = ReturnType<typeof identifyOutput> & ReturnType<Calibrations['select']>

export function useCalibration(room: Room | undefined, main: boolean) {
  const [devices] = useState(() => new DeviceAudio())
  const [memory] = useState(() => new Calibrations())
  const [route, setRoute] = useState<Route>()
  const [, update] = useState(0)
  const version = useRef(0)
  const active = !!room
  const refresh = useCallback(async () => {
    const ticket = ++version.current
    if (!active || devices.switching || document.hidden) return
    const selected = devices.selectedOutput
    const list = await navigator.mediaDevices?.enumerateDevices?.().catch(() => undefined)
    if (ticket !== version.current) return
    const next = identifyOutput(selected, list ?? [])
    const entry = memory.select(next.key)
    setRoute((prev) => prev?.profile === entry.profile && prev.label === next.label
      ? prev : { ...next, ...entry })
    return entry.profile.id
  }, [active, devices, memory])

  useEffect(() => {
    if (!active) {
      setRoute(undefined)
      return
    }
    const media = navigator.mediaDevices
    void refresh()
    devices.addEventListener('change', refresh)
    media?.addEventListener?.('devicechange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      version.current++
      devices.removeEventListener('change', refresh)
      media?.removeEventListener?.('devicechange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [active, devices, refresh])

  const profile = route?.profile
  const target = main ? 'main' : room?.stageOutput
  const advance = memory.read(profile, target)
  useLayoutEffect(() => {
    if (profile && target) memory.migrate(profile, target)
  }, [profile, target, memory])
  return {
    devices, refresh,
    id: profile?.id,
    mode: route?.mode ?? 'auto',
    label: route?.label,
    hasValue: advance !== undefined,
    advance: advance ?? 0,
    choose(mode: Mode) {
      if (route) setRoute({ ...route, ...memory.select(route.key, mode) })
    },
    save(ms: number) {
      if (!profile || !target) return
      memory.save(profile, target, ms)
      update(n => n + 1)
    },
  }
}
