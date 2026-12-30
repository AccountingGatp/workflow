import { useState } from 'react';
import { Bell, CalendarDays, Clock, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, useApi, useToast } from '../lib.jsx';
import { Badge, Empty, ErrorBox, Modal, PageHead, Skeleton } from '../ui.jsx';
import AutomaticLeaveSettings from './automatic-leave-settings.jsx';

const path = '/daily-work/settings/reminders';
const newReminder = { name: '', time: '18:00', message: '', enabled: true };
const displayTime = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
const schedule = (time) => time ? `Weekdays at ${displayTime.format(new Date(`2000-01-01T${time}Z`))} IST` : 'Choose a reminder time';
const deliveryTime = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const deliveryLabels = { sent: 'Sent', sending: 'Sending', failed: 'Delivery failed', uncertain: 'Delivery unconfirmed' };

function reminderDelivery(delivery) {
  if (!delivery) return 'No delivery recorded today';
  return `${deliveryLabels[delivery.state]} · ${deliveryTime.format(new Date(delivery.startedAt))} IST`;
}

function ReminderMessage({ reminder }) {
  return <div className="reminder-message">
    <span className="reminder-mention">@channel</span>
    {reminder.message || 'Your reminder message will appear here.'}
  </div>;
}

function ReminderEditor({ reminder, onClose, onSaved, onDelete }) {
  const [draft, setDraft] = useState(reminder);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const set = (key, value) => setDraft((previous) => ({ ...previous, [key]: value }));
  const close = () => { if (!saving) onClose(); };

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      onSaved(await api(draft._id ? `${path}/${draft._id}` : path, {
        method: draft._id ? 'PUT' : 'POST', body: draft,
      }));
    } catch (error) {
      setError(error);
      setSaving(false);
    }
  }

  return <Modal wide title={draft._id ? 'Edit Slack reminder' : 'Add Slack reminder'} onClose={close} footer={<>
    {draft._id && <button type="button" className="btn btn-danger" disabled={saving} onClick={()=>onDelete(reminder)}><Trash2 size={14}/> Delete reminder</button>}
    <div className="spacer"/>
    <button type="button" className="btn btn-ghost" disabled={saving} onClick={close}>Cancel</button>
    <button type="submit" className="btn btn-primary" form="reminder-editor" disabled={saving || !draft.name.trim() || !draft.message.trim() || !draft.time}>
      {saving ? 'Saving…' : 'Save reminder'}
    </button>
  </>}>
    <form id="reminder-editor" className="stack" onSubmit={save}>
      <ErrorBox error={error} />
      <fieldset className="reminder-fields stack" disabled={saving}>
        <div className="grid grid-2">
          <label className="field">Reminder name<input className="input" autoFocus required maxLength={80}
            value={draft.name} onChange={(event) => set('name', event.target.value)} /></label>
          <label className="field">Weekday send time (IST)<input className="input" type="time" required
            value={draft.time} onChange={(event) => set('time', event.target.value)} /></label>
        </div>
        <label className="field">Slack message<textarea className="textarea" required maxLength={1000} rows={4}
          value={draft.message} onChange={(event) => set('message', event.target.value)} /></label>
        <label className="row"><input type="checkbox" checked={draft.enabled}
          onChange={(event) => set('enabled', event.target.checked)} /> Enable reminder</label>
      </fieldset>
      <section className="reminder-preview stack" aria-label="Slack message preview">
        <div className="row-wrap reminder-preview-head"><strong>Slack preview</strong><span className="small muted">{schedule(draft.time)}</span></div>
        <ReminderMessage reminder={draft} />
      </section>
    </form>
  </Modal>;
}

