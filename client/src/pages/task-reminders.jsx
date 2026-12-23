import { useState } from 'react';
import { Bell, Pencil, Plus, Search, Send, Trash2 } from 'lucide-react';
import { api, useApi, useToast } from '../lib.jsx';
import { Badge, Empty, ErrorBox, Modal, PageHead, Skeleton } from '../ui.jsx';

const path = '/task-reminders';
const statuses = { pending: 'Pending', completed: 'Completed' };
const filters = { open: 'All open', overdue: 'Overdue', today: 'Due today', upcoming: 'Upcoming', completed: 'Completed' };
const deliveryLabels = { sent: 'Sent', sending: 'Sending', failed: 'Slack refused it', uncertain: 'Not confirmed by Slack' };
const dateLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const timeLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
const sentLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

function bucket({ status, dueDate }, today) {
  if (status === 'completed') return 'completed';
  return dueDate < today ? 'overdue' : dueDate === today ? 'today' : 'upcoming';
}

function DueBadge({ reminder, today }) {
  const group = bucket(reminder, today);
  const days = Math.round((Date.parse(reminder.dueDate) - Date.parse(today)) / 864e5);
  if (group === 'completed') return <Badge cls="b-success">Completed</Badge>;
  if (group === 'overdue') return <Badge cls="b-danger">{-days} {days === -1 ? 'day' : 'days'} overdue</Badge>;
  if (group === 'today') return <Badge cls="b-warning">Due today</Badge>;
  return <Badge cls="b-primary">{days === 1 ? 'Tomorrow' : `In ${days} days`}</Badge>;
}

function channelLabel({ channelId, channelName }, channels) {
  if (!channelId) return 'Default channel';
  const name = channelName || channels.find(({ id }) => id === channelId)?.name;
  return name ? `#${name}` : channelId;
}

