import { useLayoutEffect, useState, type CSSProperties, type SyntheticEvent } from 'react'
import { sampleCover } from './coverAccent'

type Loaded = { src: string; accent?: string; failed?: boolean }

// Use the visible thumbnail's decoder. Keep the last resolved palette until
// the next image arrives so a slow load doesn't flash the default color.
export function useCoverTheme(src?: string | null) {
  const [loaded, setLoaded] = useState<Loaded>()
  useLayoutEffect(() => {
    if (!src) setLoaded(undefined)
  }, [src])
  const image =
    src && !(loaded?.src === src && loaded.failed)
      ? {
          src,
          onLoad: ({ currentTarget }: SyntheticEvent<HTMLImageElement>) => {
            if (currentTarget.isConnected)
              setLoaded({ src, accent: sampleCover(currentTarget) })
          },
          onError: ({ currentTarget }: SyntheticEvent<HTMLImageElement>) => {
            if (currentTarget.isConnected) setLoaded({ src, failed: true })
          },
        }
      : null
  return {
    image,
    background: src && !loaded?.failed ? loaded?.src : undefined,
    style: { '--cover-accent': src ? loaded?.accent : undefined } as CSSProperties,
  }
}

export function AmbientCover({ src }: { src?: string }) {
  const [current, setCurrent] = useState(src)
  const [previous, setPrevious] = useState<string>()
  useLayoutEffect(() => {
    if (src === current) return
    setPrevious(
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ? undefined : current,
    )
    setCurrent(src)
  }, [src, current])
  return (
    <div className="cp-ambient" aria-hidden="true">
      {previous && (
        <img
          key={previous}
          src={previous}
          alt=""
          className="cp-outgoing"
          onAnimationEnd={() => setPrevious(undefined)}
        />
      )}
      {current && <img key={current} src={current} alt="" />}
    </div>
  )
}
