import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ClipboardList, Plus, Search, Send, StickyNote, Trash2 } from 'lucide-react';
import { api, useApi, useAuth, useToast } from '../lib.jsx';
import { useDailyWorkReportQuery, useSaveDailyTaskStatusMutation } from '../daily-work-data.js';
import { Avatar, Badge, Empty, ErrorBox, PageHead, Skeleton } from '../ui.jsx';

const root = '/daily-work';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date());
const hours = (number) => Number(number || 0).toFixed(2);
const nameKey = (value) => value.trim().toLowerCase();
const dueLabel = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const totalHours = (rows) => hours(rows.reduce((sum, item) => {
  const value = Number(item.hours);
  return Number.isFinite(value) && value > 0 ? sum + value : sum;
}, 0));
const deliveryLabel = {
  sent: 'Submitted to Slack.',
  pending: 'Waiting to send to Slack.',
  sending: 'Sending to Slack…',
  failed: 'Slack delivery failed. Workflow will retry.',
  uncertain: 'Slack delivery could not be confirmed.',
};

function DateField({ value, onChange, label = 'Work date', future = false }) {
  return <label className="field"><span>{label}</span><input className="input" type="date" max={future ? new Date(Date.parse(today())+90*86400000).toISOString().slice(0,10) : today()} value={value}
    onChange={(event) => event.target.value && onChange(event.target.value)} /></label>;
}

function ProjectPicker({ projects, selected, onSelect }) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const input = useRef(null);
  const label = (project) => project.clientName && project.clientName !== project.name ? `${project.clientName} / ${project.name}` : project.name;
  const matches = projects.filter((project) => nameKey(label(project)).includes(nameKey(search)));
  const active = matches[highlight];

  function close() {
    setOpen(false);
    setSearch('');
    setHighlight(0);
  }

  function select(project) {
    onSelect(project._id);
    close();
  }

  return <div className="field daily-picker-fields" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    <label htmlFor="daily-project">Project</label>
    <div className="daily-project-combo">
      <div className="daily-search"><Search size={17} aria-hidden="true" />
        <input ref={input} id="daily-project" className="input" role="combobox" aria-autocomplete="list"
          aria-expanded={open} aria-controls={open ? 'daily-project-options' : undefined}
          aria-activedescendant={open && active ? `daily-project-option-${active._id}` : undefined}
          autoComplete="off" value={open ? search : selected ? label(selected) : ''}
          placeholder="Search or select a project"
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(event) => { setSearch(event.target.value); setHighlight(0); setOpen(true); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') close();
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              setOpen(true);
              const next = open ? Math.max(0, Math.min(matches.length - 1, highlight + (event.key === 'ArrowDown' ? 1 : -1))) : 0;
              setHighlight(next);
              if (matches[next]) document.getElementById(`daily-project-option-${matches[next]._id}`)?.scrollIntoView({ block: 'nearest' });
            }
            if (event.key === 'Enter' && open && active) {
              event.preventDefault();
              select(active);
            }
          }} />
        <button type="button" className="btn btn-ghost icon-btn daily-combo-toggle" tabIndex={-1}
          aria-label={open ? 'Close projects' : 'Show projects'} onMouseDown={(event) => event.preventDefault()}
          onClick={() => { if (open) close(); else { input.current.focus(); setOpen(true); } }}><ChevronDown size={16} /></button>
      </div>
      {open && <ul id="daily-project-options" className="daily-project-options" role="listbox" aria-label="Projects">
        {matches.map((project, index) => <li key={project._id} role="option" id={`daily-project-option-${project._id}`}
          aria-selected={highlight === index} onMouseEnter={() => setHighlight(index)}
          onMouseDown={(event) => event.preventDefault()} onClick={() => select(project)}>{label(project)}</li>)}
        {!matches.length && <li role="presentation" className="small muted">{projects.length ? 'No projects match your search.' : 'No projects available.'}</li>}
      </ul>}
    </div>
  </div>;
}

const savedRow = (entry, key = entry._id) => ({ ...entry, key, collapsed: true });
const entryPayload = ({ _id, projectId, title, description, note, hours, status, priority, catalogId, workItemId, workflowTaskId, checklistChanges, planId }) => ({
  _id, projectId, title, description, note, hours, status, priority, catalogId, workItemId, workflowTaskId, checklistChanges, planId,
});

function newPlanRow(plan, data) {
  return { key: `plan-${plan._id}`, planId: plan._id, assignedByName: plan.assignedByName, plannedHours: plan.hours, carriedForward: plan.carriedForward, dueDate: plan.date,
    projectId: plan.projectId, projectName: plan.projectName, workItemId: plan.workItemId, title: plan.title, description: plan.description || '',
    status: 'incomplete', priority: plan.priority || 'normal', collapsed: plan.hours != null,
    hours: plan.hours == null ? '' : plan.hours };
}
const assignedFirst = rows => [...rows.filter(row => row.planId), ...rows.filter(row => !row.planId)];
function initialRows(data) {
  const saved = (data.submission?.entries || []).map(entry => savedRow(entry));
  return assignedFirst([...saved, ...(data.plans || []).filter(p => !saved.some(row => row.planId === p._id)).map(p => newPlanRow(p, data))]);
}

function DailyTaskCard({ entry, onOpen, children }) {
  const detailsId = useId();

  return <article className={`daily-entry ${entry.assignedByName ? 'daily-assigned-entry' : ''}`} data-entry-key={entry.key}>
    {entry.collapsed && <button className="daily-entry-summary" type="button" data-focus-summary
      aria-label={`Open ${entry.title} details`} aria-expanded="false" aria-controls={detailsId} onClick={onOpen}>
      <span><strong>{entry.title}</strong><small className="muted">{entry.projectName}</small>{entry.assignedByName && <small className="assigned-by">Assigned by {entry.assignedByName}</small>}</span>
      <span className="mono">{hours(entry.hours)} h</span>
      <Badge cls={entry.priority === 'high' ? 'b-danger' : 'b-primary'}>{entry.priority}</Badge>
      <ChevronDown size={16} aria-hidden="true" />
    </button>}
    <div id={detailsId} hidden={entry.collapsed}>{!entry.collapsed && children}</div>
  </article>;
}