function ReminderEditor({ reminder, options, channels, channelsUnavailable, onClose, onSaved }) {
  const [draft, setDraft] = useState({
    client: reminder.client || '', task: reminder.task || '', assignee: reminder.assignee?._id || '',
    dueDate: reminder.dueDate, remindAt: reminder.remindAt || '10:00', status: reminder.status || 'pending',
    channelId: reminder.channelId || '',
    channelName: reminder.channelName || channels.find(({ id }) => id === reminder.channelId)?.name || '',
  });
  const [manualChannel, setManualChannel] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (event) => setDraft((previous) => ({ ...previous, [key]: event.target.value }));
  const close = () => { if (!saving) onClose(); };
  const people = options.data?.people || [];
  const former = reminder.assignee && options.data && !people.some(({ _id }) => _id === reminder.assignee._id);
  const person = people.find(({ _id }) => _id === draft.assignee);
  const willNotify = reminder._id && (draft.dueDate !== reminder.dueDate ||
    draft.remindAt !== reminder.remindAt || draft.assignee !== (reminder.assignee?._id || ''));

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const result = await api(reminder._id ? `${path}/${reminder._id}` : path, { method: reminder._id ? 'PUT' : 'POST', body: draft });
      onSaved(result.slackNotification);
    } catch (error) {
      setError(error);
      setSaving(false);
    }
  }

  return <Modal wide title={reminder._id ? 'Edit task reminder' : 'Add task reminder'} onClose={close} footer={<>
    <button type="button" className="btn btn-ghost" disabled={saving} onClick={close}>Cancel</button>
    <button type="submit" className="btn btn-primary" form="task-reminder-editor" disabled={saving || !options.data}>{saving ? 'Saving…' : willNotify ? 'Save and notify Slack' : 'Save reminder'}</button>
  </>}>
    <form id="task-reminder-editor" className="stack" onSubmit={save}>
      <ErrorBox error={error || options.error} />
      <label className="field">Client or project
        <input className="input" list="task-reminder-clients" autoFocus required maxLength={200} value={draft.client} onChange={set('client')} /></label>
      <datalist id="task-reminder-clients">{options.data?.clients.map((name) => <option key={name} value={name} />)}</datalist>
      <label className="field">Task
        <input className="input" required maxLength={200} value={draft.task} onChange={set('task')} /></label>
      <div className="grid grid-2">
        <label className="field">Responsible person
          <select className="select" required value={draft.assignee} onChange={set('assignee')}>
            <option value="">Choose a person</option>
            {former && <option value={reminder.assignee._id}>{reminder.assignee.name} (inactive)</option>}
            {people.map(({ _id, name }) => <option key={_id} value={_id}>{name}</option>)}
          </select></label>
        <label className="field">Status
          <select className="select" value={draft.status} onChange={set('status')}>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        <label className="field">Due date
          <input className="input" type="date" required value={draft.dueDate} onChange={set('dueDate')} /></label>
        <label className="field">Reminder time (IST)
          <input className="input" type="time" required max="23:45" value={draft.remindAt} onChange={set('remindAt')} /></label>
      </div>
      <label className="field">Slack channel
        <select className="select" value={manualChannel ? 'manual' : draft.channelId} onChange={(event) => {
          const channelId = event.target.value;
          setManualChannel(channelId === 'manual');
          if (channelId !== 'manual') setDraft((previous) => ({
            ...previous, channelId, channelName: channels.find(({ id }) => id === channelId)?.name || '',
          }));
        }}>
          <option value="">Default channel</option>
          {channels.map(({ id, name }) => <option key={id} value={id}>#{name}</option>)}
          {draft.channelId && !channels.some(({ id }) => id === draft.channelId) &&
            <option value={draft.channelId}>{channelLabel(draft, channels)}</option>}
          <option value="manual">Enter a channel ID and name</option>
        </select>
      </label>
      {manualChannel && <>
        <div className="grid grid-2">
          <label className="field">Slack channel ID
            <input className="input" required pattern="[CcGg][A-Za-z0-9]{8,31}" maxLength={32} placeholder="C012AB3CD"
              value={draft.channelId} onChange={set('channelId')} />
          </label>
          <label className="field">Channel name (optional)
            <input className="input" maxLength={80} placeholder="team-meet" value={draft.channelName} onChange={set('channelName')} />
          </label>
        </div>
        <p className="hint">Copy the ID from the channel’s Slack details. The name is how the channel appears in Workflow.</p>
      </>}
      {channelsUnavailable && !manualChannel &&
        <p className="small muted">Slack channels could not be loaded. You can enter a channel ID instead.</p>}
      <p className="hint">Slack posts on the due date at this time, then every day until the status is Completed. If the time has already passed today, it posts within a few minutes.</p>
      {person && !person.slack && <p className="form-note">{person.name} has no Slack member ID under People, so Slack will show the name without tagging them.</p>}
    </form>
  </Modal>;
}

export default function TaskReminders() {
  const { data, error, loading, reload } = useApi(path);
  const options = useApi(`${path}/options`);
  const channelList = useApi(data?.slackConfigured ? `${path}/channels` : null);
  const toast = useToast();
  const [filter, setFilter] = useState('open');
  const [search, setSearch] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(null);
  const [actionError, setActionError] = useState(null);
  const reminders = data?.reminders || [];
  const channelOptions = new Map((channelList.data?.channels || []).map((channel) => [channel.id, channel]));
  const reminderChannels = new Map();
  const assignees = new Map();
  for (const row of reminders) {
    if (row.assignee) assignees.set(row.assignee._id, row.assignee.name);
    const id = row.channelId || 'default';
    const saved = reminderChannels.get(id);
    if (!saved || row.channelName) reminderChannels.set(id, row);
    if (row.channelId && row.channelName && !channelOptions.has(id)) channelOptions.set(id, { id, name: row.channelName });
  }
  const channels = [...channelOptions.values()].sort((a, b) => a.name.localeCompare(b.name));
  const byName = (a, b) => a[1].localeCompare(b[1]);
  const channelFilters = [...reminderChannels].map(([id, row]) => [id, channelLabel(row, channels)]).sort(byName);
  const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matching = reminders.filter((row) => {
    if (assigneeFilter && row.assignee?._id !== assigneeFilter) return false;
    if (channelFilter && (row.channelId || 'default') !== channelFilter) return false;
    const text = [row.task, row.client, row.assignee?.name, row.createdBy?.name, channelLabel(row, channels), row.channelId]
      .filter(Boolean).join(' ').toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const groups = Object.fromEntries(Object.keys(filters).map((key) => [key, matching.filter((row) =>
    key === 'open' ? row.status !== 'completed' : bucket(row, data.today) === key)]));
  const visible = groups[filter];

  async function act(reminder, message, request) {
    setBusy(reminder._id);
    setActionError(null);
    try {
      await request();
      toast(message);
      setDeleting(null);
    } catch (error) {
      setActionError(error);
    } finally {
      setBusy(null);
      reload();
    }
  }
  const closeDelete = () => { if (!busy) setDeleting(null); };

  return <>
    <PageHead title="Task Reminders" subtitle="Slack reminders for due and overdue tasks. Times are in India Standard Time.">
      <button type="button" className="btn btn-primary" disabled={!data} onClick={() => setEditing({ dueDate: data.today })}><Plus size={18} />Add reminder</button>
    </PageHead>
    <div className="stack task-reminders">
      <ErrorBox error={error || (!deleting && actionError)} />
      {data && !data.slackConfigured && <p className="form-note">Slack is not set up on this server, so reminders are saved but not sent.</p>}
      {data && <div className="task-reminder-filters" role="group" aria-label="Search and filter reminders">
        <label className="task-reminder-search">
          <Search size={16} aria-hidden="true" />
          <input className="input" type="search" aria-label="Search reminders"
            placeholder="Search task, client, person or channel" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
        <select className="select" aria-label="Filter by responsible person" value={assigneeFilter} onChange={(event) => setAssigneeFilter(event.target.value)}>
          <option value="">All people</option>
          {assigneeFilter && !assignees.has(assigneeFilter) && <option value={assigneeFilter}>No matching person</option>}
          {[...assignees].sort(byName).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className="select" aria-label="Filter by Slack channel" value={channelFilter} onChange={(event) => setChannelFilter(event.target.value)}>
          <option value="">All channels</option>
          {channelFilter && !reminderChannels.has(channelFilter) && <option value={channelFilter}>No matching channel</option>}
          {channelFilters.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>}
      {data && <div className="chips" role="group" aria-label="Filter reminders">
        {Object.entries(filters).map(([key, label]) => <button key={key} type="button" className={`chip ${filter === key ? 'on' : ''}`}
          aria-pressed={filter === key} onClick={() => setFilter(key)}>{label} ({groups[key].length})</button>)}
      </div>}
      {loading && <Skeleton rows={3} />}
      {data && <div className="card">
        {!visible.length ? <Empty icon={Bell} title={reminders.length ? 'No reminders match these filters' : 'No task reminders yet'} /> :
          <div className="table-wrap task-reminder-scroll" tabIndex={0} role="region" aria-label="Task reminders list"><table className="task-reminder-table">
            <thead><tr>
              <th scope="col">Name</th><th scope="col">Client</th><th scope="col">Task</th><th scope="col">Due date</th>
              <th scope="col">Reminder</th><th scope="col">Status</th><th scope="col" aria-label="Actions" />
            </tr></thead>
            <tbody>{visible.map((row) => <tr key={row._id}>
              <td>{row.assignee?.name || 'Unknown'}<div className="small muted">Set by {row.createdBy?.name || 'Unknown'}</div></td>
              <td className="task-reminder-client">{row.client}</td>
              <td className="task-reminder-title"><strong>{row.task}</strong></td>
              <td style={{ whiteSpace: 'nowrap' }}>{dateLabel.format(new Date(row.dueDate))}<div><DueBadge reminder={row} today={data.today} /></div></td>
              <td><div className="task-reminder-destination">{timeLabel.format(new Date(`2000-01-01T${row.remindAt}Z`))}
                <span className="small muted">{channelLabel(row, channels)}</span></div>
                <div className="small muted">{row.delivery ? `${deliveryLabels[row.delivery]} · ${sentLabel.format(new Date(row.deliveryAt))}` : 'Not sent yet'}</div></td>
              <td><select className="select" aria-label={`Status of ${row.task}`} value={row.status} disabled={busy === row._id}
                onChange={(event) => { const status = event.target.value; act(row, 'Status updated.', () => api(`${path}/${row._id}/status`, { method: 'PATCH', body: { status } })); }}>
                {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></td>
              <td><div className="row">
                {row.status !== 'completed' && <button type="button" className="btn btn-ghost icon-btn" title="Send to Slack now" aria-label={`Send ${row.task} to Slack now`}
                  disabled={busy === row._id || !data.slackConfigured} onClick={() => act(row, 'Reminder sent to Slack.', () => api(`${path}/${row._id}/send`, { method: 'POST' }))}><Send size={16} /></button>}
                <button type="button" className="btn btn-ghost icon-btn" title="Edit" aria-label={`Edit ${row.task}`} disabled={busy === row._id} onClick={() => setEditing(row)}><Pencil size={16} /></button>
                <button type="button" className="btn btn-ghost icon-btn" title="Delete" aria-label={`Delete ${row.task}`} disabled={busy === row._id}
                  onClick={() => { setActionError(null); setDeleting(row); }}><Trash2 size={16} /></button>
              </div></td>
            </tr>)}</tbody>
          </table></div>}
      </div>}
    </div>
    {editing && <ReminderEditor reminder={editing} options={options} channels={channels} channelsUnavailable={!!(channelList.error || channelList.data?.unavailable)} onClose={() => setEditing(null)} onSaved={(notification) => {
      setEditing(null);
      reload();
      const notices = {
        sent: 'Reminder saved and Slack notified.',
        failed: 'Reminder saved. Slack refused the update.',
        uncertain: 'Reminder saved. Slack delivery could not be confirmed.',
        unconfigured: 'Reminder saved. Slack is not configured for this channel.',
      };
      toast(notices[notification] || 'Reminder saved.');
    }} />}
    {deleting && <Modal title="Delete task reminder?" onClose={closeDelete} footer={<>
      <button type="button" className="btn" autoFocus disabled={!!busy} onClick={closeDelete}>Cancel</button>
      <button type="button" className="btn btn-danger" disabled={!!busy}
        onClick={() => act(deleting, 'Reminder deleted.', () => api(`${path}/${deleting._id}`, { method: 'DELETE' }))}>{busy ? 'Deleting…' : 'Delete reminder'}</button>
    </>}>
      <p><strong>{deleting.task}</strong> will be deleted and its Slack reminders will stop.</p>
      <ErrorBox error={actionError} />
    </Modal>}
  </>;
}
