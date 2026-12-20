import type { AriaAttributes, CSSProperties } from 'react'
import './Fader.css'

type Props = Pick<AriaAttributes, 'aria-label' | 'aria-labelledby' | 'aria-valuetext'> & {
  id?: string
  left?: string
  right: string
  min?: number
  max?: number
  step?: number
  value: number
  onChange: (value: number) => void
}

export default function Fader({
  left,
  right,
  min = 0,
  max = 100,
  step = 1,
  value,
  onChange,
  ...input
}: Props) {
  const caption = (
    <>
      {left && <span>{left}</span>}
      <b>{right}</b>
    </>
  )
  return (
    <div
      className="cp-fader"
      data-centered={min === -max || undefined}
      style={{ '--level': (value - min) / (max - min) } as CSSProperties}
    >
      <span className="cp-fader-text" aria-hidden="true">
        {caption}
      </span>
      {/* Darken the handle only where it crosses a caption. */}
      <span className="cp-fader-text cp-fader-ink" aria-hidden="true">
        {caption}
      </span>
      <input
        {...input}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.valueAsNumber)}
      />
    </div>
  )
}
