import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Coins,
  Infinity as Unlimited,
  ChevronLeft,
  ChevronRight,
  UserRound,
  KeyRound,
  History,
  Monitor,
  ShieldCheck,
  ThumbsUp,
  X,
  Check,
  ArrowDownToLine,
  LogOut,
} from 'lucide-react'
import {
  account,
  accountCall,
  passkey,
  reloadAccount,
  syncSettings,
  updateAccount,
  type Account,
} from './account'
import { ReviewReports, type Issue, timeLabel } from './ReviewReports'
import './account.css'

type Details = Account & {
  ledger: { id: string; at: number; reason: string; title?: string; amount: number }[]
  keys: { id: string; created: number }[]
  sessions: { id: string; device: string; expires: number }[]
  reports: Issue[]
  inbox?: Issue[]
}
const tabs = {
  Profile: UserRound,
  'Credit history': History,
  Contributions: ThumbsUp,
  Passkeys: KeyRound,
  Devices: Monitor,
  Privacy: ShieldCheck,
  'Review reports': Check,
}
type Tab = keyof typeof tabs
function subscribe(fn: () => void) {
  window.addEventListener('pjevo:balance', fn)
  return () => window.removeEventListener('pjevo:balance', fn)
}
const date = (n: number) =>
  new Date(n).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
