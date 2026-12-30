import { useState } from 'react';
import { CalendarDays, RefreshCw } from 'lucide-react';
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
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const toast = useToast();
  const set = (key, value) => {
    setDraft(v => ({ ...v, [key]: value, ...(key === 'channelId' ? {sourceId:'', enabled:false} : {}) }));
    if (key === 'channelId') setPreview(null);
  };
  const changed = JSON.stringify(draft) !== JSON.stringify(view.settings);
  const options = [...new Map([...(preview?.sources || []), ...(draft.sourceId && !preview?.sources.some(s=>s.id===draft.sourceId) ? [{id:draft.sourceId,name:'Saved Zoho sender'}] : [])].map(s=>[s.id,s])).values()];
  async function action(kind) {
    setBusy(kind); setError(null);
    try {
      if (kind === 'preview') {
        const result = await api(endpoint + '/preview', { method:'POST', body:draft });
        setPreview(result);
        if (!result.sources.length) toast('No matching Zoho leave messages found today.');
      } else {
        const result = kind === 'save' ? await api(endpoint,{method:'PUT',body:draft}) :
          kind === 'sync' ? await api(endpoint + '/sync',{method:'POST',body:{}}) : await api(endpoint);
        setView(result);
        if (kind === 'save') {setDraft(result.settings); toast('Automatic leave settings saved.');}
        if (kind === 'sync') toast(result.today?.state === 'success' ? 'Leave sync completed.' : 'See sync status for details.');
      }
    } catch (e) {setError(e);} finally {setBusy('');}
  }
  return <section className="card card-pad stack" style={{marginBottom:20}} aria-labelledby="automatic-leave-settings">
    <div className="row-wrap reminder-section-head">
      <div><h2 id="automatic-leave-settings" className="row"><CalendarDays size={18}/> Automatic leave detection</h2>
        <p className="small muted">Read Zoho Flow leave notices in Slack. Only the specified IST date is marked on leave. No Slack messages are sent.</p></div>
      <Badge cls={view.settings.enabled?'b-success':''}>{view.settings.enabled?'Enabled':'Disabled'}</Badge>
    </div>
    <ErrorBox error={error}/>
    {!view.tokenConfigured && <p className="form-note">The Workflow Slack token is not configured.</p>}
    <div className="grid grid-2">
      <label className="field">Slack #general channel ID<input className="input" value={draft.channelId} onChange={e=>set('channelId',e.target.value.trim())} disabled={!!busy}/></label>
      <label className="field">Read time (IST)<input className="input" type="time" step={300} min="08:45" max="09:35" value={draft.time} onChange={e=>set('time',e.target.value)} disabled={!!busy}/></label>
      <label className="field">Trusted Zoho sender<select className="input" value={draft.sourceId} onChange={e=>set('sourceId',e.target.value)} disabled={!!busy}>
        <option value="">Preview and select sender</option>{options.map(s=><option key={s.id} value={s.id}>{s.name} ({s.id})</option>)}</select></label>
      <label className="row"><input type="checkbox" role="switch" checked={draft.enabled} disabled={!!busy || !draft.sourceId} onChange={e=>set('enabled',e.target.checked)}/> Enable automatic leave</label>
    </div>
    <p className="small muted">A second read runs ten minutes later, before the 10 AM report. Select the real Zoho Flow sender after previewing today's notices. Unmatched names require manual review.</p>
    <div className="row-wrap">
      <button className="btn" disabled={!!busy || !view.tokenConfigured} onClick={()=>action('preview')}>{busy==='preview'?'Reading…':'Preview Slack messages'}</button>
      <button className="btn btn-primary" disabled={!!busy || !changed} onClick={()=>action('save')}>{busy==='save'?'Saving…':'Save settings'}</button>
      <div className="spacer"/>
      <button className="btn" disabled={!!busy || changed || !view.settings.enabled} onClick={()=>action('sync')}>{busy==='sync'?'Syncing…':'Sync today'}</button>
      <button className="btn" disabled={!!busy} onClick={()=>action('refresh')}><RefreshCw size={15}/> Refresh status</button>
    </div>
    {preview && <div className="reminder-message stack">
      <strong>Read-only preview · {preview.date}</strong>
      {preview.sources.length ? preview.sources.map(s=><div key={s.id}><strong>{s.name}</strong> · {s.count} leave notice(s)<div className="small muted">{s.names.join(', ')}</div></div>) : <span className="small muted">No matching notices today. Nothing has been changed.</span>}
      {preview.unmatched.length>0 && <div>Unmatched: {preview.unmatched.join(', ')}</div>}
    </div>}
    <div className="grid grid-2">
      <div><span className="small muted">Last successful sync</span><div>{stamp(view.lastSuccessAt)}</div></div>
      <div><span className="small muted">Today's sync · {view.date}</span><div>{view.today?.state || 'Not run yet'}{view.today?.lastAttemptAt ? ' · '+stamp(view.today.lastAttemptAt):''}</div></div>
    </div>
    {view.today?.error && <p className="form-note">{view.today.error}</p>}
    <div className="grid grid-2">
      <div><strong>Detected today ({view.today?.matched?.length || 0})</strong><div className="small muted">{view.today?.matched?.map(p=>p.name).join(', ') || 'None'}</div></div>
      <div><strong>Unmatched names ({view.today?.unmatched?.length || 0})</strong><div className="small muted">{view.today?.unmatched?.join(', ') || 'None'}</div></div>
    </div>
  </section>;
}