function ToggleSettings({ title, sectionId, description, label, data, error, save, success }) {
  const toast = useToast();
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const close = () => { if (!saving) { setDraft(null); setSaveError(null); } };
  async function submit(event) {
    event.preventDefault(); setSaving(true); setSaveError(null);
    try { await save(draft); toast(success(draft)); setDraft(null); }
    catch (err) { setSaveError(err); }
    finally { setSaving(false); }
  }
  return <section className="card card-pad stack" aria-labelledby={sectionId}>
    <div className="row-wrap reminder-section-head">
      <div><h2 id={sectionId}>{title}</h2><p className="small muted">{description}</p></div>
      <div className="row-wrap">{data && <Badge cls={data.enabled?'b-success':''}>{data.enabled?'Enabled':'Disabled'}</Badge>}
        <button className="btn btn-sm" disabled={!data || saving} onClick={()=>{setSaveError(null);setDraft(data.enabled===true);}}><Pencil size={14}/> Edit</button></div>
    </div>
    <ErrorBox error={error}/>
    {draft!==null && <Modal title={'Edit '+title.toLowerCase()} onClose={close} footer={<>
      <button className="btn" disabled={saving} onClick={close}>Cancel</button>
      <button className="btn btn-primary" type="submit" form={sectionId+'-form'} disabled={saving || draft===data?.enabled}>{saving?'Saving…':'Save settings'}</button>
    </>}><form className="stack" id={sectionId+'-form'} onSubmit={submit}>
      <ErrorBox error={saveError}/><p className="small muted">{description}</p>
      <label className="row"><input type="checkbox" role="switch" checked={draft} disabled={saving} onChange={e=>setDraft(e.target.checked)}/>{label}</label>
    </form></Modal>}
  </section>;
}

function MailSettings({ mail, saveMail }) {
  return <ToggleSettings title="Mail" sectionId="mail-settings" description="Control Mail access and inbox syncing for everyone in Workflow."
    label="Enable Mail" data={mail.data} error={mail.error} save={saveMail} success={enabled=>enabled?'Mail turned on.':'Mail turned off.'}/>;
}
function ProjectAccessSettings() {
  const endpoint = '/settings/project-access';
  const { data, error } = useApi(endpoint);
  const [saved, setSaved] = useState(null);
  return <ToggleSettings title="Project access" sectionId="project-access-settings"
    description="Give active staff access to all projects. Individual assignments are preserved."
    label="Give everyone access to all projects" data={saved || data} error={error}
    save={async enabled=>setSaved(await api(endpoint,{method:'PUT',body:{enabled}}))}
    success={enabled=>enabled?'Access to all projects enabled.':'Workspace-wide project access turned off.'}/>;
}

