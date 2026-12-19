import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, Download } from 'lucide-react'

export const kit = '/brand-assets/pjevo-logo-kit.zip'

export function DownloadLink({
  href,
  name,
  children,
}: {
  href: string
  name: string
  children: ReactNode
}) {
  return (
    <a className="bg-download" href={href} download={name} aria-label={'Download ' + name}>
      <Download size={15} />
      {children}
    </a>
  )
}

export function CopyButton({
  value,
  label,
  children,
  className = '',
}: {
  value: string
  label: string
  children?: ReactNode
  className?: string
}) {
  const [status, setStatus] = useState('')
  const timeout = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timeout.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setStatus('Copied')
    } catch {
      setStatus('Copy manually')
    }
    window.clearTimeout(timeout.current)
    timeout.current = window.setTimeout(() => setStatus(''), 2200)
  }
  return (
    <button
      className={'bg-copy ' + className}
      type="button"
      aria-label={'Copy ' + label}
      title={'Copy ' + label}
      onClick={copy}
    >
      {children}
      {status === 'Copied' ? <Check size={16} /> : <Copy size={16} />}
      <span className="bg-status" role="status">
        {status}
      </span>
    </button>
  )
}

export function Swatch({ name, value, usage }: { name: string; value: string; usage?: string }) {
  return (
    <CopyButton className="bg-swatch" label={name + ' ' + value} value={value}>
      <span className="bg-sample" style={{ backgroundColor: value }} />
      <strong>{name}</strong>
      <code>{value.toUpperCase()}</code>
      {usage && <small>{usage}</small>}
    </CopyButton>
  )
}
