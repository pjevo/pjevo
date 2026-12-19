import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { test } from 'node:test'
import {
  browserLanguage,
  getLanguage,
  initLanguage,
  plural,
  setLanguagePreference,
  t,
  tIfKnown,
} from '../src/i18n.ts'

test('browser language uses preference order, base language and English fallback', () => {
  assert.equal(browserLanguage(['fr-FR', 'hr-HR', 'en']), 'hr')
  assert.equal(browserLanguage(['en-GB', 'hr']), 'en')
  assert.equal(browserLanguage(['HR-Latn-BA']), 'hr')
  assert.equal(browserLanguage(['hrv', 'de']), 'en')
  assert.equal(browserLanguage(['toString']), 'en')
  assert.equal(browserLanguage([], 'hr-HR'), 'hr')
  assert.equal(browserLanguage(undefined, 'hr'), 'hr')
  assert.equal(browserLanguage([]), 'en')
})

test('all translations preserve the source placeholders and have unique keys', async () => {
  const keys = new Set()
  const tokens = (s) => (s.match(/\{\w+\}/g) ?? []).sort()
  for (const file of await readdir(new URL('../src/locales/', import.meta.url))) {
    if (!file.endsWith('.ts')) continue
    const { default: messages } = await import('../src/locales/' + file)
    for (const [source, translated] of Object.entries(messages)) {
      assert.ok(!keys.has(source), 'Duplicate translation for ' + source)
      keys.add(source)
      if (Array.isArray(translated)) assert.equal(translated.length, 2, source)
      for (const form of [translated].flat()) {
        assert.ok(form.trim(), source)
        assert.deepEqual(tokens(form), tokens(source), source)
      }
    }
  }
})

test('unavailable storage still allows pinning and switching back to automatic', (context) => {
  // Emulate a browser that blocks all storage access. No real preferences are changed.
  const globals = {
    window: new EventTarget(),
    navigator: { languages: ['hr-HR'] },
    document: { documentElement: {} },
    localStorage: {
      getItem() {
        throw new Error('Blocked')
      },
      setItem() {
        throw new Error('Blocked')
      },
      removeItem() {
        throw new Error('Blocked')
      },
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    context.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else delete globalThis[key]
    })
  }
  initLanguage()
  assert.equal(document.documentElement.lang, 'hr')
  const songs = (n) => plural(n, '{count} song', '{count} songs')
  assert.deepEqual([0, 1, 2, 5, 11, 12, 21, 24].map(songs), [
    '0 pjesama',
    '1 pjesma',
    '2 pjesme',
    '5 pjesama',
    '11 pjesama',
    '12 pjesama',
    '21 pjesma',
    '24 pjesme',
  ])
  assert.equal(t('Sing {title}', { title: '$& {title}' }), 'Pjevaj „$& {title}”')
  assert.equal(tIfKnown('The selected file is empty'), 'Odabrana je datoteka prazna')
  assert.equal(tIfKnown('Provider-specific detail'), 'Provider-specific detail')
  assert.equal(tIfKnown('constructor'), 'constructor')
  setLanguagePreference('invalid')
  assert.equal(getLanguage(), 'hr')
  setLanguagePreference('en')
  window.dispatchEvent(new Event('languagechange'))
  assert.equal(document.documentElement.lang, 'en')
  assert.deepEqual([1, 2, 21].map(songs), ['1 song', '2 songs', '21 songs'])
  setLanguagePreference('auto')
  assert.equal(getLanguage(), 'hr')
  navigator.languages = ['en']
  window.dispatchEvent(new Event('languagechange'))
  assert.equal(getLanguage(), 'en')
})