function ShortfallSettings() {
  const endpoint = '/daily-work/settings/shortfall';
  const { data, error, loading } = useApi(endpoint);
  const [draft, setDraft] = useState(null);
  const [saved, setSaved] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const toast = useToast();
  const current = saved || data;
  const value = draft || current?.settings;
  const change = (key, v) => setDraft(previous => ({ ...(previous || current.settings), [key]: v }));
  const recipient = current?.people.find(p => p.id === value?.recipientId);
  const savedRecipient = current?.people.find(p=>p.id===current.settings?.recipientId);
  const close = () => { if(!saving) {setDraft(null);setSaveError(null);} };
  const hours = Number(value?.minimumHours);
  const valid = hours >= .01 && hours <= 24 && Math.abs(hours * 100 - Math.round(hours * 100)) < 1e-8;
  async function save(event) {
    event.preventDefault();
    if (!valid || (value.enabled && !recipient?.hasSlackId)) return;
    setSaving(true); setSaveError(null);
    try {
      setSaved(await api(endpoint, { method: 'PUT', body: { ...value, minimumHours: hours } }));
      setDraft(null); toast('Daily Work shortfall settings saved.');
    } catch (error) { setSaveError(error); }
    finally { setSaving(false); }
  }
  return <section className="card card-pad stack" aria-labelledby="shortfall-settings">
    <div className="row-wrap reminder-section-head">
      <div><h2 id="shortfall-settings">Daily Work shortfall notification</h2>
        <p className="small muted">{current?.settings?.enabled ? 'Below '+current.settings.minimumHours+' h · '+(savedRecipient?.name || 'No recipient') : 'Tag a person when submitted hours fall below the minimum.'}</p></div>
      <div className="row-wrap">{current && <Badge cls={current.settings.enabled?'b-success':''}>{current.settings.enabled?'Enabled':'Disabled'}</Badge>}
        <button className="btn btn-sm" disabled={!current || saving} onClick={()=>{setSaveError(null);setDraft({...current.settings});}}><Pencil size={14}/> Edit</button></div>
    </div>
    <ErrorBox error={error}/>
    {loading && !value && <Skeleton rows={1}/>}
    {draft && <Modal wide title="Edit shortfall notification" onClose={close} footer={<>
      <button className="btn" disabled={saving} onClick={close}>Cancel</button>
      <button className="btn btn-primary" form="shortfall-editor" type="submit" disabled={saving || !valid || (value.enabled && !recipient?.hasSlackId)}>{saving?'Saving…':'Save settings'}</button>
    </>}><form id="shortfall-editor" className="stack" onSubmit={save}>
      <ErrorBox error={saveError}/>
      <p className="small muted">Tag the selected person in existing Daily Work Slack messages. No extra messages are sent.</p>
      <label className="row"><input type="checkbox" role="switch" checked={value.enabled} disabled={saving} onChange={e=>change('enabled',e.target.checked)}/> Enable shortfall notification</label>
      <div className="grid grid-2">
        <label className="field">Minimum daily hours<input className="input" type="number" min=".01" max="24" step=".01" required disabled={saving} value={value.minimumHours} onChange={e=>change('minimumHours',e.target.value)}/></label>
        <label className="field">Notify person<select className="select" value={value.recipientId || ''} disabled={saving} onChange={e=>change('recipientId',e.target.value||null)}>
          <option value="">Select person</option>
          {value.recipientId && !recipient && <option value={value.recipientId}>Previously selected person (unavailable)</option>}
          {current.people.map(p=><option key={p.id} value={p.id} disabled={!p.hasSlackId}>{p.name} · {p.email}{p.hasSlackId?'':' (Slack ID missing)'}</option>)}
        </select></label>
      </div>
      {value.enabled && !recipient?.hasSlackId && <p className="small" role="status">Notification cannot tag anyone until the selected active person's Slack member ID is saved in People. Normal submissions are unaffected.</p>}
      <label className="row"><input type="checkbox" checked={value.excludeLeave} disabled={saving} onChange={e=>change('excludeLeave',e.target.checked)}/> Exclude employees on leave for the submission date</label>
      <label className="row"><input type="checkbox" checked={value.excludeManagement} disabled={saving} onChange={e=>change('excludeManagement',e.target.checked)}/> Exclude Managers and Super Admins</label>
      {value.enabled && recipient?.hasSlackId && valid && <div className="reminder-preview stack"><strong>Slack preview</strong><div className="reminder-message">⚠️ Daily work shortfall: {Math.min(hours,1.5)}h<br/><span className="reminder-mention">@{recipient.name}</span> — Total submitted hours: {Math.max(0,Math.round((hours-1.5)*100)/100)}h / {hours}h.</div></div>}
    </form></Modal>}
  </section>;
}

const holidayEndpoint = '/daily-work/settings/holidays';
const holidayDateLabel = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric', weekday: 'short' });

function HolidaySettings() {
  const { data, error, loading, reload } = useApi(holidayEndpoint);
  const [saved, setSaved] = useState(null);
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();
  const rows = (saved || data)?.holidays || [];
  const shown = rows.filter(h => (h.name + ' ' + h.date + ' ' + holidayDateLabel.format(new Date(h.date))).toLowerCase().includes(search.toLowerCase().trim()));
  const close = () => { if (!busy) { setEditing(null); setRemoving(null); setActionError(null); } };
  const open = (holiday) => { setActionError(null); setEditing(holiday ? {...holiday, originalDate: holiday.date} : {date:'', name:''}); };
  async function submit(event) {
    event.preventDefault();
    if (!editing.name.trim() || !editing.date || busy) return;
    if (!editing.originalDate && rows.some(h => h.date === editing.date)) { setActionError(new Error('A holiday already exists on this date. Edit it instead.')); return; }
    setBusy(true); setActionError(null);
    try {
      setSaved(await api(holidayEndpoint + '/' + editing.date, {method:'PUT', body:{name:editing.name}}));
      setEditing(null); toast('Holiday saved.');
    } catch (e) { setActionError(e); } finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true); setActionError(null);
    try {
      setSaved(await api(holidayEndpoint + '/' + removing.date, {method:'DELETE'}));
      setRemoving(null); toast('Holiday removed.');
    } catch(e) { setActionError(e); } finally { setBusy(false); }
  }
  return <section className="card card-pad stack" aria-labelledby="holiday-settings">
    <div className="row-wrap reminder-section-head">
      <div><h2 id="holiday-settings" className="row"><CalendarDays size={18}/> Company holidays</h2>
        <p className="small muted">{rows.length} holidays · All shifts, IST</p></div>
      <button className="btn btn-sm" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}><Pencil size={14}/> {expanded?'Done':'Edit'}</button>
    </div>
    <ErrorBox error={error}/>
    {expanded && <>
    <p className="small muted">Holidays pause submission and status reminders; client deadlines remain active.</p>
    <div className="row-wrap">
      <input className="input" type="search" aria-label="Search holidays" placeholder="Search name or date" value={search} onChange={e=>setSearch(e.target.value)}/>
      <span className="small muted">{shown.length} of {rows.length} holidays</span><div className="spacer"/>
      <button className="btn btn-sm" onClick={()=>{setSaved(null);reload();}}><RefreshCw size={14}/> Refresh</button>
      <button className="btn btn-primary btn-sm" disabled={loading || !!error} onClick={()=>open(null)}><Plus size={14}/> Add holiday</button>
    </div>
    {loading ? <Skeleton rows={2}/> : shown.length ? <div className="table-wrap" style={{maxHeight:360,overflow:'auto'}}><table>
      <thead><tr><th>Holiday</th><th>Date</th><th>Applies to</th><th>Actions</th></tr></thead>
      <tbody>{shown.map(h=><tr key={h.date}><td><strong>{h.name}</strong></td><td>{holidayDateLabel.format(new Date(h.date))}</td><td>All shifts</td>
        <td><div className="row-wrap"><button className="btn btn-sm" aria-label={'Edit '+h.name} onClick={()=>open(h)}><Pencil size={14}/> Edit</button>
</div></td></tr>)}</tbody>
    </table></div> : <Empty icon={CalendarDays} title={search?'No matching holidays':'No holidays'}/>}
    </>}
    {editing && <Modal title={editing.originalDate?'Edit holiday':'Add holiday'} onClose={close} footer={<>
      {editing.originalDate && <button className="btn btn-danger" disabled={busy} onClick={()=>{setRemoving(rows.find(h=>h.date===editing.originalDate) || {...editing,date:editing.originalDate});setEditing(null);setActionError(null);}}><Trash2 size={14}/> Remove holiday</button>}<div className="spacer"/>
      <button className="btn" disabled={busy} onClick={close}>Cancel</button><button className="btn btn-primary" type="submit" form="holiday-editor" disabled={busy || !editing.date || !editing.name.trim()}>{busy?'Saving…':'Save holiday'}</button>
    </>}>
      <form className="stack" id="holiday-editor" onSubmit={submit}><ErrorBox error={actionError}/>
        <label className="field">Holiday name<input autoFocus required maxLength={100} className="input" value={editing.name} disabled={busy} onChange={e=>setEditing(v=>({...v,name:e.target.value}))}/></label>
        <label className="field">Date (IST)<input type="date" required className="input" value={editing.date} disabled={busy || !!editing.originalDate} onChange={e=>setEditing(v=>({...v,date:e.target.value}))}/></label>
        {editing.originalDate && <p className="small muted">To change the date, remove this entry and add the correct date.</p>}
      </form>
    </Modal>}
    {removing && <Modal title="Remove holiday?" onClose={close} footer={<>
      <button className="btn" disabled={busy} onClick={close}>Cancel</button><button className="btn btn-danger" disabled={busy} onClick={remove}>{busy?'Removing…':'Remove holiday'}</button>
    </>}><div className="stack"><p><strong>{removing.name}</strong> on {holidayDateLabel.format(new Date(removing.date))} will become a regular calendar day. Existing work history is not changed.</p><ErrorBox error={actionError}/></div></Modal>}
  </section>;
}

