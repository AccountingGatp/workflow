import { useEffect, useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, ClipboardList, Plus, Send, Trash2, Search, Upload, Pencil } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, useApi, useAuth, useToast } from '../lib.jsx';
import { Badge, Empty, ErrorBox, Modal, PageHead, Skeleton } from '../ui.jsx';
import { reviewPastedRows } from '../work-distribution-import.js';

const root = '/work-distribution';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date());
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const shift = (date, offset) => { const d = new Date(date); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const monday = date => shift(date, -((new Date(date).getUTCDay() + 6) % 7));
const shortDate = date => new Intl.DateTimeFormat('en-IN', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(date));
const weekLabel = start => { const end = shift(start, 5); return start.slice(0,4) === end.slice(0,4) ? `${shortDate(start)} – ${shortDate(end)}, ${start.slice(0,4)}` : `${shortDate(start)} ${start.slice(0,4)} – ${shortDate(end)} ${end.slice(0,4)}`; };
const norm = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
const clockHours = rows => rows.reduce((sum, row) => sum + (Number(row.hours) || 0), 0).toFixed(2);
const keyFor = r => `${r.memberId}:${r.recurrence==='unscheduled'?'unscheduled':r.date}:${r.workItemId}`;
const statusNames = { pending: 'Not sent', sending: 'Sending', sent: 'Sent', failed: 'Slack refused', uncertain: 'Verify in Slack', scheduled: 'Recurring occurrence', unconfigured:'Channel not set',suppressed:'Team Meet only' };
const weekdayHint = (task, day) => new RegExp(`\\b${day.toLowerCase()}\\b`, 'i').test(`${task.executionDay || ''} ${task.frequency || ''}`);
const repeatLabel = r => r.recurrence === 'unscheduled' ? 'Not scheduled' : r.recurrence === 'daily' ? 'Every workday' : r.recurrence === 'weekly' ? 'Every '+days[r.weekday-1] : r.recurrence === 'monthly' ? 'Monthly · day '+r.monthDay : shortDate(r.date);
// Channel IDs remain the option values; only the human-readable name is displayed.
const channelLabel = name => String(name || '').trim().replace(/^#+\s*/, '') || 'Saved channel';
const hoursHint = task => /^\d+(?:\.\d+)?$/.test(String(task?.hours || '').trim()) ? String(task.hours) : '';


function PersonalWorkCalendar() {
  const current = today();
  const firstWorkday = new Date(current).getUTCDay() === 0 ? shift(current, 1) : current;
  const [week, setWeek] = useState(() => monday(firstWorkday));
  const [weekday, setWeekday] = useState(() => (new Date(firstWorkday).getUTCDay() + 6) % 7);
  const date = shift(week, weekday);
  const maxDate = shift(current, 90);
  const response = useApi(`${root}/mine/week?from=${week}`);
  const { reload } = response;
  useEffect(() => {
    const refresh = () => { if (!document.hidden) reload(); };
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => { window.removeEventListener('focus', refresh); window.clearInterval(timer); };
  }, [reload]);
  const byDate = new Map((response.data?.days || []).map(d => [d.date, d.assignments]));
  const assignments = byDate.get(date) || [];
  const holidayByDate = new Map((response.data?.days || []).filter(d=>d.holiday).map(d=>[d.date,d.holiday]));
  const changeWeek = offset => {
    const next = shift(week, offset);
    setWeek(next);
    setWeekday(Math.max(0, Math.min(weekday, Math.round((Date.parse(maxDate)-Date.parse(next))/86400000))));
  };
  return <section className="stack">
    <div className="card card-pad stack distribution-controls">
      <div className="row-wrap"><CalendarDays size={18}/><strong>{weekLabel(week)}</strong>
        <button className="btn btn-outline icon-btn" aria-label="Previous week" onClick={()=>changeWeek(-7)}><ChevronLeft size={17}/></button>
        <button className="btn btn-outline icon-btn" aria-label="Next week" disabled={shift(week,7)>maxDate} onClick={()=>changeWeek(7)}><ChevronRight size={17}/></button>
        <button className="btn btn-outline btn-sm" onClick={()=>{setWeek(monday(firstWorkday));setWeekday((new Date(firstWorkday).getUTCDay()+6)%7);}}>This week</button>
        <div className="spacer"/><button className="btn btn-outline btn-sm" onClick={reload}>Refresh</button>
      </div>
      <div className="distribution-days" role="group" aria-label="Workday">{days.map((day,i)=>{
        const d=shift(week,i), items=byDate.get(d);
        return <button key={d} className={`distribution-day ${weekday===i?'selected':''}`} aria-pressed={weekday===i} disabled={d>maxDate} onClick={()=>setWeekday(i)}>
          <strong>{day}{d===current?' · Today':''}</strong><span>{shortDate(d)}</span><small>{holidayByDate.has(d) ? holidayByDate.get(d).name : items ? `${items.length} assigned` : d>maxDate?'Unavailable':response.loading?'Loading…':'—'}</small>
        </button>;
      })}</div>
    </div>
    <ErrorBox error={response.error}/>
    <section className="card">
      <div className="card-head row-wrap"><div><h3>{days[weekday]} · {shortDate(date)} {date.slice(0,4)}</h3><p className="small muted">{assignments.length} assigned · {clockHours(assignments)} h planned</p></div><div className="spacer"/>
        <Link className="btn btn-outline btn-sm" to={`/daily-work?date=${date}`}>{date>current?'Preview Daily Work':'Open Daily Work'}</Link>
      </div>
      {holidayByDate.has(date) && <p className="small muted card-pad">{holidayByDate.get(date).name} — company holiday. Pending assignments carry forward.</p>}
      {date>current && <p className="small muted card-pad personal-calendar-hint">Unfinished tasks may carry forward. Future work can change when tasks are completed.</p>}
      {response.loading ? <Skeleton/> : response.error ? null : assignments.length ? <div className="table-wrap distribution-table"><table><thead><tr><th>Project</th><th>Task</th><th>Assigned by</th><th>Hours</th><th>Due date</th><th>Status</th></tr></thead><tbody>
        {assignments.map(p=><tr key={p._id}><td>{p.projectName}</td><td><strong>{p.title}</strong>{p.description&&<div className="small muted personal-task-description">{p.description}</div>}</td><td>{p.assignedByName}</td><td>{p.hours==null?'Not set':p.hours+' h'}</td><td>{shortDate(p.date)}{p.carriedForward&&!p.completed&&<div><Badge cls="b-warning">{date>current?'If still pending':'Carry-over'}</Badge></div>}</td><td><Badge cls={p.completed?'b-success':'b-warning'}>{p.completed?'Completed':'Pending'}</Badge></td></tr>)}
      </tbody></table></div> : <Empty title="No assigned work for this date"/>}
    </section>
  </section>;
}

export default function WorkDistribution() {
  const { can } = useAuth();
  const [view,setView] = useState(can.manage ? 'manage' : 'mine');
  if (can.super) return <ManageWorkDistribution/>;
  if (!can.manage) return <div className="stack distribution-page"><PageHead title="Work Distribution"/><PersonalWorkCalendar/></div>;
  return <div className="stack distribution-page"><PageHead title="Work Distribution"/><div className="row-wrap" role="group" aria-label="Work Distribution view"><button className={`btn btn-sm ${view==='manage'?'btn-primary':'btn-outline'}`} aria-pressed={view==='manage'} onClick={()=>setView('manage')}>Manage assignments</button><button className={`btn btn-sm ${view==='mine'?'btn-primary':'btn-outline'}`} aria-pressed={view==='mine'} onClick={()=>setView('mine')}>My assignments</button></div>
    <div hidden={view!=='manage'}><ManageWorkDistribution embedded/></div>{view==='mine'&&<PersonalWorkCalendar/>}
  </div>;
}

function ManageWorkDistribution({embedded=false}) {
  const { can } = useAuth();
  const toast = useToast();
  const [week, setWeek] = useState(() => monday(today()));
  const [weekday, setWeekday] = useState(() => Math.min(5, (new Date(today()).getUTCDay() + 6) % 7));
  const [project, setProject] = useState('');
  const [employee, setEmployee] = useState('');
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState([]);
  const [channelId, setChannelId] = useState('');
  const [dialog, setDialog] = useState(null);
  const [paste, setPaste] = useState('');
  const [importRows, setImportRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [manual, setManual] = useState({title:'',description:'',hours:'',frequency:'As needed'});
  const [channelForm,setChannelForm] = useState({name:'',id:'',editing:false});
  const [editing,setEditing]=useState(null);
  const [notify,setNotify] = useState(false);
  const [repeat,setRepeat] = useState('once');
  const [monthDay,setMonthDay] = useState(10);
  const [weekend,setWeekend] = useState(false);
  const projects = useApi(`${root}/projects`);
  const channels = useApi(`${root}/channels`);
  const info = useApi(project ? `${root}/projects/${project}?from=${week}` : null);
  const tasks = useMemo(() => info.data?.tasks || [], [info.data?.tasks]);
  const people = info.data?.people || [];
  const confirmed = info.data?.assignments || [];
  const date = shift(week, weekday);
  const dates = days.map((day, i) => ({ day, date: shift(week, i) }));
  const available = useMemo(() => tasks.filter(t => (!employee || t.eligible.includes(employee)) && norm(`${t.title} ${t.description || ''}`).includes(norm(search)))
    .sort((a,b) => Number(weekdayHint(b, days[weekday])) - Number(weekdayHint(a, days[weekday])) || a.title.localeCompare(b.title)), [tasks, employee, search, weekday]);
  const selectedChannel = channels.data?.channels?.find(c => c.id === channelId);
  const dayRows = confirmed.filter(r => r.recurrence !== 'unscheduled' && (r.date === date || (!r.completed && r.date <= date)));
  const [allAssignments,setAllAssignments]=useState(true);
  const shownRows=allAssignments?confirmed:dayRows;
  const personName = id => people.find(p => p._id === id)?.name || 'Select employee';
  const taskName = id => tasks.find(t => t._id === id)?.title || 'Select task';
  const duplicate = row => [...drafts, ...confirmed].some(other => keyFor(other) === keyFor(row));
  const add = task => {
    const row = { workItemId: task._id, memberId: employee, date: date < today() && repeat !== 'once' ? today() : date, hours: hoursHint(task), priority: 'normal', recurrence:repeat, weekday:weekday+1, monthDay, skipWeekend:weekend };
    if (!duplicate(row)) setDrafts(old => [...old, row]);
  };
  const changeProject = value => {
    if (drafts.length && !window.confirm('Discard the unconfirmed assignments for this project?')) return;
    setProject(value); setEmployee(''); setDrafts([]); setSearch(''); setError(null); setImportRows([]);
  };
  const changeWeek = offset => { if (!drafts.length || window.confirm('Discard unconfirmed assignments before changing week?')) { setDrafts([]); setWeek(w => shift(w, offset)); } };
  const patch = (index, values) => setDrafts(old => old.map((r, i) => i === index ? { ...r, ...values } : r));
  const valid = r => r.memberId && tasks.find(t => t._id === r.workItemId)?.eligible.includes(r.memberId) && r.date >= today() && (r.recurrence !== 'once' || dates.some(d => d.date === r.date)) && (r.recurrence !== 'weekly' || (r.weekday>=1&&r.weekday<=6)) && (r.recurrence !== 'monthly' || (r.monthDay>=1&&r.monthDay<=31)) && (r.hours === '' || Number(r.hours) > 0 && Number(r.hours) <= 24);
  const importValid = importRows.filter(r => valid(r) && r.validHours && !duplicate(r));
  const draftValid = drafts.length <= 40 && drafts.every(valid) && new Set(drafts.map(keyFor)).size === drafts.length && drafts.every(row => !confirmed.some(p => keyFor(p) === keyFor(row)));
  async function publish() {
    if (busy || !draftValid || (notify && !selectedChannel) || !drafts.length) return;
    setBusy(true); setError(null);
    try {
      const result = await api(`${root}/projects/${project}/confirm`, { method: 'POST', body: { rows: drafts, channelId:channelId||undefined,notify } });
      setDrafts([]); setDialog(null); info.reload();
      const suppressed = result.assignments.filter(p=>p.delivery==='suppressed').length;
      const unsent = result.assignments.filter(p => !['sent','suppressed'].includes(p.delivery)).length;
      toast(`${result.created} assigned${result.skipped ? `, ${result.skipped} already assigned` : ''}.${suppressed ? ' Super Admin work is included in Team Meet only.' : notify ? (unsent ? ` ${unsent} Slack deliveries need attention.` : ' Slack confirmed.') : ' No immediate Slack notification.'}`);
    } catch (e) { setError(e); setDialog(null); info.reload(); } finally { setBusy(false); }
  }
  async function createManual() {
    setBusy(true);setError(null);
    try {
      const task=await api(`${root}/projects/${project}/master-task`,{method:'POST',body:manual});
      const row={workItemId:task._id,memberId:employee,date:date<today()?today():date,hours:manual.hours,priority:'normal',recurrence:repeat,weekday:weekday+1,monthDay,skipWeekend:weekend};
      if(!duplicate(row)) setDrafts(old=>[...old,row]);setDialog(null);info.reload();toast('Task added to project master list.');
    }catch(e){setError(e);}finally{setBusy(false);}
  }
  function openChannelForm(channel = null) {
    setError(null);
    setChannelForm(channel ? {name:channelLabel(channel.name),id:channel.id,editing:true} : {name:'',id:'',editing:false});
    setDialog('channel');
  }
  async function createChannel() {
    setBusy(true);setError(null);
    try{await api(`${root}/channels`,{method:'POST',body:{name:channelLabel(channelForm.name),id:channelForm.id}});setChannelId(channelForm.id.trim());channels.reload();setDialog(null);toast(channelForm.editing?'Channel name updated.':'Slack channel saved.');}catch(e){setError(e);}finally{setBusy(false);}
  }
  async function markComplete(row) {
    if(!window.confirm('Mark '+row.title+' as completed?'))return;
    setBusy(true);setError(null);
    try{
      if(row.latestEntry){const e=row.latestEntry;await api(`/daily-work/day/${e.date}/members/${e.memberId}/entries/${e.entryId}/status`,{method:'PATCH',body:{status:'complete',version:e.version}});}
      else await api(`${root}/assignments/${row._id}/status`,{method:'PATCH',body:{status:'complete'}});
      info.reload();toast('Task completed.');
    }catch(e){setError(e);}finally{setBusy(false);}
  }
  function edit(row, channelOnly=false) {
    const root=confirmed.find(p=>p._id===(row.seriesId||row._id))||row;
    setEditing({...root,channelOnly,date:root.date<today()?today():root.date,hours:root.hours??'',channelId:root.channelId||'',weekday:root.weekday||1,monthDay:root.monthDay||1,recurrence:root.recurrence||'once'});
    setError(null);setDialog('edit');
  }
  async function saveEdit() {
    setBusy(true);setError(null);
    try{await api(`${root}/assignments/${editing._id}`,{method:'PATCH',body:editing});setDialog(null);info.reload();toast('Assignment updated. No Slack message sent.');}catch(e){setError(e);}finally{setBusy(false);}
  }
  async function removeAssignment() {
    setBusy(true);setError(null);
    try{await api(`${root}/assignments/${editing._id}`,{method:'DELETE'});setDialog(null);info.reload();toast('Assignment removed. Daily Work history preserved.');}catch(e){setError(e);}finally{setBusy(false);}
  }
  async function retry(row) {
    setBusy(true); setError(null);
    try { const p = await api(`${root}/assignments/${row._id}/retry`, { method: 'POST',body:row.delivery==='unconfigured'?{channelId:row.channelId||channelId}:{} }); toast(statusNames[p.delivery]); info.reload(); } catch(e) { setError(e); } finally { setBusy(false); }
  }
  return <div className="stack distribution-page">
    {!embedded && <PageHead title="Work Distribution" subtitle="Assign work to your team or yourself." />}
    <ErrorBox error={error || projects.error || info.error || channels.error} />
    <section className="card card-pad stack distribution-controls">
      <div className="distribution-filter-grid"><label className="field"><span>Project</span><select className="select" value={project} onChange={e => changeProject(e.target.value)} disabled={busy}><option value="">Choose a project</option>{(projects.data?.projects || []).map(p => <option key={p._id} value={p._id}>{p.name}</option>)}</select></label>
        <label className="field"><span>Employee</span><select className="select" value={employee} onChange={e => setEmployee(e.target.value)} disabled={!project || busy}><option value="">Choose employee / yourself</option>{people.map(p => <option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}</select></label>
        <div className="field"><label htmlFor="distribution-channel">Slack channel for daily updates</label><select id="distribution-channel" className="select" value={channelId} onChange={e => {setChannelId(e.target.value);if(!e.target.value)setNotify(false);}} disabled={busy}><option value="">Select destination</option>{(channels.data?.channels || []).map(c => <option key={c.id} value={c.id}>{channelLabel(c.name)}</option>)}</select><div className="row-wrap"><button className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>openChannelForm()}><Plus size={15}/> Add channel</button><button className="btn btn-outline btn-sm" disabled={busy||!selectedChannel} onClick={()=>openChannelForm(selectedChannel)}><Pencil size={14}/> Edit channel</button></div>{channels.data?.unavailable && <span className="small muted">Slack directory unavailable. Add the channel ID manually.</span>}<label className="row small"><input type="checkbox" checked={notify} disabled={!selectedChannel} onChange={e=>setNotify(e.target.checked)}/>Notify Slack now</label>{can.super&&<span className="small muted">Super Admin assignments appear in Team Meet only, not project channels.</span>}</div></div>
      <div className="row-wrap"><label className="field"><span>Schedule</span><select className="select" value={repeat} onChange={e=>setRepeat(e.target.value)}><option value="once">One-time</option><option value="unscheduled">Unscheduled</option><option value="daily">Every workday</option><option value="weekly">Every selected weekday</option><option value="monthly">Monthly on a date</option></select></label>{repeat==='monthly' && <><label className="field"><span>Day of month</span><input className="input" type="number" min="1" max="31" value={monthDay} onChange={e=>setMonthDay(Number(e.target.value))}/></label><label className="row"><input type="checkbox" checked={weekend} onChange={e=>setWeekend(e.target.checked)}/>Move weekend to Monday</label></>}</div>
      <div className="row-wrap"><CalendarDays size={18}/><strong>{weekLabel(week)}</strong><button className="btn btn-outline icon-btn" aria-label="Previous week" onClick={() => changeWeek(-7)} disabled={busy}><ChevronLeft size={17}/></button><button className="btn btn-outline icon-btn" aria-label="Next week" onClick={() => changeWeek(7)} disabled={busy}><ChevronRight size={17}/></button><div className="spacer"/><button className="btn btn-outline btn-sm" disabled={!project || busy || info.loading} onClick={() => { setDialog('import'); setPaste(''); setImportRows([]); }}><Upload size={16}/> Paste task list</button></div>
      <div className="distribution-days" role="group" aria-label="Workday">{dates.map((d,i) => <button key={d.date} className={`distribution-day ${weekday === i ? 'selected' : ''}`} aria-pressed={weekday === i} onClick={() => setWeekday(i)}><strong>{d.day}</strong><span>{shortDate(d.date)}</span><small>{confirmed.filter(r => r.date === d.date).length} assigned</small></button>)}</div>
    </section>
    {!project ? <div className="card"><Empty icon={ClipboardList} title="Choose a project to plan work" /></div> : info.loading ? <Skeleton /> : <>
      <div className="distribution-grid">
        <section className="card stack distribution-catalog"><div className="card-head"><h3>Project tasks</h3><Badge cls="b-primary">{available.length}</Badge><button className="btn btn-outline btn-sm" disabled={!employee||busy} onClick={()=>{setManual({title:'',description:'',hours:'',frequency:repeat==='daily'?'Daily':repeat==='weekly'?'Weekly':repeat==='monthly'?'Monthly':'As needed'});setDialog('manual');}}><Plus size={15}/> New task</button></div><div className="distribution-search daily-search"><Search size={17}/><input className="input" type="search" placeholder="Search tasks and descriptions" value={search} onChange={e => setSearch(e.target.value)}/></div>
          <div className="distribution-scroll">{available.length ? available.map(t => <div className="distribution-task" key={t._id}><div><strong>{t.title}</strong>{t.description && <p className="small muted">{t.description}</p>}<div className="row-wrap small muted">{t.frequency}<span>{t.hours ? `${t.hours} h allocation` : 'Hours not set'}</span>{weekdayHint(t, days[weekday]) && <Badge cls="b-primary">{days[weekday]}</Badge>}</div></div><button className="btn btn-tonal btn-sm" disabled={!employee || (date < today() && repeat==='once') || busy || duplicate({ memberId: employee, date, workItemId: t._id })} onClick={() => add(t)}><Plus size={15}/> Add</button></div>) : <Empty title="No matching master tasks" />}</div>
        </section>
        <section className="card stack distribution-drafts"><div className="card-head"><div><h3>Assignments to confirm</h3><span className="small muted">{drafts.length} tasks · {clockHours(drafts)} h planned</span></div><button className="btn btn-primary btn-sm" disabled={!drafts.length || !draftValid || (notify&&!selectedChannel) || busy} onClick={() => setDialog('confirm')}><Send size={16}/> {notify?'Confirm & send':'Confirm'}</button></div>
          <div className="distribution-scroll">{!drafts.length ? <Empty icon={ClipboardList} title="No assignments selected">Choose an employee, weekday and master task.</Empty> : drafts.map((r,i) => <div className="distribution-draft" key={`${r.workItemId}-${i}`}><div className="row-wrap"><strong>{taskName(r.workItemId)}</strong><div className="spacer"/><button className="btn btn-ghost icon-btn" aria-label="Remove draft" onClick={() => setDrafts(old => old.filter((_,j) => i !== j))} disabled={busy}><Trash2 size={16}/></button></div><div className="small muted">{personName(r.memberId)} · {repeatLabel(r)}</div><div className="distribution-draft-fields"><label className="field"><span>Start day</span><select className="select" value={r.date} onChange={e => patch(i,{date:e.target.value,weekday:new Date(e.target.value).getUTCDay()})}>{dates.map(d => <option key={d.date} value={d.date} disabled={d.date < today()}>{d.day} · {shortDate(d.date)}</option>)}</select></label><label className="field"><span>Hours</span><input className="input" type="number" min="0.01" max="24" step="0.01" placeholder="Not set" value={r.hours} onChange={e => patch(i,{hours:e.target.value})}/></label><label className="field"><span>Priority</span><select className="select" value={r.priority} onChange={e => patch(i,{priority:e.target.value})}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></label></div></div>)}</div>
        </section>
      </div>
      <section className="card"><div className="card-head"><div><h3>Assigned work</h3><p className="small muted">{shownRows.length} tasks · {clockHours(shownRows)} h planned</p></div><div className="spacer"/><button className="btn btn-outline btn-sm" onClick={()=>setAllAssignments(v=>!v)}>{allAssignments?'Show selected day':'Show all assignments'}</button></div>{!shownRows.length ? <Empty title="No confirmed assignments for this day"/> : <div className="table-wrap distribution-table"><table><thead><tr><th>Employee</th><th>Task</th><th>Hours</th><th>Assigned by</th><th>Schedule</th><th>Status</th><th>Slack</th><th>Action</th></tr></thead><tbody>{shownRows.map(r => <tr key={r._id}><td>{r.memberName}</td><td><strong>{r.title}</strong></td><td>{r.hours == null ? 'Not set' : `${r.hours} h`}</td><td>{r.assignedByName}</td><td>{repeatLabel(r)}</td><td><Badge cls={r.completed?'b-success':'b-warning'}>{r.completed?'Completed':'Pending'}</Badge></td><td><Badge cls={r.delivery === 'sent' ? 'b-success' : r.delivery === 'failed' ? 'b-danger' : 'b-warning'}>{r.projectSlackSuppressed?'Team Meet only':r.delivery==='unconfigured'&&r.channelId?'Not sent':statusNames[r.delivery]}</Badge><div className="small muted">{r.projectSlackSuppressed?'Project Slack suppressed':r.channelId?channelLabel(channels.data?.channels?.find(c=>c.id===r.channelId)?.name||r.channelName):'No channel set'}</div></td><td><div className="row-wrap"><button className="btn btn-outline btn-sm" disabled={busy} onClick={()=>edit(r)}>Edit</button><button className="btn btn-outline btn-sm" disabled={busy} onClick={()=>edit(r,true)}>Channel</button><button className="btn btn-ghost icon-btn" aria-label={`Delete ${r.title}`} disabled={busy} onClick={()=>{setEditing(r);setDialog('delete');}}><Trash2 size={15}/></button></div>{r.recurrence==='unscheduled'&&<button className="btn btn-outline btn-sm" disabled={busy||repeat==='unscheduled'} onClick={()=>{const row={memberId:r.memberId,workItemId:r.workItemId,date:date<today()?today():date,hours:r.hours==null?'':String(r.hours),priority:r.priority,recurrence:repeat,weekday:weekday+1,monthDay,skipWeekend:weekend};if(!duplicate(row))setDrafts(old=>[...old,row]);}}>Schedule</button>}{!r.completed && r.recurrence!=='unscheduled' && r.date<=today() && <button className="btn btn-outline btn-sm" disabled={busy} onClick={()=>markComplete(r)}>Complete</button>}{!r.projectSlackSuppressed&&r.recurrence!=='unscheduled'&&['failed','pending','unconfigured'].includes(r.delivery) && <button className="btn btn-outline btn-sm" disabled={busy||(r.delivery==='unconfigured'&&!r.channelId&&!channelId)} onClick={() => retry(r)}>{r.delivery==='unconfigured'?'Send Slack':'Retry Slack'}</button>}</td></tr>)}</tbody></table></div>}</section>
    </>}
    {dialog==='edit'&&editing&&<Modal title={editing.channelOnly?'Change Slack channel':'Edit assigned work'} onClose={()=>!busy&&setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={()=>setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={saveEdit}>Save changes</button></>}><div className="stack"><ErrorBox error={error}/><strong>{editing.title}</strong>{!editing.channelOnly&&<><label className="field"><span>Project task</span><select className="select" value={editing.workItemId} onChange={e=>setEditing(v=>({...v,workItemId:e.target.value}))}>{!tasks.some(t=>t._id===editing.workItemId)&&<option value={editing.workItemId}>{editing.title}</option>}{tasks.map(t=><option key={t._id} value={t._id}>{t.title}</option>)}</select></label><label className="field"><span>Employee</span><select className="select" value={editing.memberId} onChange={e=>setEditing(v=>({...v,memberId:e.target.value}))}>{people.map(p=><option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}</select></label><label className="field"><span>Schedule</span><select className="select" value={editing.recurrence} onChange={e=>setEditing(v=>({...v,recurrence:e.target.value}))}><option value="once">One-time</option><option value="daily">Every workday</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option><option value="unscheduled">Unscheduled</option></select></label><label className="field"><span>Start date</span><input type="date" className="input" min={today()} max={shift(today(),90)} value={editing.date} onChange={e=>setEditing(v=>({...v,date:e.target.value}))}/></label>{editing.recurrence==='weekly'&&<label className="field"><span>Weekday</span><select className="select" value={editing.weekday} onChange={e=>setEditing(v=>({...v,weekday:Number(e.target.value)}))}>{days.map((d,i)=><option key={d} value={i+1}>{d}</option>)}</select></label>}{editing.recurrence==='monthly'&&<><label className="field"><span>Day of month</span><input className="input" type="number" min="1" max="31" value={editing.monthDay} onChange={e=>setEditing(v=>({...v,monthDay:Number(e.target.value)}))}/></label><label className="row"><input type="checkbox" checked={!!editing.skipWeekend} onChange={e=>setEditing(v=>({...v,skipWeekend:e.target.checked}))}/>Move weekend to Monday</label></>}<label className="field"><span>Hours (blank if not set)</span><input className="input" type="number" min=".01" max="24" step=".01" value={editing.hours} onChange={e=>setEditing(v=>({...v,hours:e.target.value}))}/></label><label className="field"><span>Priority</span><select className="select" value={editing.priority} onChange={e=>setEditing(v=>({...v,priority:e.target.value}))}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></label></>}<label className="field"><span>Slack channel for daily updates</span><select className="select" value={editing.channelId} onChange={e=>setEditing(v=>({...v,channelId:e.target.value}))}><option value="">No project notification</option>{editing.channelId&&!channels.data?.channels?.some(c=>c.id===editing.channelId)&&<option value={editing.channelId}>{channelLabel(editing.channelName)}</option>}{(channels.data?.channels||[]).map(c=><option key={c.id} value={c.id}>{channelLabel(c.name)}</option>)}</select></label><p className="small muted">Changes apply to the recurring assignment going forward. Previously submitted work stays unchanged. No assignment notification is sent by editing.</p></div></Modal>}
    {dialog==='delete'&&editing&&<Modal title="Remove assignment" onClose={()=>!busy&&setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={()=>setDialog(null)}>Cancel</button><button className="btn btn-danger" disabled={busy} onClick={removeAssignment}>Remove assignment</button></>}><ErrorBox error={error}/><p>Remove <strong>{editing.title}</strong> from future work, including its recurring schedule? Past submitted entries and the project master task will remain.</p></Modal>}
    {dialog === 'channel' && <Modal title={channelForm.editing?'Edit Slack channel':'Add Slack channel'} onClose={()=>!busy&&setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={()=>setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={busy||!channelForm.name.trim().replace(/^#+\s*/, '')||!channelForm.id.trim()} onClick={createChannel}>{channelForm.editing?'Save changes':'Save channel'}</button></>}><div className="stack"><ErrorBox error={error}/><label className="field"><span>Channel name</span><input className="input" value={channelForm.name} onChange={e=>setChannelForm(v=>({...v,name:e.target.value}))}/></label><label className="field"><span>Slack channel ID</span><input className="input" placeholder="C0123456789" readOnly={channelForm.editing} value={channelForm.id} onChange={e=>setChannelForm(v=>({...v,id:e.target.value}))}/></label><p className="small muted">{channelForm.editing?'Only the display name changes. The Slack destination and existing assignments remain unchanged. To use a different channel ID, add it and use Channel beside an assignment.':'Invite the Workflow bot to the channel first.'}</p></div></Modal>}
    {dialog === 'manual' && <Modal title="Add project task" onClose={()=>!busy&&setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={()=>setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={busy||!manual.title.trim()} onClick={createManual}>Create & add to assignment</button></>}><div className="stack"><ErrorBox error={error}/><label className="field"><span>Task name</span><input className="input" maxLength={180} value={manual.title} onChange={e=>setManual(v=>({...v,title:e.target.value}))}/></label><label className="field"><span>Description</span><textarea className="input" value={manual.description} onChange={e=>setManual(v=>({...v,description:e.target.value}))}/></label><label className="field"><span>Frequency</span><select className="select" value={manual.frequency} onChange={e=>setManual(v=>({...v,frequency:e.target.value}))}>{['As needed','Daily','Weekly','Monthly'].map(x=><option key={x}>{x}</option>)}</select></label><label className="field"><span>Allocated hours</span><input className="input" type="number" min="0.01" max="24" step="0.01" value={manual.hours} onChange={e=>setManual(v=>({...v,hours:e.target.value}))}/></label><p className="small muted">The task is saved in this project’s master task list.</p></div></Modal>}
    {dialog === 'confirm' && <Modal title="Confirm assignments" onClose={() => !busy && setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={() => setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={publish}>{busy ? 'Confirming…' : notify?'Confirm & send to Slack':'Confirm assignments'}</button></>}><p>Assign {drafts.length} tasks ({clockHours(drafts)} h with set hours) {notify ? <>and immediately notify <strong>{channelLabel(selectedChannel?.name)}</strong>.</> : 'without a Slack notification.'} Employees will see these tasks in My Work and Daily Work. You can set or change their Slack channel later.</p><div className="distribution-review">{drafts.map((r,i) => <div key={i}><strong>{personName(r.memberId)} · {repeatLabel(r)}</strong><div>{taskName(r.workItemId)} · {r.hours || 'No fixed'} h</div></div>)}</div></Modal>}
    {dialog === 'import' && <Modal wide title="Review pasted task list" onClose={() => setDialog(null)} footer={<><button className="btn" onClick={() => setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={!importValid.length} onClick={() => { const rows = importValid.filter(r => !duplicate(r)); setDrafts(old => [...old, ...new Map(rows.map(row => [keyFor(row), row])).values()]); setDialog(null); toast(`${rows.length} matching rows reviewed; nothing has been sent.`); }}>Add {importValid.length} reviewed rows</button></>}><div className="stack"><p className="muted">Copy the Excel header and rows for this project. Exact task names, descriptions and employee names/emails are matched. Review unmatched names, weekdays and blank hours before adding.</p><textarea className="input" rows={5} value={paste} onChange={e => setPaste(e.target.value)} placeholder="Paste Excel cells here"/><button className="btn btn-outline" onClick={() => { try { setImportRows(reviewPastedRows(paste, tasks, people, week).map(r=>({...r,date:r.recurrence!=='once'&&r.date<today()?today():r.date}))); } catch(e) { toast(e.message); } }}>Review matches</button><div className="small muted" role="status">{importRows.length ? `${importValid.length} ready · ${importRows.length - importValid.length} need review or are already assigned` : ''}</div><div className="distribution-review">{importRows.map((r,i) => <div key={i}><strong>{r.title}</strong><p className="small muted">{r.description} · {r.personName} · {r.dayText || 'No weekday'} · {r.recurrence !== 'once' ? repeatLabel(r) : 'One-time / needs review'} · {r.originalHours || 'No fixed hours'}</p><div className="stack"><select aria-label="Match master task" className="select" value={r.workItemId} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v, workItemId:e.target.value, memberId:''} : v))}><option value="">Match existing master task</option>{tasks.map(t => <option key={t._id} value={t._id}>{t.title} — {t.description || ''}</option>)}</select><select aria-label="Match employee" className="select" value={r.memberId} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v, memberId:e.target.value} : v))}><option value="">Match employee</option>{people.filter(p => tasks.find(t => t._id === r.workItemId)?.eligible.includes(p._id)).map(p => <option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}</select><div className="row-wrap"><select aria-label="Repeat" className="select" value={r.recurrence||'once'} onChange={e=>setImportRows(old=>old.map((v,j)=>i===j?{...v,recurrence:e.target.value,monthDay:v.monthDay||10,weekday:v.weekday||1}:v))}><option value="once">One-time</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option><option value="daily">Every workday</option></select>{r.recurrence==='monthly'&&<input aria-label="Day of month" className="input" type="number" min="1" max="31" value={r.monthDay||10} onChange={e=>setImportRows(old=>old.map((v,j)=>i===j?{...v,monthDay:Number(e.target.value)}:v))}/>}<select aria-label="Match workday"  className="select" value={r.date} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v,date:e.target.value,weekday:new Date(e.target.value).getUTCDay()} : v))}><option value="">Choose date</option>{dates.map(d => <option key={d.date} value={d.date} disabled={d.date < today()}>{d.day}</option>)}</select><input aria-label="Allocate hours" className="input" type="number" min="0.01" max="24" step="0.01" value={r.hours} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v,hours:e.target.value,validHours:true} : v))}/><Badge cls={valid(r) && r.validHours ? 'b-success' : 'b-warning'}>{valid(r) && r.validHours ? 'Matched' : 'Needs review'}</Badge></div></div></div>)}</div></div></Modal>}
  </div>;
}
