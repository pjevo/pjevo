import { useEffect, useRef, type AriaAttributes, type CSSProperties, type PointerEvent } from 'react'
import { RotateCcwClock } from 'lucide-react'
import { t } from './i18n'
import { maxTimingMs, timingStepMs } from './party'
import './Fader.css'

type Props = Pick<AriaAttributes, 'aria-label' | 'aria-valuetext'> & {
  id?: string
  left?: string
  right: string
  min?: number
  max?: number
  step?: number
  value: number
  onPrepare?: () => void
  onChange: (value: number) => void
}

type TimingProps = Pick<Props, 'id' | 'left' | 'aria-label' | 'value' | 'onChange'> & {
  resetLabel: string
}

export function TimingFader({ resetLabel, ...props }: TimingProps) {
  const ms = props.value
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
      <Fader
        {...props}
        min={-maxTimingMs}
        max={maxTimingMs}
        step={timingStepMs}
        right={`${ms > 0 ? '+' : ''}${ms} ms`}
        aria-valuetext={ms === 0
          ? '0 ms'
          : t(ms < 0 ? '{ms} ms earlier' : '{ms} ms later', { ms: Math.abs(ms) })}
      />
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
  onPrepare,
  onChange,
  ...input
}: Props) {
  const hover = useRef<number | undefined>(undefined)
  const cancelHover = () => window.clearTimeout(hover.current)
  useEffect(() => cancelHover, [])
  function prepare() {
    cancelHover()
    onPrepare?.()
  }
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
        aria-label={left}
        {...input}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.valueAsNumber)}
        onPointerEnter={(event) => {
          if (onPrepare && event.pointerType === 'mouse' && !event.buttons)
            hover.current = window.setTimeout(prepare, 100)
        }}
        onPointerLeave={cancelHover}
        onFocus={prepare}
        onPointerDown={(event) => {
          prepare()
          hold(event)
        }}
      />
    </div>
  )
}
