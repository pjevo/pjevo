import { useState, useEffect, useRef } from 'react'
import {createRoot} from 'react-dom/client'
import { ArrowUpLeft, Check, ChevronDown, Monitor, RotateCcw, Search, Smartphone, X } from 'lucide-react'
import '@fontsource-variable/manrope'
import '../../app.css'
import '../brand.css'
import './components.css'
import { CopyButton } from '../GuideTools'
import {examples, lookup} from './examples'

const groups = [...new Set(examples.map(e=>e.group))]
const selection = ()=>lookup(location.hash.slice(1))

function Catalog({entry}:{entry:string}){
 const [{item,state}, select]=useState(selection)
 const [query, filter]=useState('')
 const [phone, setPhone]=useState(false)
 const [version, reset]=useState(0)
 const index=useRef<HTMLDetailsElement>(null)
 useEffect(()=>{
   function change(){select(selection()); if(index.current) index.current.open=false}
   window.addEventListener('hashchange',change)
   return ()=>window.removeEventListener('hashchange',change)
 },[])
 useEffect(()=>{document.title=item.title+' · Pjevo components'},[item])
 const matches=examples.filter(e=>[e.title,e.source,e.group,e.hint,...e.states.map(s=>s.label)].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
 const list=<>
   <label className="pc-filter">
     <Search size={16}/>
     <input type="text" aria-label="Find a component" placeholder="Find a component" value={query} onChange={e=>filter(e.target.value)}
       onKeyDown={e=>{ if(e.key==='Escape') filter(''); if(e.key==='Enter'&&matches.length===1){ location.hash=matches[0].states[0].key; if(index.current)index.current.open=false }}} />
     {query&&<button aria-label="Clear filter" onClick={()=>filter('')}><X size={15}/></button>}
   </label>
   {groups.map(group=>{
    const rows=matches.filter(e=>e.group===group)
    return rows.length>0&&<div className="pc-group" key={group}><h3>{group}</h3>
     {rows.map(e=><a href={'#'+e.states[0].key} key={e.id} aria-current={e===item?'page':undefined} onClick={()=>{if(index.current)index.current.open=false}}>
       {e.title}<span>{e===item?<Check size={15}/>:e.states.length}</span>
     </a>)}
    </div>
   })}
   {!matches.length&&<p>No components found.</p>}
 </>
 // Use the entry URL of this build so the frame receives the same version of the app.
 // Both interpolated example values are from the fixed registry, never the URL hash.
 const doc='<!doctype html><html lang="en" data-pjevo-example="'+state.key+'"><head>'+
 '<meta charset="UTF-8"><base href="'+state.path+'">'+
 '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; form-action \'none\'; img-src data: blob:; media-src blob:">'+
 '</head><body style="background:#101112;margin:0"><div id="root"></div><script type="module" src="'+entry+'"></script></body></html>'
 return <div className="brand-guide pc-shell">
   <header className="bg-header bg-row">
     <div className="bg-row"><a href="/" aria-label="Pjevo home"><img width="100" height="31" alt="Pjevo" src="/brand-assets/pjevo-logo-on-dark.svg"/></a><h1>Components</h1></div>
     <a className="bg-link" href="/brand"><ArrowUpLeft size={17}/> Brand guide</a>
   </header>
   <main className="pc-layout">
     <nav aria-label="Component index" className="pc-index">{list}</nav>
     <details ref={index} className="pc-picker"><summary>Browse components <ChevronDown size={16}/></summary><nav aria-label="Component index">{list}</nav></details>
     <section className="pc-work" aria-label="Component preview">
      <div className="bg-row">
        <h2>{item.title}</h2>
        <div className="pc-tools">
         <button aria-pressed={phone} aria-label="Phone viewport" title={phone?'Use available width':'Use phone width'} onClick={()=>setPhone(!phone)}>{phone?<Monitor size={17}/>:<Smartphone size={17}/>}</button>
         <CopyButton label="link to this state" value={location.href.split('#')[0]+'#'+state.key}/>
         <button onClick={()=>reset(v=>v+1)}><RotateCcw size={15}/> Reset</button>
        </div>
      </div>
      <p>{item.hint}</p>
      <div className="pc-states" role="group" aria-label="Starting state">
        {item.states.map(s=><a key={s.key} aria-current={s===state?'true':undefined} href={'#'+s.key}>{s.label}</a>)}
      </div>
      <div className={'pc-canvas'+(phone?' pc-phone':'')}>
       <iframe title={'Interactive '+item.title} key={state.key+version} allow="camera 'none'; microphone 'none'; display-capture 'none'" srcDoc={doc}/>
      </div>
      <footer className="bg-row"><span><i/>Live preview · Sample data resets when you switch states.</span><code>web/src/{item.source}.tsx</code></footer>
     </section>
   </main>
 </div>
}

export function mount(entry:string){ createRoot(document.getElementById('root')!).render(<Catalog entry={entry}/> ) }
