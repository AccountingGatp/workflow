import { useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, ClipboardList, Plus, Send, Trash2, Search, Upload } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, useApi, useToast } from '../lib.jsx';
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
const keyFor = r => `${r.memberId}:${r.date}:${r.workItemId}`;
const statusNames = { pending: 'Not sent', sending: 'Sending', sent: 'Sent', failed: 'Slack refused', uncertain: 'Verify in Slack' };
const weekdayHint = (task, day) => new RegExp(`\\b${day.toLowerCase()}\\b`, 'i').test(`${task.executionDay || ''} ${task.frequency || ''}`);
const hoursHint = task => /^\d+(?:\.\d+)?$/.test(String(task?.hours || '').trim()) ? String(task.hours) : '';


function TodayAssignments({ data }) {
  const assignments = data?.assignments || [];
  if (!assignments.length) return null;
  return <section className="card card-pad stack assigned-work-home"><div className="row-wrap"><h2>Assigned to you today</h2><Badge cls="b-primary">{assignments.length} tasks · {clockHours(assignments)} h</Badge><div className="spacer" /><Link to="/daily-work" className="btn btn-primary btn-sm">Open Daily Work</Link></div>
    <div className="table-wrap"><table><thead><tr><th>Project / task</th><th>Assigned by</th><th>Planned hours</th></tr></thead><tbody>{assignments.map(p => <tr key={p._id}><td><strong>{p.title}</strong><div className="small muted">{p.projectName}</div></td><td>{p.assignedByName}</td><td>{p.hours == null ? 'Enter hours' : `${p.hours} h`}</td></tr>)}</tbody></table></div></section>;
}
export function MyAssignedWork() {
  const response = useApi(`${root}/mine?date=${today()}`);
  return <TodayAssignments data={response.data} />;
}

