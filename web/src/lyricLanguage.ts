// Speech recognition uses the language of the recording, independently of
// the app's display language. Each key is a supported Whisper language code.
export const lyricLanguages = {
  hr: 'Hrvatski', en: 'English', bs: 'Bosanski', sr: 'Srpski', sl: 'Slovenščina',
  mk: 'Македонски', de: 'Deutsch', it: 'Italiano', es: 'Español', fr: 'Français',
  pt: 'Português', nl: 'Nederlands', pl: 'Polski', cs: 'Čeština', sk: 'Slovenčina',
  hu: 'Magyar', ro: 'Română', bg: 'Български', sq: 'Shqip', el: 'Ελληνικά',
  tr: 'Türkçe', ru: 'Русский', uk: 'Українська', sv: 'Svenska', da: 'Dansk',
  no: 'Norsk', fi: 'Suomi', ar: 'العربية', hi: 'हिन्दी', ja: '日本語', ko: '한국어',
  zh: '中文',
} as const

export function lyricLanguage(value: unknown): value is keyof typeof lyricLanguages {
  return typeof value === 'string' && Object.hasOwn(lyricLanguages, value)
}

// Legacy reports have no picker. Require an affirmative target rather than
// guessing from a mention of the current (possibly wrong) language.
const aliases: Record<string, keyof typeof lyricLanguages> = {
  croatian: 'hr', hrvatski: 'hr', hrvatskom: 'hr', english: 'en', engleski: 'en', engleskom: 'en',
  serbian: 'sr', srpski: 'sr', srpskom: 'sr', bosnian: 'bs', bosanski: 'bs', bosanskom: 'bs',
  slovenian: 'sl', slovenski: 'sl', slovenskom: 'sl', german: 'de', njemački: 'de', njemačkom: 'de',
  italian: 'it', talijanski: 'it', talijanskom: 'it', spanish: 'es', španjolski: 'es', španjolskom: 'es',
  french: 'fr', francuski: 'fr', francuskom: 'fr',
}
export function languageFromNote(note: string) {
  const targets = new Set<string>()
  for (const match of note.toLowerCase().matchAll(
    /\b(?:should be|must be|needs? to be|treba(?: biti)?|mora biti)\s+(?:(?:in|na)\s+)?(\p{L}+)/gu,
  )) {
    if (Object.hasOwn(aliases, match[1])) targets.add(aliases[match[1]])
  }
  if (targets.size === 1) return [...targets][0]
}
