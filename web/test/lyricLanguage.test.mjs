import { test } from 'node:test'
import assert from 'node:assert/strict'
import { languageFromNote, lyricLanguage } from '../src/lyricLanguage.ts'

test('only an affirmative language request overrides the draft', () => {
  assert.equal(languageFromNote('lyrics in english, should be in Croatian'), 'hr')
  assert.equal(languageFromNote('Treba biti na hrvatskom jeziku.'), 'hr')
  assert.equal(languageFromNote('Treba na engleskom'), 'en')
  for (const note of ['English lyrics', 'not in Croatian', 'should not be in Croatian',
    'should be English, should be Croatian', 'should be in constructor'])
    assert.equal(languageFromNote(note), undefined)
  assert.ok(lyricLanguage('hr'))
  for (const invalid of ['constructor', 'auto', '', 1, null]) assert.ok(!lyricLanguage(invalid))
})