export default function WorkDistribution() {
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
  const selectedChannel = channels.data?.channels.find(c => c.id === channelId);
  const dayRows = confirmed.filter(r => r.date === date);
  const personName = id => people.find(p => p._id === id)?.name || 'Select employee';
  const taskName = id => tasks.find(t => t._id === id)?.title || 'Select task';
  const duplicate = row => [...drafts, ...confirmed].some(other => keyFor(other) === keyFor(row));
  const add = task => {
    const row = { workItemId: task._id, memberId: employee, date, hours: hoursHint(task), priority: 'normal' };
    if (!duplicate(row)) setDrafts(old => [...old, row]);
  };
  const changeProject = value => {
    if (drafts.length && !window.confirm('Discard the unconfirmed assignments for this project?')) return;
    setProject(value); setEmployee(''); setDrafts([]); setSearch(''); setError(null); setImportRows([]);
  };
  const changeWeek = offset => { if (!drafts.length || window.confirm('Discard unconfirmed assignments before changing week?')) { setDrafts([]); setWeek(w => shift(w, offset)); } };
  const patch = (index, values) => setDrafts(old => old.map((r, i) => i === index ? { ...r, ...values } : r));
  const valid = r => r.memberId && tasks.find(t => t._id === r.workItemId)?.eligible.includes(r.memberId) && r.date >= today() && dates.some(d => d.date === r.date) && (r.hours === '' || Number(r.hours) > 0 && Number(r.hours) <= 24);
  const importValid = importRows.filter(r => valid(r) && r.validHours && !duplicate(r));
  const draftValid = drafts.length <= 40 && drafts.every(valid) && new Set(drafts.map(keyFor)).size === drafts.length && drafts.every(row => !confirmed.some(p => keyFor(p) === keyFor(row)));
  async function publish() {
    if (busy || !draftValid || !selectedChannel || !drafts.length) return;
    setBusy(true); setError(null);
    try {
      const result = await api(`${root}/projects/${project}/confirm`, { method: 'POST', body: { rows: drafts, channelId } });
      setDrafts([]); setDialog(null); info.reload();
      const unsent = result.assignments.filter(p => p.delivery !== 'sent').length;
      toast(`${result.created} assigned${result.skipped ? `, ${result.skipped} already assigned` : ''}.${unsent ? ` ${unsent} Slack deliveries need attention.` : ' Slack confirmed.'}`);
    } catch (e) { setError(e); setDialog(null); info.reload(); } finally { setBusy(false); }
  }
  async function retry(row) {
    setBusy(true); setError(null);
    try { const p = await api(`${root}/assignments/${row._id}/retry`, { method: 'POST' }); toast(statusNames[p.delivery]); info.reload(); } catch(e) { setError(e); } finally { setBusy(false); }
  }
  return <div className="stack distribution-page">
    <PageHead title="Work Distribution" subtitle="Plan tasks from your existing project register and confirm assignments for each workday." />
    <ErrorBox error={error || projects.error || info.error || channels.error} />
    <section className="card card-pad stack distribution-controls">
      <div className="distribution-filter-grid"><label className="field"><span>Project</span><select className="select" value={project} onChange={e => changeProject(e.target.value)} disabled={busy}><option value="">Choose a project</option>{(projects.data?.projects || []).map(p => <option key={p._id} value={p._id}>{p.name}</option>)}</select></label>
        <label className="field"><span>Employee</span><select className="select" value={employee} onChange={e => setEmployee(e.target.value)} disabled={!project || busy}><option value="">Choose an employee</option>{people.map(p => <option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}</select></label>
        <label className="field"><span>Slack channel</span><select className="select" value={channelId} onChange={e => setChannelId(e.target.value)} disabled={busy}><option value="">Select destination</option>{(channels.data?.channels || []).map(c => <option key={c.id} value={c.id}>#{c.name}</option>)}</select></label></div>
      <div className="row-wrap"><CalendarDays size={18}/><strong>{weekLabel(week)}</strong><button className="btn btn-outline icon-btn" aria-label="Previous week" onClick={() => changeWeek(-7)} disabled={busy}><ChevronLeft size={17}/></button><button className="btn btn-outline icon-btn" aria-label="Next week" onClick={() => changeWeek(7)} disabled={busy}><ChevronRight size={17}/></button><div className="spacer"/><button className="btn btn-outline btn-sm" disabled={!project || busy || info.loading} onClick={() => { setDialog('import'); setPaste(''); setImportRows([]); }}><Upload size={16}/> Paste task list</button></div>
      <div className="distribution-days" role="group" aria-label="Workday">{dates.map((d,i) => <button key={d.date} className={`distribution-day ${weekday === i ? 'selected' : ''}`} aria-pressed={weekday === i} onClick={() => setWeekday(i)}><strong>{d.day}</strong><span>{shortDate(d.date)}</span><small>{confirmed.filter(r => r.date === d.date).length} assigned</small></button>)}</div>
    </section>
    {!project ? <div className="card"><Empty icon={ClipboardList} title="Choose a project to plan work" /></div> : info.loading ? <Skeleton /> : <>
      <div className="distribution-grid">
        <section className="card stack distribution-catalog"><div className="card-head"><h3>Master tasks</h3><Badge cls="b-primary">{available.length}</Badge></div><div className="distribution-search daily-search"><Search size={17}/><input className="input" type="search" placeholder="Search tasks and descriptions" value={search} onChange={e => setSearch(e.target.value)}/></div>
          <div className="distribution-scroll">{available.length ? available.map(t => <div className="distribution-task" key={t._id}><div><strong>{t.title}</strong>{t.description && <p className="small muted">{t.description}</p>}<div className="row-wrap small muted">{t.frequency}<span>{t.hours ? `${t.hours} h allocation` : 'Hours not set'}</span>{weekdayHint(t, days[weekday]) && <Badge cls="b-primary">{days[weekday]}</Badge>}</div></div><button className="btn btn-tonal btn-sm" disabled={!employee || date < today() || busy || duplicate({ memberId: employee, date, workItemId: t._id })} onClick={() => add(t)}><Plus size={15}/> Add</button></div>) : <Empty title="No matching master tasks" />}</div>
        </section>
        <section className="card stack distribution-drafts"><div className="card-head"><div><h3>Assignments to confirm</h3><span className="small muted">{drafts.length} tasks · {clockHours(drafts)} h planned</span></div><button className="btn btn-primary btn-sm" disabled={!drafts.length || !draftValid || !selectedChannel || busy} onClick={() => setDialog('confirm')}><Send size={16}/> Confirm & send</button></div>
          <div className="distribution-scroll">{!drafts.length ? <Empty icon={ClipboardList} title="No assignments selected">Choose an employee, weekday and master task.</Empty> : drafts.map((r,i) => <div className="distribution-draft" key={`${r.workItemId}-${i}`}><div className="row-wrap"><strong>{taskName(r.workItemId)}</strong><div className="spacer"/><button className="btn btn-ghost icon-btn" aria-label="Remove draft" onClick={() => setDrafts(old => old.filter((_,j) => i !== j))} disabled={busy}><Trash2 size={16}/></button></div><div className="small muted">{personName(r.memberId)}</div><div className="distribution-draft-fields"><label className="field"><span>Workday</span><select className="select" value={r.date} onChange={e => patch(i,{date:e.target.value})}>{dates.map(d => <option key={d.date} value={d.date} disabled={d.date < today()}>{d.day} · {shortDate(d.date)}</option>)}</select></label><label className="field"><span>Hours</span><input className="input" type="number" min="0.01" max="24" step="0.01" placeholder="Not set" value={r.hours} onChange={e => patch(i,{hours:e.target.value})}/></label><label className="field"><span>Priority</span><select className="select" value={r.priority} onChange={e => patch(i,{priority:e.target.value})}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></label></div></div>)}</div>
        </section>
      </div>
      <section className="card"><div className="card-head"><div><h3>{days[weekday]} · Confirmed assignments</h3><p className="small muted">{dayRows.length} tasks · {clockHours(dayRows)} h planned</p></div></div>{!dayRows.length ? <Empty title="No confirmed assignments for this day"/> : <div className="table-wrap distribution-table"><table><thead><tr><th>Employee</th><th>Task</th><th>Hours</th><th>Assigned by</th><th>Slack</th><th>Action</th></tr></thead><tbody>{dayRows.map(r => <tr key={r._id}><td>{r.memberName}</td><td><strong>{r.title}</strong></td><td>{r.hours == null ? 'Not set' : `${r.hours} h`}</td><td>{r.assignedByName}</td><td><Badge cls={r.delivery === 'sent' ? 'b-success' : r.delivery === 'failed' ? 'b-danger' : 'b-warning'}>{statusNames[r.delivery]}</Badge><div className="small muted">#{r.channelName}</div></td><td>{['failed','pending'].includes(r.delivery) && <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => retry(r)}>Retry Slack</button>}</td></tr>)}</tbody></table></div>}</section>
    </>}
    {dialog === 'confirm' && <Modal title="Confirm assignments" onClose={() => !busy && setDialog(null)} footer={<><button className="btn" disabled={busy} onClick={() => setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={publish}>{busy ? 'Confirming…' : 'Confirm & send to Slack'}</button></>}><p>Assign {drafts.length} tasks ({clockHours(drafts)} h with set hours) and immediately notify <strong>#{selectedChannel?.name}</strong>. Employees will see these tasks in Daily Work on the selected dates.</p><div className="distribution-review">{drafts.map((r,i) => <div key={i}><strong>{personName(r.memberId)} · {shortDate(r.date)}</strong><div>{taskName(r.workItemId)} · {r.hours || 'No fixed'} h</div></div>)}</div></Modal>}
    {dialog === 'import' && <Modal wide title="Review pasted task list" onClose={() => setDialog(null)} footer={<><button className="btn" onClick={() => setDialog(null)}>Cancel</button><button className="btn btn-primary" disabled={!importValid.length} onClick={() => { const rows = importValid.filter(r => !duplicate(r)); setDrafts(old => [...old, ...new Map(rows.map(row => [keyFor(row), row])).values()]); setDialog(null); toast(`${rows.length} matching rows reviewed; nothing has been sent.`); }}>Add {importValid.length} reviewed rows</button></>}><div className="stack"><p className="muted">Copy the Excel header and rows for this project. Exact task names, descriptions and employee names/emails are matched. Review unmatched names, weekdays and blank hours before adding.</p><textarea className="input" rows={5} value={paste} onChange={e => setPaste(e.target.value)} placeholder="Paste Excel cells here"/><button className="btn btn-outline" onClick={() => { try { setImportRows(reviewPastedRows(paste, tasks, people, week)); } catch(e) { toast(e.message); } }}>Review matches</button><div className="small muted" role="status">{importRows.length ? `${importValid.length} ready · ${importRows.length - importValid.length} need review or are already assigned` : ''}</div><div className="distribution-review">{importRows.map((r,i) => <div key={i}><strong>{r.title}</strong><p className="small muted">{r.description} · {r.personName} · {r.dayText || 'No weekday'} · {r.originalHours || 'No fixed hours'}</p><div className="stack"><select aria-label="Match master task" className="select" value={r.workItemId} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v, workItemId:e.target.value, memberId:''} : v))}><option value="">Match existing master task</option>{tasks.map(t => <option key={t._id} value={t._id}>{t.title} — {t.description || ''}</option>)}</select><select aria-label="Match employee" className="select" value={r.memberId} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v, memberId:e.target.value} : v))}><option value="">Match employee</option>{people.filter(p => tasks.find(t => t._id === r.workItemId)?.eligible.includes(p._id)).map(p => <option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}</select><div className="row-wrap"><select aria-label="Match workday" className="select" value={r.date} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v,date:e.target.value} : v))}><option value="">Choose date</option>{dates.map(d => <option key={d.date} value={d.date} disabled={d.date < today()}>{d.day}</option>)}</select><input aria-label="Allocate hours" className="input" type="number" min="0.01" max="24" step="0.01" value={r.hours} onChange={e => setImportRows(old => old.map((v,j) => i === j ? {...v,hours:e.target.value,validHours:true} : v))}/><Badge cls={valid(r) && r.validHours ? 'b-success' : 'b-warning'}>{valid(r) && r.validHours ? 'Matched' : 'Needs review'}</Badge></div></div></div>)}</div></div></Modal>}
  </div>;
}