function EntryEditor({ date, data }) {
  const [submission, setSubmission] = useState(data.submission);
  const [rows, setRows] = useState(() => initialRows(data));
  const [plans, setPlans] = useState(data.plans || []);
  const [catalog, setCatalog] = useState(data.catalog);
  const [project, setProject] = useState('');
  const [taskSearch, setTaskSearch] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');
  const inFlight = useRef(false);
  const availabilityRequest = useRef(0);
  const editor = useRef(null);
  const newEntry = useRef(null);
  const toast = useToast();
  useEffect(() => {
    if (!newEntry.current) return;
    const row = editor.current?.querySelector(`[data-entry-key="${newEntry.current}"]`);
    const field = row?.querySelector('[data-focus-summary]:not([disabled]), [data-entry-focus]');
    newEntry.current = null;
    field?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [rows]);
  const limit = data.entryLimit || 40;
  const atLimit = rows.length >= limit;
  const pendingCount = rows.filter((row) => !row.collapsed || (row.planId && !row._id)).length;
  const remindToSend = data.slackEnabled && rows.length > 0 && (pendingCount > 0 || rows.some(row=>!row._id) || submission?.awaitingSlack);
  const originalById = new Map(submission?.entries.map((entry) => [entry._id, entry]));
  const selected = data.projects.find((item) => item._id === project);
  const update = (key, patch) => setRows((old) => old.map((row) => row.key === key ? { ...row, ...patch } : row));

  const catalogIndex = useMemo(() => {
    const ids = new Map();
    const names = new Map();
    for (const task of catalog) {
      ids.set(task._id, task);
      if (task.workItemId) ids.set(task.workItemId, task);
      names.set(`${task.projectId}:${nameKey(task.title)}`, task);
    }
    return { ids, names };
  }, [catalog]);

  function taskFor(row) {
    const byId = catalogIndex.ids.get(row.catalogId || row.workItemId);
    return byId?.projectId === row.projectId ? byId : catalogIndex.names.get(`${row.projectId}:${nameKey(row.title)}`);
  }

  function budgetKey(row) {
    return nameKey(row.title) === 'review' ? 'review' : taskFor(row)?._id;
  }

  function spentBy(row) {
    const original = originalById.get(row._id);
    const period = taskFor(row)?.period;
    if (['weekly', 'monthly'].includes(period) && (original?.status ?? row.status) !== 'complete') return 0;
    return Math.round(Number(original?.hours ?? row.hours ?? 0) * 100);
  }

  const usedByBudget = new Map();
  const rowByKey = new Map();
  for (const row of rows) {
    rowByKey.set(row.key, row);
    const key = budgetKey(row);
    if (key) usedByBudget.set(key, (usedByBudget.get(key) || 0) + spentBy(row));
  }

  function available(task, excludedKey) {
    const key = task.review ? 'review' : task._id;
    const excluded = rowByKey.get(excludedKey);
    const used = (usedByBudget.get(key) || 0) - (excluded && budgetKey(excluded) === key ? spentBy(excluded) : 0);
    return Math.max(0, Math.round(task.remainingHours * 100) - used) / 100;
  }

  const masterItems = data.workItems.filter((item) => item.projectId === project);
  const projectTasks = [
    ...masterItems,
    ...catalog.filter((task) => task.projectId === project && !task.workItemId &&
      !masterItems.some((item) => nameKey(item.title) === nameKey(task.title)))
      .map((task) => ({ ...task, id: task._id, catalogId: task._id, canLog: true })),
  ].sort((a, b) => a.title.localeCompare(b.title));
  const hasPredefinedTasks = projectTasks.some((task) => !task.review);
  const visibleTasks = projectTasks.filter((item) => [item.title, item.description || '']
    .some((text) => nameKey(text).includes(nameKey(taskSearch))));

  function chooseProject(id) {
    setProject(id);
    setTaskSearch('');
    refreshAvailability();
  }

  function assignedHours(item) {
    const limit = taskFor({ ...item, workItemId: item.id });
    return limit ? Math.min(24, available(limit)) : undefined;
  }

  function add(item, saveImmediately = false) {
    const source = data.projects.find((entry) => entry._id === item.projectId);
    const plannedHours = assignedHours(item);
    if (!source || inFlight.current || atLimit || plannedHours === 0 || plans.some(p => p.workItemId === item.id)) return;
    const occurrence = item.occurrence;
    const key = crypto.randomUUID();
    const row = {
      key, projectId: source._id, projectName: source.name, title: item.title, description: item.description || '',
      catalogId: item.catalogId, workItemId: item.catalogId ? undefined : item.id,
      checklist: occurrence?.checklist, workflowStatus: occurrence?.status,
      workflowTaskId: item.occurrenceDueToday ? occurrence?.id : undefined,
      hours: plannedHours ?? '',
      priority: occurrence?.priority || 'normal', status: occurrence?.status === 'done' ? 'complete' : 'incomplete',
    };
    if (saveImmediately && plannedHours !== undefined) {
      saveRows([row], { suggested: true });
      return;
    }
    if (!item.title) newEntry.current = key;
    setRows((old) => old.length < limit ? [...old, row] : old);
  }

  const refreshAvailability = useCallback(async () => {
    const request = ++availabilityRequest.current;
    try {
      const day = await api(`${root}/day/${date}`);
      if (availabilityRequest.current === request) {
        setCatalog(day.catalog);
        setPlans(day.plans || []);
        if (!inFlight.current) setRows(old => {
          const newPlans = (day.plans || []).filter(p => !old.some(row => row.planId === p._id));
          return assignedFirst([...old.filter(r => !r.planId || r._id || (day.plans || []).some(p => p._id === r.planId)).map(r => { const p = !r._id && (day.plans || []).find(p=>p._id===r.planId); return p ? {...r,...newPlanRow(p,day),collapsed:r.collapsed,note:r.note,hours:p.hours==null?r.hours:p.hours} : r; }), ...newPlans.map(p => newPlanRow(p, day))]);
        });
      }
    } catch { /* Keep the current balance visible if the connection drops. */ }
  }, [date]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden && !inFlight.current) refreshAvailability(); };
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    return () => {window.clearInterval(timer);window.removeEventListener('focus', refresh);};
  }, [refreshAvailability]);

  useEffect(() => {
    if (!['pending', 'sending', 'failed'].includes(submission?.delivery) && !submission?.projectSlack?.some(p=>['pending','sending','failed'].includes(p.state))) return;
    let stopped = false;
    const check = async () => {
      if (inFlight.current || document.hidden) return;
      try {
        const { submission: latest } = await api(`${root}/day/${date}`);
        if (stopped || inFlight.current || !latest) return;
        setSubmission((current) => !current || latest.version >= current.version ? latest : current);
      } catch { /* Check again on the next interval. */ }
    };
    const timer = window.setInterval(check, 15000);
    window.addEventListener('focus', check);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [date, submission?.delivery, submission?.projectSlack?.map(p=>p.state).join(',')]);

  async function saveRows(changes, { remove = false, suggested = false, all = false } = {}) {
    const first = changes[0];
    if (!first || inFlight.current) return;
    if (remove && !first._id) {
      setRows((old) => old.filter((item) => item.key !== first.key));
      return;
    }
    inFlight.current = true;
    setBusy(all ? 'all' : first.key);
    setError(null);
    try {
      const changed = new Map(changes.filter((row) => row._id).map((row) => [row._id, row]));
      const additions = changes.filter((row) => !row._id);
      const entries = [
        ...(submission?.entries || []).flatMap((entry) => {
          const row = changed.get(entry._id);
          return row ? (remove ? [] : [entryPayload(row)]) : [entry];
        }),
        ...additions.map(entryPayload),
      ];
      const response = await api(`${root}/day/${date}`, { method: 'PUT', body: { entries, version: submission?.version } });
      setSubmission(response);
      if (remove) {
        setRows((old) => old.filter((item) => item.key !== first.key));
      } else {
        const byId = new Map(response.entries.map((entry) => [entry._id, entry]));
        const inserted = response.entries.filter((entry) => !originalById.has(entry._id));
        const saved = new Map(changes.filter((row) => row._id).map((row) => [row.key, byId.get(row._id)]));
        additions.forEach((row, index) => saved.set(row.key, inserted[index]));
        if (!all && !suggested) newEntry.current = first.key;
        setRows((old) => {
          const current = suggested ? [...old, first] : old;
          return current.map((row) => saved.get(row.key) ? savedRow(saved.get(row.key), row.key) : row);
        });
        if (all || suggested) toast(all ? 'Drafts updated.' : 'Draft updated.');
      }
      void refreshAvailability();
    } catch (error) {
      setError(error);
      if (error.status === 400) void refreshAvailability();
    } finally {
      inFlight.current = false;
      setBusy('');
    }
  }

  function saveAll() {
    const forms = editor.current.querySelectorAll('.daily-entry form');
    for (const form of forms) {
      if (!form.reportValidity()) return;
    }
    void saveRows(rows.filter((row) => !row.collapsed || (row.planId && !row._id)), { all: true });
  }

  async function sendToSlack() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy('slack');
    setError(null);
    try {
      let current = submission;
      const assignedDrafts = rows.filter(row => row.planId && !row._id && row.hours !== '');
      if (assignedDrafts.length) {
        current = await api(`${root}/day/${date}`, { method: 'PUT', body: { entries: [...(submission?.entries || []), ...assignedDrafts.map(entryPayload)], version: submission?.version } });
        setSubmission(current);
        setRows(old => old.map(row => { const saved = current.entries.find(e => e.planId && e.planId === row.planId); return saved ? savedRow(saved,row.key) : row; }));
      }
      const response = await api(`${root}/day/${date}/slack`, { method: 'POST', body: { version: current.version } });
      setSubmission(response);
      toast(deliveryLabel[response.delivery] || 'Slack delivery is queued.');
    } catch (error) { setError(error); }
    finally { inFlight.current = false; setBusy(''); }
  }

  const suggestions = [
    ...data.workItems.filter((item) => item.canLog && item.suggested),
    ...catalog.filter((task) => task.review && data.reviewProjects?.includes(task.projectId))
      .map((task) => ({ ...task, id: task._id, catalogId: task._id })),
  ].filter((item) => {
    const picked = rows.some((row) => row.projectId === item.projectId &&
      (row.catalogId === item.id || row.workItemId === item.id || (!row.catalogId && !row.workItemId && nameKey(row.title) === nameKey(item.title))));
    return !picked && !plans.some(p => p.workItemId === item.id) && assignedHours(item) !== 0;
  });

  const assigned = rows.filter(row => row.assignedByName);
  return <div className="daily-entry-layout">
    <section className="card daily-card daily-project-picker" aria-labelledby="daily-project-heading">
      <div className="row-wrap daily-header"><h2 id="daily-project-heading">Daily entry</h2><Badge cls="b-primary">{data.memberName}</Badge></div>
      <ProjectPicker projects={data.projects} selected={selected} onSelect={chooseProject} />
      {selected && suggestions.length > 0 && <button type="button" className="btn btn-ghost btn-sm daily-open-suggestions"
        onClick={() => chooseProject('')}>View suggestions</button>}
      {!selected && suggestions.length > 0 && <section className="daily-suggestions" aria-labelledby="daily-suggestion-heading">
        <h3 id="daily-suggestion-heading">Suggested for {date === today() ? 'today' : dueLabel.format(new Date(`${date}T00:00:00+05:30`))}</h3>
        <ul className="daily-project-tasks" aria-label="Suggested tasks">
          {suggestions.map((item) => {
            const source = data.projects.find((project) => project._id === item.projectId);
            const plannedHours = assignedHours(item);
            return <li key={item.id} className="daily-project-task">
              <div className="daily-project-task-info">
                <strong>{item.title}</strong>
                <div className="small muted">{source?.name}{item.review ? ' · Team review' : ' · Scheduled'}</div>
                {item.description && !item.review && <p className="small muted daily-task-description">{item.description}</p>}
                <span className="small muted">{plannedHours === undefined ? 'Enter hours' : `${hours(plannedHours)} h · Saves on add`}</span>
              </div>
              <button type="button" className="btn btn-tonal btn-sm" aria-label={`Add suggested ${item.title} from ${source?.name}`}
                disabled={!!busy || atLimit} onClick={() => add(item, true)}><Plus size={15} /> Add</button>
            </li>;
          })}
        </ul>
      </section>}
      {!data.projects.length && <p className="small muted">Client projects you have access to appear here automatically.</p>}
    </section>
    {selected && <section className="card daily-card daily-project-task-panel" aria-labelledby="daily-project-tasks">
      <h2 id="daily-project-tasks">{selected.name} tasks</h2>
      {projectTasks.length > 0 && <label className="field daily-task-search"><span>Find a task</span>
        <span className="daily-search"><Search size={17} aria-hidden="true" />
          <input className="input" type="search" placeholder="Search tasks and descriptions" value={taskSearch}
            onChange={(event) => setTaskSearch(event.target.value)} /></span>
      </label>}
      {projectTasks.length > 0 && (!visibleTasks.length ? <p className="small muted">No tasks match your search.</p> :
        <ul className="daily-project-tasks" aria-label="Project tasks">
          {visibleTasks.map((item) => {
            const limit = taskFor({ ...item, workItemId: item.id });
            const remaining = limit && available(limit);
            const period = limit?.period || item.period;
            return <li key={item.id} className="daily-project-task">
              <div className="daily-project-task-info">
                <strong>{item.title}</strong>
                {item.description && <p className="small muted daily-task-description">{item.description}</p>}
                {period && <div className="row-wrap small muted">
                  <span className="daily-status">{period}</span>
                  <span>{limit ? `${hours(remaining)} h left of ${hours(limit.hours)} h` : 'Hour limit not set'}</span>
                </div>}
                {!item.canLog && <span className="small muted">Assigned to another employee</span>}
              </div>
              <button type="button" className="btn btn-tonal btn-sm" aria-label={`Add ${item.title}`}
                disabled={!item.canLog || busy || atLimit || remaining === 0 || plans.some(p => p.workItemId === item.id)} onClick={() => add(item)}>
                {plans.some(p => p.workItemId === item.id) ? 'Assigned' : <><Plus size={15} /> Add</>}
              </button>
            </li>;
          })}
        </ul>)}
      {(selected.canAddCustomTask || !hasPredefinedTasks) && <div className="row-wrap daily-header daily-task-search">
        {!hasPredefinedTasks && <p className="small muted">This project has no predefined tasks.</p>}
        <button type="button" className="btn btn-tonal btn-sm" disabled={!!busy || atLimit}
          onClick={() => add({ projectId: selected._id, title: '' })}><Plus size={15} /> Add custom task</button>
      </div>}
    </section>}
    <section ref={editor} className="card daily-task-editor" aria-labelledby="daily-selected-heading">
      <div className="row-wrap daily-header daily-editor-bar">
        <div className="daily-editor-heading">
          <h2 id="daily-selected-heading">Selected tasks <span className="small muted">{rows.length}/{limit}</span></h2>
          <time className="small muted" dateTime={date}>{dueLabel.format(new Date(`${date}T00:00:00+05:30`))}</time>
        </div>
        <div className="row-wrap daily-editor-totals">
          <output aria-label="Total hours" aria-live="polite">
            <Badge cls="b-primary">{date === today() ? 'Today’s total' : 'Total'} <span className="mono">{totalHours(rows)} h</span></Badge>
          </output>
          {assigned.length > 0 && <Badge cls="b-primary">{assigned.length} assigned</Badge>}
          {(pendingCount > 1 || rows.some(row=>row.planId && !row._id && row.collapsed)) && <button type="button" className="btn btn-outline btn-sm" disabled={!!busy} onClick={saveAll}>
            {busy === 'all' ? 'Saving…' : `Keep drafts (${pendingCount})`}
          </button>}
          <div className="stack" style={{ gap: 2 }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={sendToSlack}
              aria-describedby={!data.slackEnabled ? 'daily-slack-setup' : remindToSend ? 'daily-slack-reminder' : undefined}
              disabled={!data.slackEnabled || !!busy || rows.some((row) => !row.collapsed && !(row.planId && !row._id && row.hours !== '')) ||
                (!submission?.entries.length && !submission?.slackPosted && !rows.some(row => row.planId && !row._id && row.hours !== '')) ||
                ['sending', 'pending', 'uncertain'].includes(submission?.delivery) ||
                (submission?.delivery === 'sent' && !submission.awaitingSlack && !submission.canSendToNewSlackChannel && !rows.some(row => row.planId && !row._id))}>
              <Send size={16} />{busy === 'slack' ? 'Sending…' :
                submission?.canSendToNewSlackChannel ? 'Send to new Slack channel' : 'Send to Slack'}
            </button>
            {!data.slackEnabled && <span id="daily-slack-setup" className="small muted">Slack setup required</span>}
          </div>
        </div>
      </div>
      {remindToSend && <p id="daily-slack-reminder" className="daily-editor-feedback small muted">
        Send to Slack to submit your Daily Work.
      </p>}
      {!!submission?.projectSlack?.length && <div className="daily-editor-feedback small muted" role="status">Project Slack: {submission.projectSlack.map(p=>`#${p.channelName||'project channel'} — ${p.state==='sent'?'sent':p.state==='uncertain'?'verify in Slack':p.state==='failed'?'retry queued':p.state}`).join(' · ')}</div>}
      {atLimit && <div className="daily-editor-feedback small muted" role="status">Daily limit reached. Remove a task to add another.</div>}
      {(error || (submission?.delivery && submission.delivery !== 'skipped')) && <div className="daily-editor-feedback stack">
        <ErrorBox error={error} />
        {submission?.delivery && submission.delivery !== 'skipped' && <p className="small muted" role="status">{deliveryLabel[submission.delivery]}</p>}
      </div>}
      <div className="daily-editor-body stack" role="region" aria-label="Selected task list" tabIndex={rows.length ? 0 : undefined}>
        {!rows.length && <Empty icon={ClipboardList} title="No tasks selected">Choose a task from the project list to start logging hours.</Empty>}
        {rows.map((row) => {
          const linked = !!(row.workflowTaskId || row.workItemId || row.catalogId);
          const task = taskFor(row);
          const remaining = task && available(task, row.key);
          const original = originalById.get(row._id);
          const customEdit = original && !original.catalogId && !original.workItemId && !task &&
            nameKey(original.title) !== 'review' && nameKey(row.title) !== 'review' &&
            !data.workItems.some((item) => item.projectId === row.projectId && nameKey(item.title) === nameKey(row.title));
          const planned = plans.find(p => p._id === row.planId);
          const normalMax = original && !customEdit ? original.hours : task ? Math.min(24, remaining) : 24;
          const maxHours = planned?.hours != null ? planned.hours : normalMax;
          const hintId = `hours-limit-${row.key}`;
          return <DailyTaskCard key={row.key} entry={row} onOpen={() => {
            newEntry.current = row.key;
            update(row.key, { collapsed: false, noteOpen: !!row.note });
          }}>
            <form onSubmit={(event) => { event.preventDefault(); saveRows([row]); }}>
              <fieldset className="daily-entry-fields" disabled={!!busy}>
                <span className="small muted daily-row-project">{row.projectName}</span>
                {row.assignedByName && <div className="assigned-by">Assigned by {row.assignedByName} · Required{row.carriedForward && ` · Overdue since ${row.dueDate}`}</div>}
                <div className="daily-task-heading">
                  <div className="stack daily-task-name">
                    {linked ? <>
                      <strong className="daily-task-linked">{row.title}</strong>
                      {row.description && <p className="small muted daily-task-description">{row.description}</p>}
                    </> : <label className="field"><span>Task</span>
                      <input className="input" maxLength={230} required value={row.title}
                        data-entry-focus={!row.title || undefined}
                        onChange={(event) => update(row.key, { title: event.target.value })} />
                    </label>}
                  </div>
                  {!row.planId && <button type="button" className="btn btn-ghost icon-btn daily-task-remove" aria-label={`Remove ${row.title || 'task'}`} title="Remove task"
                    onClick={() => saveRows([row], { remove: true })}><Trash2 size={17} /></button>}
                </div>
                <div className="daily-entry-grid">
                  <div className="field">
                    <label htmlFor={`hours-${row.key}`}>Hours</label>
                    <input id={`hours-${row.key}`} className="input" type="number" min="0" max={maxHours} step="0.01" required value={row.hours} readOnly={!!row.planId && (planned?.hours != null || !!original)}
                      aria-describedby={original || task || planned || row.hoursAdjusted ? hintId : undefined}
                      data-entry-focus={!!row.title || undefined}
                      onFocus={(event) => event.target.select()}
                      onChange={(event) => {
                        const { value, valueAsNumber } = event.target;
                        const hoursAdjusted = valueAsNumber > maxHours;
                        update(row.key, { hours: hoursAdjusted ? String(maxHours) : value, hoursAdjusted });
                      }} />
                    {(original || task || planned || row.hoursAdjusted) && <span id={hintId} className="hint" aria-live="polite">
                      {row.hoursAdjusted ? `Adjusted to ${hours(maxHours)} h.` : original
                        ? `Up to ${hours(maxHours)} h${customEdit ? '' : ' · Saved time can only be reduced'}`
                        : `Up to ${hours(maxHours)} h${planned?.hours != null ? ' · Assigned (locked)' : task ? ` · ${task.period}${task.review ? ' · across projects' : ''}` : ''}`}
                    </span>}
                  </div>
                  <div className="field"><label htmlFor={`priority-${row.key}`}>Priority</label>
                    <select id={`priority-${row.key}`} className="select" value={row.priority} disabled={!!row.planId} onChange={(event) => update(row.key, { priority: event.target.value })}>
                    <option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option>
                  </select></div>
                </div>
                {!!row.checklist?.length && <div className="stack daily-entry-checklist">
                  {row.checklist.map((step) => <label key={step._id} className="row">
                    <input type="checkbox" checked={row.checklistChanges?.find((change) => change.id === step._id)?.done ?? step.done}
                      disabled={['done', 'unavailable'].includes(row.workflowStatus)}
                      onChange={(event) => update(row.key, { checklistChanges: [
                        ...(row.checklistChanges || []).filter((change) => change.id !== step._id),
                        ...(event.target.checked === step.done ? [] : [{ id: step._id, done: event.target.checked }]),
                      ] })} />{step.text}
                  </label>)}
                </div>}
                <div className="daily-note">
                  {!row.noteOpen && <button type="button" className="btn btn-ghost btn-sm" aria-expanded="false" onClick={() => {
                    update(row.key, { noteOpen: true });
                    requestAnimationFrame(() => document.getElementById(`note-${row.key}`)?.focus());
                  }}><StickyNote size={15} /> Add note</button>}
                  <div className="daily-reveal" data-open={!!row.noteOpen}>
                    <div inert={!row.noteOpen}><label className="field">
                      <span>Note <span className="muted">(optional)</span></span>
                      <textarea className="input" id={`note-${row.key}`} rows={2} maxLength={500} value={row.note || ''}
                        onChange={(event) => update(row.key, { note: event.target.value })} />
                    </label></div>
                  </div>
                </div>
                <div className="row-wrap daily-row-actions">
                  {original && <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                    newEntry.current = row.key;
                    setRows((old) => old.map((item) => item.key === row.key ? savedRow(original, row.key) : item));
                  }}>Cancel</button>}
                  <button type="submit" className="btn btn-primary btn-sm" aria-label={`Keep ${row.title || 'task'} as draft`}>
                    {busy === row.key ? 'Saving draft…' : 'Keep draft'}
                  </button>
                </div>
              </fieldset>
            </form>
          </DailyTaskCard>;
        })}
      </div>
    </section>
  </div>;
}

