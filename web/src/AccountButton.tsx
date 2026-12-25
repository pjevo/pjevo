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
import { preparing } from './reviewAudio'
import { api } from './api'
import { reasonLabels } from './Feedback'
import { lyricLanguages } from './lyricLanguage.ts'
import { getLanguage, t, tIfKnown } from './i18n.ts'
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
  new Date(n).toLocaleDateString(getLanguage(), {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
export function AccountDock({ close }: { close: () => void }) {
  const me = useSyncExternalStore(subscribe, account)
  if (!me) return null
  return (
    <aside aria-label={t('Pjevo account')} className="cp-mix ac-panel ac-singing">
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
  const balanceLabel = unlimited
    ? t('Unlimited credits')
    : t('{count} available', { count: me.balance.available })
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
            ? t('Unlimited reviewer credits')
            : t('{count} credits available', { count: me.balance.available }))
        }
        aria-label={t('Account and credits, {balance}', { balance: balanceLabel })}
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
          {t('+{count} credits earned · Report approved', { count: earned })}
        </div>
      )}
      {!stage && (
        <div
          id="account-menu"
          ref={panel}
          popover="auto"
          role="dialog"
          aria-label={t('Pjevo account')}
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
  // The account response includes history, so refresh the queue sparingly
  // and only while a reviewer has it open. An open preview polls separately.
  useEffect(() => {
    if (busy || tab !== 'Review reports') return
    if (!data?.inbox?.some((i) => preparing(i.recordingStatus))) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    async function refresh() {
      if (!document.hidden) {
        try {
          const { inbox } = await api<Details>('account', { signal, cache: 'no-store' })
          if (!signal.aborted && inbox) {
            setData((current) => current && { ...current, inbox })
            return
          }
        } catch {
          // A transient failure leaves the last known statuses on screen.
        }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 30000)
    }
    timer = window.setTimeout(refresh, 30000)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [tab, busy, data?.inbox])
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
            aria-label={t('Back to account')}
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
          {codes.length
            ? t('Save your recovery codes')
            : tab
              ? t(tab)
              : me.avatar + '  ' + me.name}
        </strong>
        <button aria-label={t('Close account')} onClick={close}>
          <X size={18} />
        </button>
      </div>
      <fieldset disabled={busy}>
        {codes.length > 0 ? (
          <>
            <p>
              {t(
                'Each code signs you in once. Store them somewhere safe. They are only shown here.',
              )}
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
              {t('Copy codes')}
            </button>
            <button
              onClick={() => {
                setCodes([])
                setMessage('')
              }}
            >
              {t('I’ve saved my codes')}
            </button>
          </>
        ) : !tab ? (
          <>
            <div className="ac-wallet">
              {b.unlimited ? (
                <div className="ac-row ac-infinity">
                  <Unlimited size={32} strokeWidth={2.5} /> {t('Unlimited credits')}
                </div>
              ) : (
                <>
                  <div className="ac-row">
                    <strong>{b.available}</strong> {t('available')} <Coins size={18} />
                  </div>
                  <div className="ac-row">
                    {t('Monthly credits')}{' '}
                    <b>
                      {b.monthly} / {b.allowance}
                    </b>
                  </div>
                  <progress value={b.monthly} max={b.allowance} />
                  <small>
                    {t('Resets {date}', { date: date(b.reset) })} ·{' '}
                    {new Date(b.reset).toLocaleTimeString(getLanguage(), {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </small>
                </>
              )}
              <div className="ac-row">
                {t('Earned · Never expire')} <b>{b.earned}</b>
              </div>
              {!!b.purchased && (
                <div className="ac-row">
                  {t('Purchased')} <b>{b.purchased}</b>
                </div>
              )}
              {!!b.reserved && (
                <div className="ac-row">
                  {t('Reserved')} <b>{b.reserved}</b>
                </div>
              )}
              <small>
                {b.unlimited
                  ? t('Reviewer · Unlimited plays and requests')
                  : t('1 per play · 10 per new song · +2 per approved issue')}
              </small>
            </div>
            {!b.unlimited && b.available <= 5 && (
              <strong className="ac-warning">
                {b.available
                  ? t('{count} credits left', { count: b.available })
                  : t('No credits available')}
                {guest ? ' · ' + t('Get 100 free each month') : ''}
              </strong>
            )}
            {guest && (
              <>
                {numeric ? (
                  <a href={location.href.replace('127.0.0.1', 'localhost')}>
                    {t('Open localhost to use passkeys')}
                  </a>
                ) : (
                  <>
                    <button className="ac-main" onClick={() => void run(() => auth(true))}>
                      <KeyRound size={17} />
                      {t('Create account with passkey')}
                    </button>
                    <button onClick={() => void run(() => auth(false))}>
                      {t('Sign in with a passkey')}
                    </button>
                  </>
                )}
                {!recover ? (
                  <button onClick={() => setRecover(true)}>{t('Use recovery code')}</button>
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
                      placeholder={t('Recovery code')}
                      aria-label={t('Recovery code')}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                    <button type="submit">{t('Recover account')}</button>
                  </form>
                )}
              </>
            )}
            {(Object.keys(tabs) as Tab[]).map((item) => {
              if (
                (guest && ['Passkeys', 'Devices'].includes(item)) ||
                (item === 'Review reports' && !me.reviewer)
              )
                return null
              const Icon = tabs[item]
              return (
                <button
                  key={item}
                  className="ac-nav"
                  onClick={() => {
                    setTab(item)
                    setMessage('')
                  }}
                >
                  <Icon size={16} />
                  {t(item)}
                  <ChevronRight size={14} />
                </button>
              )
            })}
            {!guest && (
              <button onClick={() => security('logout')}>
                <LogOut size={15} />
                {t('Sign out')}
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
              {t('Display name')}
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
            <button className="ac-main">{t('Save profile')}</button>
            <small>
              {t('Account ID')} · {me.id}
            </small>
          </form>
        ) : tab === 'Credit history' ? (
          <>
            {data?.ledger.map((item) => (
              <div className="ac-row" key={item.id}>
                <div>
                  {tIfKnown(item.reason)}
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
                  {t('Passkey {number}', { number: i + 1 })}
                  <small>{date(k.created)}</small>
                </div>
                {data.keys.length > 1 && (
                  <button onClick={() => security('remove', k.id)}>{t('Remove')}</button>
                )}
              </div>
            ))}
            <button className="ac-main" onClick={() => void run(() => auth(true))}>
              {t('Add passkey')}
            </button>
            <button onClick={() => security('codes')}>{t('Replace recovery codes')}</button>
          </>
        ) : tab === 'Devices' ? (
          <>
            {data?.sessions.map((s) => (
              <div key={s.id}>
                <strong>{s.id === me.session ? t('This device') : t('Signed in')}</strong>
                <small>{s.device}</small>
                <small>{t('Expires {date}', { date: date(s.expires) })}</small>
                {s.id !== me.session && (
                  <button onClick={() => security('revoke', s.id)}>
                    {t('Sign out device')}
                  </button>
                )}
              </div>
            ))}
          </>
        ) : tab === 'Privacy' ? (
          <>
            <button onClick={() => void run(download)}>
              <ArrowDownToLine size={16} />
              {t('Export my data')}
            </button>
            {remove && (
              <p>
                {t(
                  'This permanently deletes your account, credits, history and playlists. Shared recordings stay in the library.',
                )}
              </p>
            )}
            <button
              className="ac-danger"
              onClick={() => (remove ? security('delete') : setRemove(true))}
            >
              {remove ? t('Confirm deletion') : t('Delete account')}
            </button>
          </>
        ) : tab === 'Review reports' ? (
          <ReviewReports issues={data?.inbox} review={review} />
        ) : (
          <>
            <p>{t('Earn 2 permanent credits for the first approved report of each issue.')}</p>
            {data && !data.reports.length && <small>{t('No reports yet')}</small>}
            {data?.reports.map((i) => (
              <div key={i.id}>
                <strong>{i.title}</strong>
                <small>
                  {reasonLabels[i.reason]
                    ? t(reasonLabels[i.reason])
                    : i.reason.replaceAll('_', ' ')}{' '}
                  {i.targetLanguage && ' · ' + lyricLanguages[i.targetLanguage]}
                  {i.position != null ? ' · ' + timeLabel(i.position) : ''} ·{' '}
                  {i.status === 'approved' ? t('+2 earned') : tIfKnown(i.status)}
                </small>
                {i.note && <p>{i.note}</p>}
              </div>
            ))}
          </>
        )}
      </fieldset>
      {message && <p role="status">{tIfKnown(message)}</p>}
    </>
  )
}