export default function Settings({ mail, saveMail }) {
  const { data, error, loading, reload } = useApi(path);
  const [saved, setSaved] = useState(null);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();
  const current = saved || data;
  const closeDelete = () => { if (!removing) setDeleting(null); };

  async function deleteReminder() {
    setRemoving(true);
    setDeleteError(null);
    try {
      setSaved(await api(`${path}/${deleting._id}`, { method: 'DELETE' }));
      setDeleting(null);
      toast('Reminder deleted.');
    } catch (error) {
      setDeleteError(error);
    } finally {
      setRemoving(false);
    }
  }

  return <>
    <PageHead title="Settings" />
    <div className="stack">
    <ProjectAccessSettings />
    <MailSettings mail={mail} saveMail={saveMail} />
    <ShortfallSettings />
    <HolidaySettings />
    <AutomaticLeaveSettings />
    <section className="card card-pad stack" aria-labelledby="slack-reminders">
      <div className="row-wrap reminder-section-head">
        <div><h2 id="slack-reminders">Slack reminders</h2>
          <p className="small muted">{current?.reminders?.filter(r=>r.enabled).length || 0} enabled · {current?.reminders?.length || 0} total · Weekdays, IST</p></div>
        <button className="btn btn-sm" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}><Pencil size={14}/> {expanded?'Done':'Edit'}</button>
      </div>
      <ErrorBox error={error} />
      {expanded && <>
        <div className="row-wrap">
          <button type="button" className="btn" onClick={() => { setSaved(null); reload(); }}><RefreshCw size={16} /> Refresh status</button>
          <button type="button" className="btn btn-primary" disabled={!current} onClick={() => setEditing(newReminder)}><Plus size={16} /> Add reminder</button>
        </div>
      {loading && <Skeleton rows={2} />}
      {current && !current.slackConfigured && <p className="form-note">Set up the Daily Work Slack bot and channel to start sending reminders.</p>}
      {current?.reminders.length === 0 && <div className="card"><Empty icon={Bell} title="No Slack reminders" /></div>}
      {current?.reminders.map((reminder) => <article key={reminder._id} className="card card-pad stack reminder-card">
        <div className="row-wrap reminder-section-head">
          <div className="row-wrap">
            <Bell size={17} aria-hidden="true" />
            <h3>{reminder.name}</h3>
            <Badge cls={reminder.enabled ? 'b-success' : ''}>{reminder.enabled ? 'Enabled' : 'Paused'}</Badge>
          </div>
          <div className="row-wrap">
            <button type="button" className="btn btn-sm" aria-label={`Edit ${reminder.name}`} onClick={() => setEditing(reminder)}><Pencil size={14} /> Edit</button>

          </div>
        </div>
        <div className="row small muted"><Clock size={14} aria-hidden="true" />{schedule(reminder.time)}</div>
        <ReminderMessage reminder={reminder} />
        <p className="small muted">{reminderDelivery(reminder.delivery)}</p>
      </article>)}
      </>}
    </section>
    </div>
    {editing && <ReminderEditor reminder={editing} onClose={() => setEditing(null)} onDelete={reminder=>{setEditing(null);setDeleteError(null);setDeleting(reminder);}} onSaved={(response) => {
      setSaved(response);
      setEditing(null);
      toast('Reminder saved.');
    }} />}
    {deleting && <Modal title="Delete Slack reminder?" onClose={closeDelete} footer={<>
      <button type="button" className="btn" autoFocus disabled={removing} onClick={closeDelete}>Cancel</button>
      <button type="button" className="btn btn-danger" disabled={removing} onClick={deleteReminder}>{removing ? 'Deleting…' : 'Delete reminder'}</button>
    </>}>
      <div className="stack">
        <p><strong>{deleting.name}</strong> will be removed from Settings and stop sending future reminders.</p>
        <ErrorBox error={deleteError} />
      </div>
    </Modal>}
  </>;
}
