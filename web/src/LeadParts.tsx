import { t, plural } from './i18n.ts'
import { ChevronDown, Minus, Plus, UsersRound } from 'lucide-react'
import { partColor, partColors, type Parts } from './lyricParts'
import VoiceCheck from './VoiceCheck'
import {
  alternating,
  changeColor,
  colorNames,
  NAME_LIMIT,
  resizePlayers,
  type PlayerSetup,
  type Voice,
} from './players'
import './parts.css'

import type { PartChoice } from './partRouting'

const clock = (s: number) =>
  Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0')

export function partAt(parts: Parts | undefined, t: number) {
  return parts?.segments.find((s) => t >= s.start && t < s.end)?.singer
}

export function PartLabel({ part, players }: { part?: number; players?: string[] }) {
  if (!part) return null
  return (
    <b className="cp-part-label" style={{ color: partColor(part) }}>
      {players?.[part - 1] ?? t('Part {number}', { number: part })}
    </b>
  )
}

type Assignments = { setup: PlayerSetup; updatePlayers: (value: PlayerSetup) => void }

function PlayerNames({ setup, updatePlayers }: Assignments) {
  const { names, owners } = setup
  const count = names.length
  const split = alternating(owners.length, count)
  function preference(i: number, voice: Voice) {
    updatePlayers({ ...setup, voices: setup.voices.with(i, voice) })
  }
  return (
    <div className="cp-players">
      <div className="cp-player-count">
        <strong>{plural(count, '{count} player', '{count} players')}</strong>
        {owners.length > 2 && (
          <span className="cp-stepper">
            <button
              type="button"
              aria-label={t('Remove last player')}
              disabled={count <= 2}
              onClick={() => updatePlayers(resizePlayers(setup, count - 1))}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              aria-label={t('Add player')}
              disabled={count >= owners.length}
              onClick={() => updatePlayers(resizePlayers(setup, count + 1))}
            >
              <Plus size={14} />
            </button>
          </span>
        )}
        {setup.manual && (
          <button
            type="button"
            className="cp-auto-split"
            onClick={() => updatePlayers({ ...setup, manual: false, owners: split })}
          >
            {t('Auto-split')}
          </button>
        )}
      </div>
      <div className="cp-player-names">
        {names.map((name, i) => (
          <div className="cp-player-profile" key={i}>
            <div className="cp-profile-name">
              <span className="cp-color-swatch" style={{ color: partColor(i + 1) }}>
                <select
                  aria-label={t('Player {number} color', { number: i + 1 })}
                  title={t('Player color')}
                  className="cp-player-color"
                  value={setup.colors[i]}
                  onChange={(e) =>
                    updatePlayers({
                      ...setup,
                      colors: changeColor(setup.colors, i, Number(e.target.value)),
                    })
                  }
                >
                  {colorNames.map((label, c) => (
                    <option key={c} value={c} style={{ color: partColors[c] }}>
                      {t(label)}
                    </option>
                  ))}
                </select>
              </span>
              <input
                type="text"
                autoComplete="off"
                aria-label={t('Player {number} name', { number: i + 1 })}
                placeholder={t('Player {number}', { number: i + 1 })}
                maxLength={NAME_LIMIT}
                value={name}
                onChange={(e) =>
                  updatePlayers({ ...setup, names: names.with(i, e.target.value) })
                }
              />
            </div>
            <div className="cp-voice-pref">
              <select
                aria-label={t('Player {number} voice', { number: i + 1 })}
                value={setup.voices[i]}
                onChange={(e) => {
                  const value = e.target.value
                  if (value === 'low' || value === 'high' || value === 'any')
                    preference(i, value)
                }}
              >
                <option value="any">{t('Any voice')}</option>
                <option value="low">{t('Lower voice')}</option>
                <option value="high">{t('Higher voice')}</option>
                {typeof setup.voices[i] === 'number' && (
                  <option value={setup.voices[i]}>{setup.voices[i]} Hz</option>
                )}
              </select>
              <ChevronDown size={12} aria-hidden="true" />
            </div>
          </div>
        ))}
      </div>
      <VoiceCheck names={names} onPitch={(player, hz) => preference(player - 1, hz)} />
    </div>
  )
}

