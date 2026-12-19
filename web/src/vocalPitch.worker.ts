import { framePitches } from './vocalPitch'

self.onmessage = ({ data }) => {
  const { samples, rate, offsets } = data
  self.postMessage(framePitches(samples, rate, offsets))
}
