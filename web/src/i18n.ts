import { useSyncExternalStore } from 'react'
import common from './locales/common.ts'
import app from './locales/app.ts'
import account from './locales/account.ts'
import errors from './locales/errors.ts'
import library from './locales/library.ts'
import player from './locales/player.ts'
import requests from './locales/requests.ts'
import browse from './locales/browse.ts'
import metadata from './locales/metadata.ts'
import party from './locales/party.ts'

export const languages = { en: 'English', hr: 'Hrvatski' } as const
type Language = keyof typeof languages
type Preference = 'auto' | Language
const storageKey = 'pjevo.language'

function supported(code: string): code is Language {
  return Object.hasOwn(languages, code)
}

export function browserLanguage(
  preferences: readonly string[] = [],
  fallback?: string,
): Language {
  for (const tag of preferences.length ? preferences : [fallback ?? '']) {
    const code = tag.split(/[-_]/, 1)[0].toLowerCase()
    if (supported(code)) return code
  }
  return 'en'
}

function readPreference(): Preference {
  try {
    const code = localStorage.getItem(storageKey)
    if (code && supported(code)) return code
  } catch {
    // Storage can be blocked even when the library is available.
  }
  return 'auto'
}

// Keep the preference separate from the resolved language. Selecting English on
// an English browser still needs to pin the language when the browser changes.
let state: { preference: Preference; language: Language } = {
  preference: 'auto',
  language: 'en',
}
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const snapshot = () => state
export const getLanguage = () => state.language
export const useLanguage = () => useSyncExternalStore(subscribe, getLanguage)
export const useLanguageSettings = () => useSyncExternalStore(subscribe, snapshot)

function apply(preference: Preference) {
  const language =
    preference === 'auto'
      ? browserLanguage(navigator.languages, navigator.language)
      : preference
  document.documentElement.lang = language
  if (state.language === language && state.preference === preference) return
  state = { preference, language }
  for (const listener of listeners) listener()
}

// Called once by the app before bootstrap. The isolated brand examples keep
// their English fixtures and never read the visitor's language setting.
export function initLanguage() {
  apply(readPreference())
  window.addEventListener('languagechange', () => apply(state.preference))
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey || event.key === null) apply(readPreference())
  })
}

export function setLanguagePreference(value: string) {
  if (value !== 'auto' && !supported(value)) return
  try {
    if (value === 'auto') localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, value)
  } catch {
    // Still switch this tab if the browser blocks writes.
  }
  apply(value)
}

// English is the source text. Only plural entries with distinct Croatian
// forms need a tuple, ordered [few, other]. The singular entry supplies "one".
const hr = { ...common, ...app, ...account, ...errors, ...library, ...player, ...requests, ...browse, ...metadata, ...party }
export type MessageKey = keyof typeof hr
type Values = Record<string, string | number>
const pluralRules = new Intl.PluralRules('hr')
function format(message: string, values?: Values) {
  if (!values) return message
  return message.replace(/\{(\w+)\}/g, (token, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : token,
  )
}

export function t(key: MessageKey, values?: Values): string {
  const message = state.language === 'hr' ? (hr[key] ?? key) : key
  return format(typeof message === 'string' ? message : message[1], values)
}

// For status text and error messages supplied by the server. Unknown messages
// (including provider diagnostics) must remain readable.
export function tIfKnown(message: string): string {
  return Object.hasOwn(hr, message) ? t(message as MessageKey) : message
}

export function plural(
  count: number,
  one: MessageKey,
  other: MessageKey,
  values?: Values,
): string {
  const params = { ...values, count }
  if (state.language === 'en') return format(count === 1 ? one : other, params)
  const rule = pluralRules.select(count)
  if (rule === 'one') return t(one, params)
  const forms = hr[other]
  return format(typeof forms === 'string' ? forms : forms[rule === 'few' ? 0 : 1], params)
}