function StatusBadge({ entry }) {
  const label = entry.status === 'complete' ? 'Completed' : 'Incomplete';
  return <Badge cls={entry.status === 'complete' ? 'b-success' : 'b-warning'}>{label}</Badge>;
}

function TaskStatusActions({ entry }) {
  const { submission } = entry;
  const [showReason, setShowReason] = useState(false);
  const [reason, setReason] = useState(entry.incompleteReason || '');
  const [error, setError] = useState(null);
  const toast = useToast();
  const [saveStatus, { isLoading: busy }] = useSaveDailyTaskStatusMutation();

  async function save(status) {
    setError(null);
    try {
      const result = await saveStatus({
        date: submission.date, memberId: submission.memberId, entryId: entry._id,
        status, reason: showReason ? reason : undefined, version: submission.version,
      }).unwrap();
      setShowReason(false);
      toast(result.awaitingSlack ? 'Status updated. Send the day to Slack to submit it.' :
        status === 'complete' ? 'Task completed.' : 'Task marked incomplete.');
    } catch (error) {
      setError(error);
    }
  }

  return <div className="stack daily-status-actions" aria-busy={busy}>
    {showReason
      ? <form className="stack daily-status-reason" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) save('incomplete'); }}>
        <label className="field"><span>Incomplete note</span>
          <textarea className="input" autoFocus required rows={2} maxLength={500} disabled={busy}
            placeholder="Why is this task incomplete?" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <div className="row-wrap">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !reason.trim()}>{busy ? 'Saving…' : 'Save status'}</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setShowReason(false); setError(null); }}>Cancel</button>
        </div>
      </form>
      : <div className="row-wrap">
        {entry.status === 'complete'
          ? <button type="button" className="btn btn-outline btn-sm" disabled={busy}
              onClick={() => save('incomplete')}>{busy ? 'Saving…' : 'Mark incomplete'}</button>
          : <>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy}
              onClick={() => save('complete')}>{busy ? 'Saving…' : 'Mark completed'}</button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => {
              setReason(entry.incompleteReason || '');
              setShowReason(true);
            }}>{entry.incompleteReason ? 'Edit incomplete note' : 'Add incomplete note'}</button>
          </>}
      </div>}
    <ErrorBox error={error} />
  </div>;
}