export function AccountDock({ close }: { close: () => void }) {
  const me = useSyncExternalStore(subscribe, account)
  if (!me) return null
  return (
    <aside aria-label="Pjevo account" className="cp-mix ac-panel ac-singing">
      <Settings me={me} close={close} />
    </aside>
  )
}
type Props = { stage?: false } | { stage: true; expanded: boolean; onToggle: () => void }
export function AccountButton(props: Props) {
  const { stage } = props
  const toggle = useRef<() => void>(() => {})
  toggle.current = () => {
    if (props.stage) {
      if (!props.expanded) props.onToggle()
    } else panel.current?.showPopover()
  }
  const me = useSyncExternalStore(subscribe, account)
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [earned, setEarned] = useState(0)
  useEffect(() => {
    if (!me) return
    let timer: number
    const prompt = () => toggle.current()
    const reward = (event: Event) => {
      setEarned((event as CustomEvent<number>).detail)
      clearTimeout(timer)
      timer = window.setTimeout(() => setEarned(0), 4500)
    }
    window.addEventListener('pjevo:account', prompt)
    window.addEventListener('pjevo:earned', reward)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pjevo:account', prompt)
      window.removeEventListener('pjevo:earned', reward)
    }
  }, [me?.id])
  if (!me) return null
  const unlimited = me.balance.unlimited
  const balanceLabel = unlimited ? 'Unlimited credits' : me.balance.available + ' available'
  return (
    <>
      <button
        className={
          'ac-trigger' +
          (stage ? ' ac-stage' : '') +
          (unlimited ? ' ac-unlimited' : me.balance.available <= 5 ? ' ac-low' : '')
        }
        title={
          me.name +
          ' · ' +
          (unlimited
            ? 'Unlimited reviewer credits'
            : me.balance.available + ' credits available')
        }
        aria-label={'Account and credits, ' + balanceLabel}
        aria-expanded={props.stage ? props.expanded : open}
        onClick={props.stage ? props.onToggle : undefined}
        popoverTarget={stage ? undefined : 'account-menu'}
      >
        {unlimited ? (
          <Unlimited size={26} strokeWidth={2.5} aria-hidden />
        ) : (
          <>
            <Coins size={16} />
            {me.balance.available}
          </>
        )}
        {!stage && <span>{me.avatar}</span>}
      </button>
      {!!earned && (
        <div className="ac-toast" role="status">
          +{earned} credits earned · Report approved
        </div>
      )}
      {!stage && (
        <div
          id="account-menu"
          ref={panel}
          popover="auto"
          role="dialog"
          aria-label="Pjevo account"
          className="ac-panel"
          onToggle={(e) => setOpen(e.currentTarget.matches(':popover-open'))}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {open && <Settings me={me} close={() => panel.current?.hidePopover()} />}
        </div>
      )}
    </>
  )
}
function Settings({ me, close }: { me: Account; close: () => void }) {
  const [tab, setTab] = useState<Tab>()
  const [data, setData] = useState<Details>()
  const [codes, setCodes] = useState<string[]>([])
  const [name, setName] = useState(me.name)
  const [avatar, setAvatar] = useState(me.avatar)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [remove, setRemove] = useState(false)
  const [recover, setRecover] = useState(false)
  async function load() {
    const details = await accountCall<Details>('account')
    setData(details)
    updateAccount(details)
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      await fn()
    } catch (err) {
      setMessage((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void run(load)
  }, [])
  async function verify() {
    if (me.registered && Date.now() - me.verified >= 285000) await passkey(false)
  }
  async function auth(create: boolean) {
    if (create) await verify()
    const result = await passkey(create)
    if (result.codes.length) {
      await load()
      setCodes(result.codes)
    } else if (!me.registered) reloadAccount()
    else {
      await load()
      setMessage(create ? 'Passkey added' : 'Passkey verified')
    }
  }
  function security(action: string, id?: string) {
    void run(async () => {
      await syncSettings()
      if (action !== 'logout') await verify()
      const result = await accountCall<{ codes: string[] }>('account/security', { action, id })
      if (action === 'logout' || action === 'delete') {
        reloadAccount()
        return
      }
      if (result.codes.length) setCodes(result.codes)
      await load()
    })
  }
  function review(id: string, approve: boolean) {
    void run(async () => {
      await accountCall('account/review', { id, approve })
      await load()
    })
  }
  async function download() {
    await verify()
    const value = await accountCall<unknown>('account/export')
    const link = document.createElement('a')
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
    )
    link.download = 'pjevo-account.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const b = me.balance
  const guest = !me.registered
  const numeric = location.hostname === '127.0.0.1'
  return (
    <>
      <div className="ac-row ac-head">
        {tab && !codes.length && (
          <button
            aria-label="Back to account"
            onClick={() => {
              setTab(undefined)
              setMessage('')
              setRemove(false)
            }}
          >
            <ChevronLeft size={18} />
          </button>
        )}
        <strong>
          {codes.length ? 'Save your recovery codes' : (tab ?? me.avatar + '  ' + me.name)}
        </strong>
        <button aria-label="Close account" onClick={close}>
          <X size={18} />
        </button>
      </div>
      <fieldset disabled={busy}>
        {codes.length > 0 ? (
          <>
            <p>
              Each code signs you in once. Store them somewhere safe. They are only shown here.
            </p>
            <div className="ac-codes">
              {codes.map((c) => (
                <code key={c}>{c}</code>
              ))}
            </div>
            <button
              className="ac-main"
              onClick={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(codes.join('\n'))
                  setMessage('Copied')
                })
              }
            >
              Copy codes
            </button>
            <button
              onClick={() => {
                setCodes([])
                setMessage('')
              }}
            >
              I’ve saved my codes
            </button>
          </>
        ) : !tab ? (
          <>
            <div className="ac-wallet">
              {b.unlimited ? (
                <div className="ac-row ac-infinity">
                  <Unlimited size={32} strokeWidth={2.5} /> Unlimited credits
                </div>
              ) : (
                <>
                  <div className="ac-row">
                    <strong>{b.available}</strong> available <Coins size={18} />
                  </div>
                  <div className="ac-row">
                    Monthly credits{' '}
                    <b>
                      {b.monthly} / {b.allowance}
                    </b>
                  </div>
                  <progress value={b.monthly} max={b.allowance} />
                  <small>
                    Resets {date(b.reset)} ·{' '}
                    {new Date(b.reset).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </small>
                </>
              )}
              <div className="ac-row">
                Earned · Never expire <b>{b.earned}</b>
              </div>
              {!!b.purchased && (
                <div className="ac-row">
                  Purchased <b>{b.purchased}</b>
                </div>
              )}
              {!!b.reserved && (
                <div className="ac-row">
                  Reserved <b>{b.reserved}</b>
                </div>
              )}
              <small>
                {b.unlimited
                  ? 'Reviewer · Unlimited plays and requests'
                  : '1 per play · 10 per new song · +2 per approved issue'}
              </small>
            </div>
            {!b.unlimited && b.available <= 5 && (
              <strong className="ac-warning">
                {b.available ? b.available + ' credits left' : 'No credits available'}
                {guest ? ' · Get 100 free each month' : ''}
              </strong>
            )}
            {guest && (
              <>
                {numeric ? (
                  <a href={location.href.replace('127.0.0.1', 'localhost')}>
                    Open localhost to use passkeys
                  </a>
                ) : (
                  <>
                    <button className="ac-main" onClick={() => void run(() => auth(true))}>
                      <KeyRound size={17} />
                      Create account with passkey
                    </button>
                    <button onClick={() => void run(() => auth(false))}>
                      Sign in with a passkey
                    </button>
                  </>
                )}
                {!recover ? (
                  <button onClick={() => setRecover(true)}>Use recovery code</button>
                ) : (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      void run(async () => {
                        await syncSettings()
                        await accountCall('account/recover', { code })
                        reloadAccount()
                      })
                    }}
                  >
                    <input
                      required
                      autoComplete="off"
                      placeholder="Recovery code"
                      aria-label="Recovery code"
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                    <button type="submit">Recover account</button>
                  </form>
                )}
              </>
            )}
            {(Object.keys(tabs) as Tab[]).map((t) => {
              if (
                (guest && ['Passkeys', 'Devices'].includes(t)) ||
                (t === 'Review reports' && !me.reviewer)
              )
                return null
              const Icon = tabs[t]
              return (
                <button
                  key={t}
                  className="ac-nav"
                  onClick={() => {
                    setTab(t)
                    setMessage('')
                  }}
                >
                  <Icon size={16} />
                  {t}
                  <ChevronRight size={14} />
                </button>
              )
            })}
            {!guest && (
              <button onClick={() => security('logout')}>
                <LogOut size={15} />
                Sign out
              </button>
            )}
          </>
        ) : tab === 'Profile' ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                updateAccount(await accountCall<Account>('account', { name, avatar }))
                setTab(undefined)
              })
            }}
          >
            <label>
              Display name
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={40}
                required
              />
            </label>
            <div className="ac-row">
              {['🎤', '🎸', '🎹', '🎧', '🪩', '⭐'].map((v) => (
                <button
                  type="button"
                  key={v}
                  onClick={() => setAvatar(v)}
                  aria-pressed={avatar === v}
                >
                  {v}
                </button>
              ))}
            </div>
            <button className="ac-main">Save profile</button>
            <small>Account ID · {me.id}</small>
          </form>
        ) : tab === 'Credit history' ? (
          <>
            {data?.ledger.map((item) => (
              <div className="ac-row" key={item.id}>
                <div>
                  {item.reason}
                  <small>{[item.title, date(item.at)].filter(Boolean).join(' · ')}</small>
                </div>
                <b>
                  {item.amount > 0 ? '+' : ''}
                  {item.amount || '✓'}
                </b>
              </div>
            ))}
          </>
        ) : tab === 'Passkeys' ? (
          <>
            {data?.keys.map((k, i) => (
              <div className="ac-row" key={k.id}>
                <div>
                  Passkey {i + 1}
                  <small>{date(k.created)}</small>
                </div>
                {data.keys.length > 1 && (
                  <button onClick={() => security('remove', k.id)}>Remove</button>
                )}
              </div>
            ))}
            <button className="ac-main" onClick={() => void run(() => auth(true))}>
              Add passkey
            </button>
            <button onClick={() => security('codes')}>Replace recovery codes</button>
          </>
        ) : tab === 'Devices' ? (
          <>
            {data?.sessions.map((s) => (
              <div key={s.id}>
                <strong>{s.id === me.session ? 'This device' : 'Signed in'}</strong>
                <small>{s.device}</small>
                <small>Expires {date(s.expires)}</small>
                {s.id !== me.session && (
                  <button onClick={() => security('revoke', s.id)}>Sign out device</button>
                )}
              </div>
            ))}
          </>
        ) : tab === 'Privacy' ? (
          <>
            <button onClick={() => void run(download)}>
              <ArrowDownToLine size={16} />
              Export my data
            </button>
            {remove && (
              <p>
                This permanently deletes your account, credits, history and playlists. Shared
                recordings stay in the library.
              </p>
            )}
            <button
              className="ac-danger"
              onClick={() => (remove ? security('delete') : setRemove(true))}
            >
              {remove ? 'Confirm deletion' : 'Delete account'}
            </button>
          </>
        ) : tab === 'Review reports' ? (
          <ReviewReports issues={data?.inbox} review={review} />
        ) : (
          <>
            <p>Earn 2 permanent credits for the first approved report of each issue.</p>
            {data && !data.reports.length && <small>No reports yet</small>}
            {data?.reports.map((i) => (
              <div key={i.id}>
                <strong>{i.title}</strong>
                <small>
                  {i.reason.replaceAll('_', ' ')}{' '}
                  {i.position != null ? ' · ' + timeLabel(i.position) : ''} ·{' '}
                  {i.status === 'approved' ? '+2 earned' : i.status}
                </small>
                {i.note && <p>{i.note}</p>}
              </div>
            ))}
          </>
        )}
      </fieldset>
      {message && <p role="status">{message}</p>}
    </>
  )
}
