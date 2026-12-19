import { lookup } from './examples'
import { previewFetch } from './fixtures'

function memoryStore(): Storage {
 const store=new Map<string,string>()
 return {
  get length(){return store.size},
  key:(i:number)=>[...store.keys()][i]??null,
  getItem:(k:string)=>store.get(k)??null,
  setItem:(k:string,v:string)=>{store.set(k,String(v))},
  removeItem:(k:string)=>{store.delete(k)},
  clear:()=>store.clear(),
 }
}

function sampleDevices(denied:boolean){
 return Object.assign(new EventTarget(),{
  async enumerateDevices(){
   return [{kind:'audioinput',label:'Studio mic',deviceId:'studio'},{kind:'audioinput',label:'Headset mic',deviceId:'headset'}]
  },
  async getUserMedia(constraints:MediaStreamConstraints){
    if(denied)throw new DOMException('Preview only','NotAllowedError')
    const ctx=new AudioContext()
    const stream=ctx.createMediaStreamDestination()
    const tone=ctx.createOscillator(),gain=ctx.createGain()
    tone.frequency.value=JSON.stringify(constraints).includes('headset')?330:220
    gain.gain.value=.055
    tone.connect(gain).connect(stream)
    tone.start()
    void ctx.resume()
    const timer=setInterval(()=>{
      if(!stream.stream.active){clearInterval(timer);void ctx.close();return}
      gain.gain.setTargetAtTime(gain.gain.value>.03?.009:.055,ctx.currentTime,.1)
    },400)
    return stream.stream
  }
 })
}

function setup(key:string){
 const store=memoryStore()
 function seed(k:string,value:unknown){store.setItem('pjevo.'+k,JSON.stringify(value))}
 const empty=key==='queue/empty'
 seed('queue',empty?[]:['two','three','four'])
 seed('current','one')
 seed('history',empty?[]:['five','six'])
 seed('roster',{enabled:key==='players/by-player'||key==='lyrics/next-singer',names:['Mia','Luka'],colors:[0,1]})
 const levels:Record<string,number[]>={
  'mixer/original':[100,100,100,100],
  'mixer/instrumental':[0,0,100,0],
  'mixer/karaoke':[0,100,100,100],
  'mixer/custom':[63,42,90,16],
 }
 ;(levels[key]??[25,100,100,100]).forEach((value,i)=>seed('level.'+i,value))
 // Install boundaries before importing any product module with startup effects.
 Object.defineProperties(window,{
   localStorage:{value:store},sessionStorage:{value:memoryStore()},fetch:{value:previewFetch(key)},
 })
 Object.defineProperties(navigator,{
  mediaSession:{value:undefined},locks:{value:undefined},credentials:{value:undefined},
  mediaDevices:{value:sampleDevices(key==='devices/permission-denied')}
 })
 window.addEventListener('storage',e=>{if(e.isTrusted)e.stopImmediatePropagation()})
 // Keep in-app navigation, but don't follow links out of the preview.
 document.addEventListener('click',e=>{
   const anchor=e.target instanceof Element?e.target.closest('a'):null
   if(anchor&&!anchor.download)e.preventDefault()
 })
 if(import.meta.env.DEV){
  const host=window.parent as Window & Record<string,unknown>
  Object.assign(window,{$RefreshReg$:host.$RefreshReg$,$RefreshSig$:host.$RefreshSig$,__vite_plugin_react_preamble_installed__:true})
 }
}

function initialState(key:string){
 const time=key==='lyrics/mid-line'?7.1:key==='lyrics/next-singer'?9:0
 if(!time&&!key.startsWith('players/'))return
 // Wait for the real audio decoder. Drive the same controls a singer would use.
 const observer=new MutationObserver(()=>{
   const slider=document.querySelector<HTMLInputElement>('.cp-seek:enabled')
   if(!slider)return
   if(time){
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set?.call(slider,String(time))
     slider.dispatchEvent(new Event('input',{bubbles:true}))
   }else{
    const panel=document.querySelector<HTMLDetailsElement>('details.cp-parts')
    if(!panel)return
    panel.open=true
   }
   observer.disconnect()
 })
 observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['disabled']})
}

const key=document.documentElement.dataset.pjevoExample!
if(window===window.parent || location.href!=='about:srcdoc'|| lookup(key).state.key!==key)throw new Error('Invalid component preview')
setup(key)
initialState(key)
if(lookup(key).item.group==='Interface')void import('./Controls')
else void import('../../main')