function TaskStatusTable({ entries, showMember = true, readOnly }) {
  const showActions = !readOnly && entries.some((entry) => entry.canUpdateStatus);
  return <div className="card table-wrap" role="region" aria-label="Daily task completion" tabIndex={0}>
    <table className="table daily-status-table">
      <thead><tr><th scope="col">Task</th><th scope="col">Project</th>{showMember && <th scope="col">Member</th>}<th scope="col">Date</th>
        <th scope="col">Hours</th><th scope="col">Priority</th><th scope="col">Status</th>{showActions && <th scope="col">Actions</th>}</tr></thead>
      <tbody>{entries.map((entry) => {
        const { date, memberId, memberName } = entry.submission;
        return <tr key={`${memberId}:${date}:${entry._id}`}>
          <td><strong>{entry.title}</strong>
            {entry.description && <p className="small muted daily-task-description">{entry.description}</p>}
            {entry.note && <p className="small daily-task-description"><strong>Note</strong> {entry.note}</p>}
            {entry.status === 'incomplete' && entry.incompleteReason &&
              <p className="small daily-task-description"><strong>Incomplete note</strong> {entry.incompleteReason}</p>}
          </td>
          <td>{entry.projectName}</td>{showMember && <td>{memberName}</td>}
          <td><time dateTime={date}>{dueLabel.format(new Date(`${date}T00:00:00+05:30`))}</time></td>
          <td className="mono">{hours(entry.hours)}</td><td className="daily-status">{entry.priority}</td>
          <td><StatusBadge entry={entry} /></td>
          {showActions && <td>{entry.canUpdateStatus && <TaskStatusActions entry={entry} />}</td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function IncompleteByEmployee({ entries, readOnly }) {
  const groups = new Map();
  for (const entry of entries) {
    const { memberId, memberName } = entry.submission;
    if (!groups.has(memberId)) groups.set(memberId, { memberId, memberName, tasks: [] });
    groups.get(memberId).tasks.push(entry);
  }
  const employees = [...groups.values()].sort((a, b) => a.memberName.localeCompare(b.memberName));

  return <section className="stack" aria-label="Employees with incomplete tasks">
    {employees.map(({ memberId, memberName, tasks }) => <details className="card incomplete-employee" key={memberId}>
      <summary className="row-wrap">
        <Avatar name={memberName} size="sm" />
        <strong>{memberName}</strong>
        <span className="spacer" />
        <Badge>{tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}</Badge>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <TaskStatusTable entries={tasks} showMember={false} readOnly={readOnly} />
    </details>)}
  </section>;
}

export function DailyTaskStatus({ date = today(), projectId, memberId, readOnly }) {
  return <DailyReports tab="status" date={date} fixedProjectId={projectId} fixedMemberId={memberId} readOnly={readOnly} />;
}

export function ProjectInsights({ projectId }) {
  const [date, setDate] = useState(today);
  const { data, loading, error } = useApi(`${root}/project-insights/${projectId}?date=${date}`);
  return <section className="stack" style={{ marginBottom: 24 }} aria-label="Project insights">
    <div className="row-wrap reminder-section-head">
      <h2>Project insights</h2>
      <DateField label="Budget date" value={date} onChange={setDate} />
    </div>
    <ErrorBox error={error} />
    {loading ? <Skeleton rows={2} /> : data && !error && <>
      <div className="card table-wrap">
        <table className="table">
          <caption className="card-pad"><strong>Task hour budgets</strong></caption>
          <thead><tr><th scope="col">Task</th><th scope="col">Budget period</th><th scope="col">Budgeted</th><th scope="col">Used</th><th scope="col">Remaining</th></tr></thead>
          <tbody>{data.budgets.length ? data.budgets.map((budget) => <tr key={budget.id}>
            <td>{budget.title}</td><td>{budget.period} · {budget.start}{budget.end !== budget.start && ` to ${budget.end}`}</td>
            <td>{hours(budget.hours)} h</td><td>{hours(budget.loggedHours)} h</td><td>{hours(budget.remainingHours)} h</td>
          </tr>) : <tr><td colSpan={5}>No shared task hour budgets are configured for this project.</td></tr>}</tbody>
        </table>
      </div>
      {data.projectId && <>
        <h3>Daily Work status and notes</h3>
        <DailyTaskStatus key={data.projectId} projectId={data.projectId} />
      </>}
    </>}
  </section>;
}

const reportViews = ['member', 'summary'];
function DailyReports({ tab, date, setDate, openEntry, me, fixedProjectId, fixedMemberId, readOnly }) {
  const [from, setFrom] = useState(date);
  const [to, setTo] = useState(date);
  const [memberId, setMember] = useState('');
  const [projectId, setProject] = useState('');
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);
  const [slackError, setSlackError] = useState(null);
  const toast = useToast();
  const query = new URLSearchParams({ from, to, memberId: fixedMemberId || memberId, projectId: fixedProjectId || projectId, status: tab === 'status' ? status : '' }).toString();
  const report = useDailyWorkReportQuery(query, { refetchOnMountOrArgChange: true });
  const { error } = report;
  const allowed = ![401, 403].includes(error?.status);
  const data = allowed ? report.currentData : undefined;
  const filterOptions = allowed ? report.data : undefined;
  const loading = report.isFetching && !data;
  const entries = (data?.submissions || []).flatMap((submission) => submission.entries.map((entry) => ({ ...entry, submission })));
  const projects = new Map();
  for (const entry of entries) {
    const group = projects.get(entry.projectId) || { name: entry.projectName, hours: 0, count: 0 };
    group.hours += entry.hours;
    group.count += 1;
    projects.set(entry.projectId, group);
  }
  async function send() {
    setSlackError(null);
    setSending(true);
    try {
      await api(`${root}/reports/slack?${query}`, { method: 'POST' });
      toast('Project summary sent to Slack.');
    } catch (error) { setSlackError(error); }
    finally { setSending(false); }
  }
  return <div className="stack">
    <div className="card daily-card">
      <div className="row-wrap daily-controls">
        <DateField label="From date" value={from} onChange={(date) => { setFrom(date); if (date > to) setTo(date); }} />
        <DateField label="To date" value={to} onChange={setTo} />
        {!fixedMemberId && <label className="field"><span>Member</span><select className="select" value={memberId} onChange={(event) => setMember(event.target.value)}>
          <option value="">All available members</option>{filterOptions?.members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select></label>}
        {!fixedProjectId && <label className="field"><span>Project</span><select className="select" value={projectId} onChange={(event) => setProject(event.target.value)}>
          <option value="">All projects</option>{filterOptions?.projects.map((project) => <option key={project._id} value={project._id}>{project.name}</option>)}
        </select></label>}
        {tab === 'status' && <label className="field"><span>Status</span><select className="select" aria-label="Filter by status" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option><option value="incomplete">Incomplete</option><option value="complete">Complete</option>
        </select></label>}
        {tab === 'member' && data?.slackEnabled && <button className="btn" type="button" onClick={send} disabled={sending || loading || !entries.length}>
          <Send size={16} /> {sending ? 'Sending…' : 'Send to Slack'}
        </button>}
      </div>
      <ErrorBox error={error || slackError} />
    </div>
    {loading ? <Skeleton /> : data && (!entries.length ? <div className="card"><Empty title="No daily work matches these filters" /></div> :
      tab === 'status' ? (status === 'incomplete' ? <IncompleteByEmployee entries={entries} readOnly={readOnly} /> : <TaskStatusTable entries={entries} readOnly={readOnly} />) : tab === 'summary' ? <>
        <div className="daily-metrics">
          <div className="card daily-card"><span>Logged hours</span><strong>{totalHours(entries)}</strong></div>
          <div className="card daily-card"><span>Tasks</span><strong>{entries.length}</strong></div>
          <div className="card daily-card"><span>Completed tasks</span><strong>{entries.filter((entry) => entry.status === 'complete').length}</strong></div>
        </div>
        <div className="card table-wrap"><table className="table"><thead><tr><th>Project</th><th>Tasks</th><th>Hours</th></tr></thead>
          <tbody>{Array.from(projects, ([id, group]) => <tr key={id}><td>{group.name}</td><td>{group.count}</td><td>{hours(group.hours)}</td></tr>)}</tbody></table></div>
      </> : <div className="card table-wrap"><table className="table">
        <thead><tr><th>Member</th><th>Date</th><th>Project</th><th>Task</th><th>Hours</th><th>Priority</th><th>Status</th><th aria-label="Actions" /></tr></thead>
        <tbody>{entries.map((entry) => <tr key={entry._id}><td>{entry.submission.memberName}</td><td>{entry.submission.date}</td><td>{entry.projectName}</td>
          <td>{entry.title}{entry.note && <p className="small muted daily-task-description">{entry.note}</p>}</td><td>{hours(entry.hours)}</td><td className="daily-status">{entry.priority}</td>
          <td><StatusBadge entry={entry} /></td>
          <td>{entry.submission.memberId === me && <button className="btn btn-sm" onClick={() => { setDate(entry.submission.date); openEntry(); }}>Edit day</button>}</td>
        </tr>)}</tbody>
      </table></div>)}
  </div>;
}

function Missing({ date, preview }) {
  const report = useApi(preview ? null : `${root}/missing/${date}`);
  const { data, error, loading } = preview || report;
  if (loading) return <Skeleton />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Empty title="Choose today or an earlier date" />;
  return <div className="card daily-card stack">
    <h2>Missing Report</h2>
    {data.holiday && <p className="form-note">{data.holiday.name} — company holiday. No submissions required.</p>}
    <p className="muted">{data.missing.length} of {data.expected} expected employees have yet to submit.</p>
    {!data.expected ? <Empty title="No submissions expected" /> :
      !data.missing.length ? <Empty title="All expected employees submitted" /> :
      <div className="table-wrap"><table className="table"><thead><tr><th>Employee</th><th>Shift</th></tr></thead>
        <tbody>{data.missing.map((member) => <tr key={member.id}><td>{member.name}</td><td>{member.shiftStart ? `${member.shiftStart} IST` : member.shift}</td></tr>)}</tbody>
      </table></div>}
  </div>;
}

export default function DailyWork() {
  const [params, setParams] = useSearchParams();
  const [date, setDate] = useState(() => /^\d{4}-\d{2}-\d{2}$/.test(params.get('date') || '') ? params.get('date') : today());
  const { user, can } = useAuth();
  const toast = useToast();
  const [sendingMissing, setSendingMissing] = useState(false);
  const [missingError, setMissingError] = useState(null);
  const tabs = [
    ...(!can.super ? [['entry', 'Add Projects']] : []), ['member', 'Projects by Member'], ['status', 'Task Status'],
    ['summary', 'Summary Dashboard'], ['missing', 'Missing Report']];
  const requested = params.get('tab');
  const tab = tabs.some(([id]) => id === requested) ? requested : can.super ? 'status' : 'entry';
  const day = useApi(tab === 'entry' ? `${root}/day/${date}` : null);
  const choose = (id) => { if(id !== 'entry' && date > today()) setDate(today()); setParams(id === 'entry' ? {} : { tab: id }); };
  const reportDate = ['entry', 'missing'].includes(tab) ? date : today();
  const preview = useApi(can.super && reportDate <= today() ? `${root}/missing/${reportDate}/slack` : null);
  const { reload: refreshPreview } = preview;
  useEffect(() => {
    if (!can.super || reportDate > today()) return;
    const refresh = () => { if (!document.hidden) refreshPreview(); };
    const interval = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [can.super, reportDate, refreshPreview]);

  async function sendMissing() {
    setMissingError(null);
    setSendingMissing(true);
    try {
      const result = await api(`${root}/missing/${reportDate}/slack`, {
        method: 'POST', body: { previewVersion: preview.data.previewVersion },
      });
      toast(result.expected ? `Missing submissions report sent to Slack (${result.missing} missing).` : 'No submissions expected. Report sent to Slack.');
    } catch (error) { setMissingError(error); }
    finally { setSendingMissing(false); refreshPreview(); }
  }
  return <div className="daily-work-page" data-entry={tab === 'entry' ? '' : undefined}>
    <PageHead title="Daily Work">
      {['entry', 'missing'].includes(tab) && <DateField value={date} onChange={setDate} future={tab === 'entry'} />}
      {can.super && <button type="button" className="btn btn-outline" disabled={sendingMissing || !preview.data?.slackEnabled}
        onClick={sendMissing}><Send size={16} aria-hidden="true" />
        {sendingMissing ? 'Sending…' : 'Send missing submissions to Slack'}
      </button>}
    </PageHead>
    <ErrorBox error={missingError} />
    {can.super && tab !== 'missing' && reportDate <= today() && <section className="card daily-card stack missing-slack-preview"
      aria-label="Missing submissions Slack preview">
      <div className="row-wrap">
        <h2>{reportDate === today() ? 'Missing submissions today' : 'Missing submissions'}</h2>
        <span className="small muted">{dueLabel.format(new Date(`${reportDate}T00:00:00+05:30`))}</span>
        <div className="spacer" />
        <button type="button" className="btn btn-outline btn-sm" disabled={preview.loading}
          onClick={refreshPreview}>Refresh list</button>
      </div>
      <ErrorBox error={preview.error} />
      {preview.loading ? <p role="status" className="small muted">Checking submissions…</p> : preview.data && <>
        <p className="small muted">
          {preview.data.holiday ? preview.data.holiday.name + ' — company holiday. No submissions required.' : !preview.data.expected ? 'No staff to check yet.'
            : preview.data.missing.length
              ? `${preview.data.missing.length} haven’t submitted`
              : 'Everyone has submitted.'}
        </p>
        {!preview.data.holiday && !preview.data.slackEnabled && <p className="small muted">Slack is not configured.</p>}
        {!!preview.data.missing.length && <ul className="missing-slack-names" aria-label="Employees who haven’t submitted">
          {preview.data.missing.map(({ id, name }) => <li key={id}>{name}</li>)}
        </ul>}
      </>}
    </section>}
    <nav className="daily-tabs" aria-label="Daily Work">
      {tabs.map(([id, label]) => <button key={id} type="button" className={`daily-tab ${id === tab ? 'active' : ''}`}
        aria-current={id === tab ? 'page' : undefined} onClick={() => choose(id)}>{label}</button>)}
    </nav>
    {tab === 'entry' && day.data?.date === date && day.data.holiday && <p className="form-note">{day.data.holiday.name} — company holiday. Work is optional; pending assignments carry forward.</p>}
    {tab === 'entry' && (day.error ? <ErrorBox error={day.error} /> : day.loading || day.data?.date !== date ? <Skeleton /> :
      date > today() ? <section className="card card-pad stack"><div className="row-wrap"><h2>Upcoming assigned work</h2><div className="spacer"/><button className="btn btn-outline btn-sm" onClick={day.reload}>Refresh</button><button className="btn btn-outline btn-sm" onClick={()=>setDate(today())}>Back to today</button></div><p className="small muted">Preview only. Pending work may carry forward; you can log and add your own tasks on the work date.</p><strong>{day.data.plans.length} tasks · {totalHours(day.data.plans)} h planned</strong>{day.data.plans.length ? <div className="table-wrap"><table><thead><tr><th>Project / task</th><th>Assigned by</th><th>Hours</th></tr></thead><tbody>{day.data.plans.map(p=><tr key={p._id}><td><strong>{p.title}</strong><div className="small muted">{p.projectName}{p.carriedForward?' · If still pending':''}</div></td><td>{p.assignedByName}</td><td>{p.hours==null?'Not set':p.hours+' h'}</td></tr>)}</tbody></table></div>:<Empty title="No assigned work for this date"/>}</section> : <EntryEditor key={date} date={date} data={day.data} />)}
    {tab === 'status' && <DailyTaskStatus date={date} readOnly />}
    {reportViews.includes(tab) && <DailyReports tab={tab} date={date} setDate={setDate} openEntry={() => choose('entry')} me={user._id} />}
    {tab === 'missing' && <Missing date={date} preview={can.super ? preview : undefined} />}
  </div>;
}
