import type { AriaAttributes, CSSProperties, PointerEvent } from 'react'
import { RotateCcwClock } from 'lucide-react'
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

type TimingProps = Omit<Props, 'left' | 'min' | 'max'> & {
  limit: number
  resetLabel: string
}

export function TimingFader({ limit, resetLabel, ...props }: TimingProps) {
  return (
    <div className="cp-delay">
      <button
        type="button"
        className="cp-delay-reset"
        title={resetLabel}
        aria-label={resetLabel}
        onClick={() => props.onChange(0)}
      >
        <RotateCcwClock size={17} aria-hidden="true" />
      </button>
      <Fader {...props} min={-limit} max={limit} />
    </div>
  )
}

// A dragged handle follows the finger. Only presets and remote changes glide.
function hold({ currentTarget }: PointerEvent<HTMLInputElement>) {
  const fader = currentTarget.parentElement!
  const release = () => {
    delete fader.dataset.held
    removeEventListener('pointerup', release)
    removeEventListener('pointercancel', release)
  }
  fader.dataset.held = ''
  addEventListener('pointerup', release)
  addEventListener('pointercancel', release)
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
        onPointerDown={hold}
      />
    </div>
  )
}
