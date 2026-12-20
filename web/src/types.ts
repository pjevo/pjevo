export type Retry = {
  provider: string
  retryAt: number
  attempt: number
}
export type ArtistCredit = {
  name: string
  id?: string
  aliases?: string[]
  type?: string
}
export type AlbumTrack = {
  title: string
  recordingId?: string
  artist?: string
  disc: number
  track: number
}
export type MusicMetadata = {
  disambiguation?: string
  recordingId?: string
  title?: string
  artist?: string
  artists?: ArtistCredit[]
  album?: string
  albumArtist?: string
  releaseId?: string
  releaseGroupId?: string
  year?: number
  disc?: number
  track?: number
  tracks?: AlbumTrack[]
  duration?: number
  manual?: boolean
}
export type Requester = { id: string; name: string }
export type Song = {
  id: string
  title: string
  artist: string
  artists?: string[]
  album: string
  music?: MusicMetadata
  musicRevision?: string
  musicStatus?: 'matched' | 'unmatched' | 'manual' | 'retry'
  duration: number
  cover: string | null
  catalogSource?: 'video'
  externalId: string | null
  requestedExternalId?: string
  liked: boolean
  createdAt: number
  completedAt?: number
  playedAt: number | null
  plays: number
  listenedMs?: number
  lyricsDraft?: boolean
  hasLyrics: boolean
  instrumental?: boolean
  hasStems: boolean
  vocalVersion?: string
  alignmentVersion?: string
  status: 'ready' | 'processing' | 'failed' | 'requested'
  stage: string
  retry?: Retry
  lyricsStage?: 'unavailable' | 'pending' | 'matching' | 'transcribing' | 'ready' | 'instrumental'
  mixStage?: 'saving' | 'parts' | 'done'
  progress?: number
  etaSeconds?: number
  stageEtaSeconds?: number
  progressRate?: number
  processingPosition?: number
  canPrioritize?: boolean
  requestedByMe?: boolean
  canCancel?: boolean
  hasSource?: boolean
  hasDecoded?: boolean
  downloadProgress?: number
  error: string | null
}
export type Details = Song & {
  opus?: import('./opus').OpusManifest
  recording?: import('./opus').OpusManifest
  audio: { original?: string; lead?: string; backing?: string; instrumental?: string }
  vocalSplit?: { backing: string; doubles: string }
  singers?: {
    count: number
    segments: { start: number; end: number; singer: number; ensemble?: boolean }[]
  }
  lyrics: Line[]
  catalogLyrics?: Line[]
  alignmentModel?: string
  transcriptionModel?: string
  repairCredit?: string
  credit?: string
  lyricsDraft?: boolean
}
export type Line = {
  start: number
  end: number
  text: string
  words?: { start: number; end: number; text: string }[]
}
export type Popularity = {
  viewCount?: number
  countKind?: 'views' | 'plays'
}
export type SearchResult = Popularity & {
  catalogSource?: 'video'
  externalId: string
  title: string
  artist: string
  artists?: string[]
  album?: string
  cover: string | null
  duration: number | null
}
