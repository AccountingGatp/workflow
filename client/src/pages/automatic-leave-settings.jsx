import { useState } from 'react';
import { CalendarDays, Pencil, RefreshCw } from 'lucide-react';
import { api, useApi, useToast } from '../lib.jsx';
import { Badge, ErrorBox, Skeleton } from '../ui.jsx';

const endpoint = '/daily-work/settings/automatic-leave';
const stamp = value => value ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(value)) + ' IST' : 'Not yet';

export default function AutomaticLeaveSettings() {
  const { data, error, loading } = useApi(endpoint);
  if (loading && !data) return <section className="card card-pad"><Skeleton rows={2}/></section>;
  if (!data) return <section className="card card-pad"><ErrorBox error={error}/></section>;
  return <LeaveEditor initial={data}/>;
}
function LeaveEditor({ initial }) {
  const [view, setView] = useState(initial);
  const [draft, setDraft] = useState(initial.settings);
  const [preview, setPreview] = useState(null);
  const [mappingRows, setMappingRows] = useState(initial.nameMappings || []);
  const [mappingOpen, setMappingOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [mappingSearch, setMappingSearch] = useState('');
  const mappingChanged = JSON.stringify(mappingRows) !== JSON.stringify(view.nameMappings || []);
  const visibleMappings = mappingRows.filter(row => [row.name,row.email,row.zohoName,row.employeeNumber].join(' ').toLowerCase().includes(mappingSearch.trim().toLowerCase()));
  const editMapping = (id, key, value) => setMappingRows(rows=>rows.map(row=>row.id===id?{...row,[key]:value}:row));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const toast = useToast();
  const set = (key, value) => {
    setDraft(v => ({ ...v, [key]: value, ...(key === 'channelId' ? {sourceId:'', enabled:false} : {}) }));
    if (key === 'channelId') setPreview(null);
  };
  const changed = JSON.stringify(draft) !== JSON.stringify(view.settings);
  const close = () => {setDraft(view.settings);setMappingRows(view.nameMappings || []);setMappingOpen(false);setMappingSearch('');setPreview(null);setError(null);setExpanded(false);};
  const options = [...new Map([...(preview?.sources || []), ...(draft.sourceId && !preview?.sources.some(s=>s.id===draft.sourceId) ? [{id:draft.sourceId,name:'Saved Zoho sender'}] : [])].map(s=>[s.id,s])).values()];
  async function action(kind) {
    setBusy(kind); setError(null);
    try {
      if (kind === 'mappings') {
        const original = new Map((view.nameMappings || []).map(row=>[row.id,row]));
        const mappings = mappingRows.filter(row=>JSON.stringify(row)!==JSON.stringify(original.get(row.id))).map(({id,zohoName,employeeNumber})=>({id,zohoName,employeeNumber}));
        const result = await api(endpoint + '/name-mappings', {method:'PUT',body:{mappings}});
        setMappingRows(result.nameMappings);
        setView(v=>({...v,nameMappings:result.nameMappings}));
        setPreview(null);
        toast('Employee name mappings saved.');
      } else if (kind === 'preview') {
        const result = await api(endpoint + '/preview', { method:'POST', body:draft });
        setPreview(result);
        if (!result.sources.length) toast('No matching Zoho leave messages found today.');
      } else {
        const result = kind === 'save' ? await api(endpoint,{method:'PUT',body:draft}) :
          kind === 'sync' ? await api(endpoint + '/sync',{method:'POST',body:{}}) : await api(endpoint);
        setView(result);
        if (!mappingChanged) setMappingRows(result.nameMappings || []);
        if (kind === 'save') {setDraft(result.settings); toast('Automatic leave settings saved.');}
        if (kind === 'sync') toast(result.today?.state === 'success' ? 'Leave sync completed.' : 'See sync status for details.');
      }
    } catch (e) {setError(e);} finally {setBusy('');}
  }
  return <section className="card card-pad stack" aria-labelledby="automatic-leave-settings">
    <div className="row-wrap reminder-section-head">
      <div><h2 id="automatic-leave-settings" className="row"><CalendarDays size={18}/> Automatic leave detection</h2>
        <p className="small muted">{view.settings.time} IST · {view.settings.sourceId?'Trusted sender configured':'Trusted sender not selected'} · {mappingRows.filter(row=>row.zohoName).length} mapped accounts</p></div>
      <div className="row-wrap"><Badge cls={view.settings.enabled?'b-success':''}>{view.settings.enabled?'Enabled':'Disabled'}</Badge>
      <button className="btn btn-sm" disabled={!!busy} aria-expanded={expanded} onClick={()=>expanded?close():setExpanded(true)}><Pencil size={14}/> {expanded?'Close editor':'Edit'}</button></div>
    </div>
    {expanded && <>
    <ErrorBox error={error}/>
    <p className="small muted">Reads Zoho Flow leave notices for the specified IST date. No Slack messages are sent.</p>
    {!view.tokenConfigured && <p className="form-note">The Workflow Slack token is not configured.</p>}
    <div className="grid grid-2">
      <label className="field">Slack #general channel ID<input className="input" value={draft.channelId} onChange={e=>set('channelId',e.target.value.trim())} disabled={!!busy}/></label>
      <label className="field">Read time (IST)<input className="input" type="time" step={300} min="08:45" max="09:35" value={draft.time} onChange={e=>set('time',e.target.value)} disabled={!!busy}/></label>
      <div className="field"><label htmlFor="trusted-zoho-sender">Trusted Zoho sender</label><div className="row-wrap">
        <select id="trusted-zoho-sender" className="input" value={draft.sourceId} onChange={e=>set('sourceId',e.target.value)} disabled={!!busy || !options.length}>
          <option value="">{options.length?'Choose the verified sender':'Preview required'}</option>{options.map(s=><option key={s.id} value={s.id}>{s.name} ({s.id})</option>)}</select>
        <button type="button" className="btn btn-sm" disabled={!!busy || !view.tokenConfigured} onClick={()=>action('preview')}>{busy==='preview'?'Reading…':preview || draft.sourceId?'Preview Slack messages':'Find sender'}</button>
      </div><span className="small muted">{!preview && !draft.sourceId?'Use Find sender to read Slack and discover the Zoho Flow app.':preview && !options.length?'Slack was checked, but no matching Zoho leave notice was found today.':options.length && !draft.sourceId?'Select the verified Zoho Flow sender, then save settings.':'Only messages from the selected app will be processed.'}</span></div>
      <label className="row"><input type="checkbox" role="switch" checked={draft.enabled} disabled={!!busy || !draft.sourceId} onChange={e=>set('enabled',e.target.checked)}/> Enable automatic leave</label>
    </div>
    <p className="small muted">A second read runs ten minutes later, before the 10 AM report. If nobody is on leave today, the sender list may be empty. Unmatched names require manual review.</p>
    <div className="row-wrap">
      <button className="btn btn-primary" disabled={!!busy || !changed} onClick={()=>action('save')}>{busy==='save'?'Saving…':'Save settings'}</button>
      <button className="btn" disabled={!!busy} onClick={close}>Cancel</button>
      <div className="spacer"/>
      <button className="btn" disabled={!!busy || changed || !view.settings.enabled} onClick={()=>action('sync')}>{busy==='sync'?'Syncing…':'Sync today'}</button>
      <button className="btn" disabled={!!busy} onClick={()=>action('refresh')}><RefreshCw size={15}/> Refresh status</button>
    </div>
    {preview && <div className="reminder-message stack">
      <strong>Read-only preview · {preview.date}</strong>
      {preview.sources.length ? preview.sources.map(s=><div key={s.id}><strong>{s.name}</strong> · {s.count} leave notice(s)<div className="small muted">{s.names.join(', ')}</div></div>) : <span className="small muted">No matching notices today. Nothing has been changed.</span>}
      {preview.unmatched.length>0 && <div>Unmatched: {preview.unmatched.join(', ')}</div>}
    </div>}
    <div className="stack" style={{borderTop:'1px solid var(--border)',paddingTop:12}}>
      <div className="row-wrap">
        <div><strong>Employee name mapping</strong><div className="small muted">{mappingRows.filter(row=>row.zohoName).length} of {mappingRows.length} active accounts have a Zoho name. Employee IDs are optional.</div></div>
        <div className="spacer"/><button className="btn btn-sm" onClick={()=>setMappingOpen(v=>!v)} aria-expanded={mappingOpen}>{mappingOpen?'Hide mappings':'Manage mappings'}</button>
      </div>
      {mappingOpen && <>
        <input type="search" className="input" aria-label="Search employee mappings" placeholder="Search employee or Zoho name" value={mappingSearch} onChange={e=>setMappingSearch(e.target.value)}/>
        <div style={{maxHeight:360,overflow:'auto'}}>
          <table className="table"><thead><tr><th>Workflow account</th><th>Exact Zoho name</th><th>Zoho employee ID</th></tr></thead>
          <tbody>{visibleMappings.map(row=><tr key={row.id}><td><strong>{row.name}</strong><div className="small muted">{row.email}</div></td>
            <td><input className="input" aria-label={'Zoho name for '+row.name} placeholder="Enter full name" maxLength={120} value={row.zohoName} onChange={e=>editMapping(row.id,'zohoName',e.target.value)} disabled={!!busy}/></td>
            <td><input className="input" aria-label={'Zoho employee ID for '+row.name} placeholder="Optional" inputMode="numeric" maxLength={12} value={row.employeeNumber} onChange={e=>editMapping(row.id,'employeeNumber',e.target.value)} disabled={!!busy}/></td></tr>)}</tbody></table>
        </div>
        <div className="row-wrap"><span className="small muted">Exact names only. Conflicting aliases or employee IDs are rejected. Saving mappings does not enable leave sync.</span><div className="spacer"/>
          <button className="btn btn-primary btn-sm" disabled={!!busy || !mappingChanged} onClick={()=>action('mappings')}>{busy==='mappings'?'Saving…':'Save mappings'}</button></div>
      </>}
    </div>
    <div className="grid grid-2">
      <div><span className="small muted">Last successful sync</span><div>{stamp(view.lastSuccessAt)}</div></div>
      <div><span className="small muted">Today's sync · {view.date}</span><div>{view.today?.state || 'Not run yet'}{view.today?.lastAttemptAt ? ' · '+stamp(view.today.lastAttemptAt):''}</div></div>
    </div>
    {view.today?.error && <p className="form-note">{view.today.error}</p>}
    <div className="grid grid-2">
      <div><strong>Detected today ({view.today?.matched?.length || 0})</strong><div className="small muted">{view.today?.matched?.map(p=>p.name).join(', ') || 'None'}</div></div>
      <div><strong>Unmatched names ({view.today?.unmatched?.length || 0})</strong><div className="small muted">{view.today?.unmatched?.join(', ') || 'None'}</div></div>
    </div>
    </>}
  </section>;
}
