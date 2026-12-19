// Paths are product routes. Only keys in this registry can be loaded in the frame.
const stage = '/sing/one?panel='
type State = [label:string, path:string]
function example(group:string, id:string, title:string, source:string, hint:string, ...variants:State[]) {
  return {group,id,title,source,hint, states: variants.map(([label,path])=>({
    label,path,key:id+'/'+label.toLowerCase().replace(/[^a-z0-9]+/g,'-')
  }))}
}

export const examples = [
example('Performance','mixer','Vocal mix','Player','Press play to hear the four synth tracks. Drag a level, solo a track with its icon or switch presets.',
  ['Guide',stage+'mixer'],['Original',stage+'mixer'],['Karaoke',stage+'mixer'],['Instrumental',stage+'mixer'],['Custom',stage+'mixer']),
example('Performance','lyrics','Synced lyrics','Player','Press play or seek on the timeline to follow the words, count-in and handoff between singers.',
  ['Count-in',stage+'closed'],['Mid-line',stage+'closed'],['Next singer',stage+'closed'],['Solo',stage+'closed'],['No lyrics',stage+'closed']),
example('Performance','players','Lead parts','LeadParts','Expand Lead parts to assign colors, swap singers or listen to a part on its own.',
  ['By player',stage+'mixer'],['By part',stage+'mixer'],['Four parts',stage+'mixer']),
example('Performance','queue','Play queue','Queue','Drag songs by the grip, jump back to a played song or add a suggestion.',
  ['Up next','/sing/one?queue=up'],['Suggestions','/sing/one?queue=suggestions'],['Search','/sing/one?queue=search&find=night'],['Empty','/sing/one?queue=up'],['Mini player','/songs?queue=up']),
example('Performance','feedback','Song feedback','Feedback','Select an issue, add a note and send a sample report. The timestamp follows playback.',
  ['Report',stage+'feedback'],['Reported',stage+'feedback'],['Edit lyrics',stage+'editor']),
example('Performance','devices','Audio devices','DeviceControls','Try the speaker test and input selector. The microphone uses a generated signal inside this preview.',
  ['On stage',stage+'devices'],['In library','/songs?panel=devices'],['Permission denied',stage+'devices']),
example('Performance','credits','Recording credits','RecordingCredits','Explore the sources for a recording or return to the stage.',
  ['Aligned',stage+'credits'],['Draft',stage+'credits']),
example('Library','songs','Song rows','main','Like songs, sort the list, open the row menu or add tracks to the queue.',
  ['All','/songs'],['Liked','/liked'],['Recently played','/recent'],['Empty','/liked']),
example('Library','discovery','Spotlight and shelves','main','Browse the carousel and shelves, or pick an artist to explore the sample catalog.',
  ['Home','/'],['Explore','/explore'],['Offline','/explore']),
example('Library','search','Search and filters','Popularity','Search for “night”, change the sort order and compare local and catalog matches.',
  ['All','/search?q=night'],['Library','/search?q=night&scope=library'],['Music catalog','/search?q=night&scope=music'],['Videos','/search?q=night&scope=videos'],['No results','/search?q=zzz']),
example('Library','playlists','Playlist library','PlaylistLibrary','Rename a playlist, change the song order or make a new collection.',
  ['Populated','/playlists/sample'],['Empty','/playlists/sample'],['Create','/songs?dialog=new-playlist']),
example('Library','picker','Playlist picker','PlaylistPicker','Save the current song to one or more playlists, or create one on the spot.',
  ['On stage',stage+'playlists'],['Dialog','/songs?dialog=playlists&song=one'],['No playlists',stage+'playlists']),
example('Requests','progress','Preparation and repairs','Preparation','Watch a job advance, prioritize a waiting song or retry an interrupted request.',
  ['Processing','/requests'],['Repairs','/requests'],['Failed','/requests'],['Backoff','/requests'],['Completed','/requests/completed'],['Empty','/requests']),
example('Requests','dialogs','Song dialogs','Dialogs','Inspect a song or try an import. A sample track stands in for any file you choose.',
  ['Details','/songs?dialog=details&song=one'],['Import','/songs?dialog=import'],['About','/songs?dialog=about']),
example('Account','account','Profile and credits','AccountButton','Explore a sample balance and profile. Sign-in, passkeys and real transactions are unavailable here.',
  ['Member',stage+'account'],['Guest',stage+'account'],['No credits',stage+'account'],['Reviewer',stage+'account']),
example('Interface','actions','Buttons and icons','main','Try the button styles and toggle actions. Use the state picker to compare busy and disabled controls.',
  ['Default','/'],['Busy','/'],['Disabled','/']),
example('Interface','fields','Fields and sorting','Popularity','Type to filter the sample list, clear the field and change how results are ranked.',
  ['Default','/'],['Filled','/'],['No results','/']),
]
export function lookup(key:string) {
 const [id] = key.split('/')
 const item = examples.find(item=>item.id===id) ?? examples[0]
 const state = item.states.find(state=>state.key===key) ?? item.states[0]
 return {item, state}
}