export default function LeadParts({
  parts,
  setup,
  pitches,
  players,
  updatePlayers,
  choice,
  time,
  duration,
  canMix,
  choose,
  jump,
}: {
  parts: Parts
  setup?: PlayerSetup
  pitches?: (number | null)[]
  players?: string[]
  updatePlayers: Assignments['updatePlayers']
  choice: PartChoice
  time: number
  duration: number
  canMix: boolean
  choose: (choice: PartChoice) => void
  jump: (at: number) => void
}) {
  if (parts.count < 2) return null
  const active = partAt(parts, time)
  const owners = setup?.enabled ? setup.owners : undefined
  const missing = players?.filter((_, i) => !owners?.includes(i + 1))
  return (
    <details
      className="cp-parts"
      data-assigned={!!players}
      onToggle={({ currentTarget }) => {
        if (currentTarget.open) currentTarget.scrollIntoView({ block: 'nearest' })
      }}
    >
      <summary>
        <UsersRound size={15} />
        <span>
          {t('Lead parts')} <small>{t('{count} estimated', { count: parts.count })}</small>
        </span>
        {players && (
          <span
            className="cp-player-dots"
            role="img"
            aria-label={plural(players.length, '{count} player', '{count} players')}
          >
            {players.map((name, i) => (
              <i key={i} title={name} style={{ background: partColor(i + 1) }} />
            ))}
          </span>
        )}
        <ChevronDown size={16} />
      </summary>
      {setup && (
        <div className="cp-part-mode" role="group" aria-label={t('Lyric colors and turns')}>
          <button
            type="button"
            aria-pressed={!setup.enabled}
            onClick={() => updatePlayers({ ...setup, enabled: false })}
          >
            {t('By part')}
          </button>
          <button
            type="button"
            aria-pressed={setup.enabled}
            onClick={() => updatePlayers({ ...setup, enabled: true })}
          >
            {t('By player')}
          </button>
        </div>
      )}
      <div className="cp-part-strip">
        {parts.segments.map((seg) => {
          const owner = owners?.[seg.singer - 1]
          const label =
            t('Part {number}', { number: seg.singer }) + (owner ? ' · ' + players?.[owner - 1] : '')
          return (
            <button
              type="button"
              key={seg.start}
              onClick={() => jump(seg.start)}
              aria-label={t('{label} at {time}', { label, time: clock(seg.start) })}
              title={label + ' · ' + clock(seg.start)}
              style={{
                background: partColor(owner ?? seg.singer),
                left: (100 * seg.start) / duration + '%',
                width: (100 * (seg.end - seg.start)) / duration + '%',
              }}
            />
          )
        })}
        <i style={{ left: (100 * time) / duration + '%' }} />
      </div>
      {setup && players && <PlayerNames setup={setup} updatePlayers={updatePlayers} />}
      {!!missing?.length && (
        <p role="status">{t('No part assigned to {names}.', { names: missing.join(', ') })}</p>
      )}
      {Array.from({ length: parts.count }, (_, i) => i + 1).map((singer) => {
        const first = parts.segments.find((s) => s.singer === singer)
        if (!first) return null
        const owner = owners?.[singer - 1]
        const hz = pitches?.[singer - 1]
        const color = partColor(owner ?? singer)
        return (
          <div key={singer} className={'cp-part-row' + (active === singer ? ' current' : '')}>
            <button
              type="button"
              className="cp-part-jump"
              aria-label={t('Jump to part {number}', { number: singer })}
              title={
                t('Jump to {time}', { time: clock(first.start) }) +
                (hz ? ' · ' + t('Estimated pitch {hz} Hz', { hz: Math.round(hz) }) : '')
              }
              onClick={() => jump(first.start)}
            >
              <b className="cp-part-label" style={{ color: players ? undefined : color }}>
                {t('Part {number}', { number: singer })}
              </b>
              <small>{players && hz ? Math.round(hz) + ' Hz' : clock(first.start)}</small>
            </button>
            {setup && players && (
              <div className="cp-assign" style={{ color }}>
                <select
                  aria-label={t('Assign part {number}', { number: singer })}
                  value={owner}
                  onChange={(e) =>
                    updatePlayers({
                      ...setup,
                      manual: true,
                      owners: setup.owners.with(singer - 1, Number(e.target.value)),
                    })
                  }
                >
                  {players.map((name, i) => (
                    <option key={i} value={i + 1}>
                      {name}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} aria-hidden="true" />
              </div>
            )}
            {canMix &&
              (['sing', 'solo'] as const).map((mode) => {
                const selected = choice?.singer === singer && choice.mode === mode
                const sing = mode === 'sing'
                return (
                  <button
                    type="button"
                    key={mode}
                    aria-label={t(sing ? 'Sing part {number}' : 'Solo part {number}', {
                      number: singer,
                    })}
                    aria-pressed={selected}
                    style={selected ? { background: color } : undefined}
                    onClick={() => choose(selected ? null : { singer, mode })}
                  >
                    {t(sing ? 'Sing' : 'Solo')}
                  </button>
                )
              })}
          </div>
        )
      })}
    </details>
  )
}
