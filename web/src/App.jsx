import React, { useEffect, useState } from 'react';
import { api, useApi, useReload, fmtTime, errAlert } from './api.js';

const NAV = [
  ['dashboard', 'Dashboard'], ['tasks', 'Tasks'], ['blocked', 'Blocked'], ['crons', 'Schedules'],
  ['projects', 'Projects'], ['groups', 'Groups'], ['settings', 'Settings'],
];

const Pill = ({ s }) => <span className={'pill ' + s}>{s}</span>;

function Modal({ title, onClose, children }) {
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h2>{title}</h2><button className="ghost" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

function Field({ label, children }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

/* ---------- Dashboard ---------- */
function Dashboard() {
  const tick = useReload(['resource', 'tasks', 'alert']);
  const { data: st, reload } = useApi('/status', tick);
  if (!st) return <p className="muted">Loading…</p>;
  const r = st.resource;
  const setPaused = (paused) => api('/pause', 'POST', { paused }).then(reload).catch(errAlert);
  return (
    <section>
      <div className="topbar">
        <h1>Dashboard</h1>
        <button onClick={() => setPaused(!st.paused)}>{st.paused ? 'Resume queue' : 'Pause queue'}</button>
      </div>
      <div className="cards">
        <div className="card"><h3>Machine</h3><div className={'big state-' + r.state}>{r.state}</div><p className="muted">{r.reasons.join(', ') || 'free to work'}</p></div>
        <div className="card"><h3>CPU</h3><div className="big">{r.sample.cpu}%</div><p className="muted">load {r.sample.loadNorm}/core</p></div>
        <div className="card"><h3>Memory</h3><div className="big">{r.sample.mem}%</div><p className="muted">{r.sample.memUsedGb} / {r.sample.memTotalGb} GB · swap {r.sample.swap}%</p></div>
        <div className="card"><h3>Queue</h3><div className="big">{st.counts.queued}</div><p className="muted">{st.counts.blocked} blocked · {st.counts.done} done · {st.counts.failed} failed</p></div>
      </div>
      {st.paused && <div className="banner warn">The queue is paused. Running work continues; nothing new starts.</div>}
      <h2>Running</h2>
      {st.running.length ? <TaskTable tasks={st.running} /> : <p className="muted">Nothing running.</p>}
      <div className="row-between"><h2>Alerts</h2>{st.alerts.length > 0 && <button className="ghost" onClick={() => api('/alerts/clear', 'POST').then(reload)}>Clear all</button>}</div>
      {st.alerts.length ? (
        <ul className="alerts">{st.alerts.map((a) => (
          <li key={a.id} className={a.level}>
            <span>{a.message}</span>
            <button className="ghost" onClick={() => api(`/alerts/${a.id}/clear`, 'POST').then(reload)}>Dismiss</button>
          </li>
        ))}</ul>
      ) : <p className="muted">No active alerts.</p>}
    </section>
  );
}

/* ---------- Tasks ---------- */
function TaskTable({ tasks, onOpen }) {
  return (
    <table>
      <thead><tr><th>#</th><th>Title</th><th>Status</th><th>Created</th><th>Cost</th></tr></thead>
      <tbody>{tasks.map((t) => (
        <tr key={t.id} onClick={() => onOpen?.(t.id)} className={onOpen ? 'click' : ''}>
          <td>{t.id}</td><td>{t.title}</td><td><Pill s={t.status} /></td>
          <td>{fmtTime(t.created_at)}</td><td>{t.cost_usd != null ? `$${t.cost_usd.toFixed(2)}` : ''}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

function Tasks({ status }) {
  const tick = useReload(['tasks']);
  const [filter, setFilter] = useState(status || '');
  const { data: tasks } = useApi(`/tasks${filter ? `?status=${filter}` : ''}`, tick);
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  return (
    <section>
      <div className="topbar">
        <h1>{status === 'blocked' ? 'Blocked' : 'Tasks'}</h1>
        <div className="row">
          {!status && (
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">All</option>
              {['queued', 'running', 'paused', 'blocked', 'done', 'failed', 'cancelled'].map((s) => <option key={s}>{s}</option>)}
            </select>
          )}
          <button onClick={() => setCreating(true)}>New task</button>
        </div>
      </div>
      {status === 'blocked' && <p className="lede">Tasks that stopped and need you. Teach them (free-text guidance) or approve a tool rule; they resume the same Claude session.</p>}
      {tasks && (tasks.length ? <TaskTable tasks={tasks} onOpen={setOpen} /> : <p className="muted">No tasks.</p>)}
      {open && <TaskDetail id={open} onClose={() => setOpen(null)} />}
      {creating && <NewTask onClose={() => setCreating(false)} />}
    </section>
  );
}

function NewTask({ onClose }) {
  const { data: projects } = useApi('/projects');
  const { data: groups } = useApi('/groups');
  const [f, setF] = useState({ title: '', prompt: '', target: '', priority: 5 });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const submit = () => {
    const [kind, id] = f.target.split(':');
    const body = { title: f.title, prompt: f.prompt, priority: Number(f.priority) };
    if (kind === 'p') body.projectId = Number(id);
    if (kind === 'g') body.groupId = Number(id);
    api('/tasks', 'POST', body).then(onClose).catch(errAlert);
  };
  return (
    <Modal title="New task" onClose={onClose}>
      <Field label="Scope">
        <select value={f.target} onChange={set('target')}>
          <option value="">Global (workspace directory)</option>
          {(projects || []).filter((p) => p.granted).map((p) => <option key={p.id} value={`p:${p.id}`}>Project · {p.name}</option>)}
          {(groups || []).map((g) => <option key={g.id} value={`g:${g.id}`}>Group · {g.name} ({g.mode})</option>)}
        </select>
      </Field>
      <Field label="Title"><input value={f.title} onChange={set('title')} /></Field>
      <Field label="Prompt"><textarea rows={8} value={f.prompt} onChange={set('prompt')} /></Field>
      <Field label="Priority (lower runs first)"><input type="number" value={f.priority} onChange={set('priority')} /></Field>
      <button onClick={submit} disabled={!f.prompt.trim()}>Queue task</button>
    </Modal>
  );
}

function TaskDetail({ id, onClose }) {
  const tick = useReload(['tasks', 'task_event']);
  const { data } = useApi(`/tasks/${id}`, tick);
  if (!data) return null;
  const t = data.task;
  const act = (path) => api(`/tasks/${id}/${path}`, 'POST').catch(errAlert);
  return (
    <Modal title={`#${t.id} · ${t.title}`} onClose={onClose}>
      <div className="row"><Pill s={t.status} />
        {['running'].includes(t.status) && <button className="ghost" onClick={() => act('pause')}>Pause</button>}
        {t.status === 'paused' && <button className="ghost" onClick={() => act('resume')}>Resume</button>}
        {['queued', 'running', 'paused', 'blocked'].includes(t.status) && <button className="ghost" onClick={() => act('cancel')}>Cancel</button>}
        {['failed', 'cancelled', 'done'].includes(t.status) && <button className="ghost" onClick={() => act('requeue')}>Re-queue</button>}
      </div>
      {t.blocked_reason && <div className="banner warn"><b>Blocked:</b> {t.blocked_reason}</div>}
      {t.error && <div className="banner bad"><b>Error:</b> {t.error}</div>}
      {t.status === 'blocked' && <TeachBox id={t.id} />}
      {t.summary && <><h3>Summary</h3><pre className="summary">{t.summary}</pre></>}
      <h3>Prompt</h3><pre>{t.prompt}</pre>
      <h3>Events ({data.eventsTotal})</h3>
      <div className="events">{data.events.map((e) => (
        <div key={e.id} className={'ev ' + e.kind}><span className="kind">{e.kind}</span><span>{e.text}</span></div>
      ))}</div>
    </Modal>
  );
}

function TeachBox({ id }) {
  const [teaching, setTeaching] = useState('');
  const [approveTools, setApprove] = useState('');
  const send = () => api(`/tasks/${id}/teach`, 'POST', { teaching, approveTools: approveTools.trim() || undefined }).catch(errAlert);
  return (
    <div className="teach">
      <Field label="Guidance"><textarea rows={3} value={teaching} onChange={(e) => setTeaching(e.target.value)} /></Field>
      <Field label="Approve tool rule(s) for this project, e.g. Bash(make *)"><input value={approveTools} onChange={(e) => setApprove(e.target.value)} /></Field>
      <button onClick={send}>Teach and continue</button>
    </div>
  );
}

/* ---------- Schedules ---------- */
function Crons() {
  const tick = useReload(['crons', 'tasks']);
  const { data: crons, reload } = useApi('/crons', tick);
  const [edit, setEdit] = useState(null);
  return (
    <section>
      <div className="topbar"><h1>Schedules</h1><button onClick={() => setEdit({})}>New schedule</button></div>
      <p className="lede">5-field cron (<code>0 2 * * *</code>), <code>@hourly</code>/<code>@daily</code>/<code>@weekly</code>/<code>@monthly</code>, or <code>every:SECONDS</code>. Schedules only enqueue work; the queue runs when the machine is idle.</p>
      {crons && (crons.length ? (
        <table>
          <thead><tr><th>Name</th><th>Schedule</th><th>Enabled</th><th>Last run</th><th>Recent</th><th /></tr></thead>
          <tbody>{crons.map((c) => (
            <tr key={c.id}>
              <td>{c.name}</td><td><code>{c.schedule}</code>{c.backfill ? ' · backfill' : ''}</td>
              <td>{c.enabled ? 'yes' : 'no'}</td><td>{fmtTime(c.last_run)}</td>
              <td>{c.runs.map((r) => <Pill key={r.id} s={r.status} />)}</td>
              <td className="row">
                <button className="ghost" onClick={() => api(`/crons/${c.id}/run`, 'POST').then(reload).catch(errAlert)}>Run now</button>
                <button className="ghost" onClick={() => setEdit(c)}>Edit</button>
                <button className="ghost" onClick={() => window.confirm(`Delete ${c.name}?`) && api(`/crons/${c.id}`, 'DELETE').then(reload)}>Delete</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      ) : <p className="muted">No schedules yet.</p>)}
      {edit && <CronModal cron={edit} onClose={() => { setEdit(null); reload(); }} />}
    </section>
  );
}

function CronModal({ cron, onClose }) {
  const { data: projects } = useApi('/projects');
  const { data: groups } = useApi('/groups');
  const [f, setF] = useState({
    name: cron.name || '', schedule: cron.schedule || '@daily', prompt: cron.prompt || '',
    target: cron.group_id ? `g:${cron.group_id}` : cron.project_id ? `p:${cron.project_id}` : '',
    enabled: cron.id ? !!cron.enabled : true, backfill: !!cron.backfill, retry_on_fail: cron.retry_on_fail || 0,
    starts_at: cron.starts_at || '', ends_at: cron.ends_at || '',
  });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const save = () => {
    const [kind, id] = f.target.split(':');
    const body = {
      name: f.name, schedule: f.schedule.trim(), prompt: f.prompt, enabled: f.enabled, backfill: f.backfill,
      retry_on_fail: Number(f.retry_on_fail) || 0, starts_at: f.starts_at || null, ends_at: f.ends_at || null,
      project_id: kind === 'p' ? Number(id) : null, group_id: kind === 'g' ? Number(id) : null,
    };
    api(cron.id ? `/crons/${cron.id}` : '/crons', 'POST', body).then(onClose).catch(errAlert);
  };
  return (
    <Modal title={cron.id ? 'Edit schedule' : 'New schedule'} onClose={onClose}>
      <Field label="Name"><input value={f.name} onChange={set('name')} /></Field>
      <Field label="Schedule"><input value={f.schedule} onChange={set('schedule')} /></Field>
      <Field label="Target">
        <select value={f.target} onChange={set('target')}>
          <option value="">Global (workspace directory)</option>
          {(projects || []).map((p) => <option key={p.id} value={`p:${p.id}`}>Project · {p.name}{p.granted ? '' : ' (not granted)'}</option>)}
          {(groups || []).map((g) => <option key={g.id} value={`g:${g.id}`}>Group · {g.name} ({g.mode})</option>)}
        </select>
      </Field>
      <Field label="Prompt"><textarea rows={6} value={f.prompt} onChange={set('prompt')} /></Field>
      <div className="row">
        <label className="check"><input type="checkbox" checked={f.enabled} onChange={set('enabled')} /> Enabled</label>
        <label className="check"><input type="checkbox" checked={f.backfill} onChange={set('backfill')} /> Backfill missed runs</label>
      </div>
      <div className="row">
        <Field label="Start (YYYY-MM-DD)"><input value={f.starts_at} onChange={set('starts_at')} /></Field>
        <Field label="Until (YYYY-MM-DD)"><input value={f.ends_at} onChange={set('ends_at')} /></Field>
        <Field label="Auto-retry on failure"><input type="number" min="0" value={f.retry_on_fail} onChange={set('retry_on_fail')} /></Field>
      </div>
      <button onClick={save} disabled={!f.name || !f.prompt.trim()}>Save</button>
    </Modal>
  );
}

/* ---------- Projects ---------- */
function Projects() {
  const tick = useReload(['projects']);
  const { data: projects, reload } = useApi('/projects', tick);
  const [path, setPath] = useState('');
  const [edit, setEdit] = useState(null);
  const update = (p, body) => api(`/projects/${p.id}`, 'POST', body).then(reload).catch(errAlert);
  return (
    <section>
      <div className="topbar"><h1>Projects</h1><button className="ghost" onClick={() => api('/projects/rescan', 'POST').then(reload).catch(errAlert)}>Rescan roots</button></div>
      <p className="lede">Projects start locked. Only granted projects can be worked on. Git commit/push are per-project toggles.</p>
      <div className="row">
        <input placeholder="/absolute/path/to/project" value={path} onChange={(e) => setPath(e.target.value)} />
        <button onClick={() => api('/projects', 'POST', { path }).then(() => { setPath(''); reload(); }).catch(errAlert)} disabled={!path}>Add</button>
      </div>
      {projects && (
        <table>
          <thead><tr><th>Name</th><th>Path</th><th>Access</th><th>Commit</th><th>Push</th><th /></tr></thead>
          <tbody>{projects.map((p) => (
            <tr key={p.id}>
              <td>{p.name}</td><td><code>{p.path}</code></td>
              <td><button className={p.granted ? '' : 'ghost'} onClick={() => api(`/projects/${p.id}/grant`, 'POST', { granted: !p.granted }).then(reload)}>{p.granted ? 'Granted' : 'Locked'}</button></td>
              <td><input type="checkbox" checked={!!p.git_commit} onChange={(e) => update(p, { git_commit: e.target.checked })} /></td>
              <td><input type="checkbox" checked={!!p.git_push} onChange={(e) => update(p, { git_push: e.target.checked })} /></td>
              <td><button className="ghost" onClick={() => setEdit(p)}>Tools</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {edit && <PolicyModal project={edit} onClose={() => { setEdit(null); reload(); }} />}
    </section>
  );
}

function PolicyModal({ project, onClose }) {
  const [allowed, setAllowed] = useState(project.allowed_tools || '');
  const [disallowed, setDisallowed] = useState(project.disallowed_tools || '');
  const { data: eff } = useApi(`/projects/${project.id}/policy`);
  const save = () => api(`/projects/${project.id}`, 'POST', { allowed_tools: allowed, disallowed_tools: disallowed }).then(onClose).catch(errAlert);
  return (
    <Modal title={`Tool policy · ${project.name}`} onClose={onClose}>
      <p className="muted">Leave blank to use the defaults from Settings. Git rules are controlled by the toggles.</p>
      <Field label="Allowed tools"><textarea rows={3} value={allowed} onChange={(e) => setAllowed(e.target.value)} /></Field>
      <Field label="Disallowed tools"><textarea rows={3} value={disallowed} onChange={(e) => setDisallowed(e.target.value)} /></Field>
      {eff && <><h3>Effective</h3><pre>{`allow: ${eff.allowed}\ndeny:  ${eff.disallowed}`}</pre></>}
      <button onClick={save}>Save</button>
    </Modal>
  );
}

/* ---------- Groups ---------- */
function Groups() {
  const tick = useReload(['groups', 'projects']);
  const { data: groups, reload } = useApi('/groups', tick);
  const [f, setF] = useState({ name: '', path: '', mode: 'fanout' });
  const [run, setRun] = useState(null);
  return (
    <section>
      <div className="topbar"><h1>Groups</h1></div>
      <p className="lede"><b>fanout</b>: one guarded task per member project. <b>broad</b>: one task at the parent directory with access to every repo under it (the group itself must be granted).</p>
      <div className="row">
        <input placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input placeholder="/parent/directory" value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} />
        <select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option>fanout</option><option>broad</option></select>
        <button disabled={!f.path} onClick={() => api('/groups', 'POST', f).then(() => { setF({ name: '', path: '', mode: 'fanout' }); reload(); }).catch(errAlert)}>Add</button>
      </div>
      {groups && (
        <table>
          <thead><tr><th>Name</th><th>Path</th><th>Mode</th><th>Members</th><th>Access</th><th /></tr></thead>
          <tbody>{groups.map((g) => (
            <tr key={g.id}>
              <td>{g.name}</td><td><code>{g.path}</code></td><td>{g.mode}</td><td>{g.grantedCount}/{g.memberCount} granted</td>
              <td><button className={g.granted ? '' : 'ghost'} onClick={() => api(`/groups/${g.id}`, 'POST', { granted: !g.granted }).then(reload)}>{g.granted ? 'Granted' : 'Locked'}</button></td>
              <td className="row">
                <button className="ghost" onClick={() => setRun(g)}>Run</button>
                <button className="ghost" onClick={() => window.confirm(`Delete ${g.name}?`) && api(`/groups/${g.id}`, 'DELETE').then(reload)}>Delete</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {run && <RunGroup group={run} onClose={() => setRun(null)} />}
    </section>
  );
}

function RunGroup({ group, onClose }) {
  const [prompt, setPrompt] = useState('');
  const [scope, setScope] = useState('granted');
  const go = () => api(`/groups/${group.id}/run`, 'POST', { prompt, scope }).then(onClose).catch(errAlert);
  return (
    <Modal title={`Run on ${group.name}`} onClose={onClose}>
      {group.mode === 'fanout' && (
        <Field label="Members">
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="granted">Granted members only</option>
            <option value="all">All members (bypasses the grant guard)</option>
          </select>
        </Field>
      )}
      <Field label="Prompt"><textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></Field>
      <button onClick={go} disabled={!prompt.trim()}>Queue</button>
    </Modal>
  );
}

/* ---------- Settings ---------- */
function Settings() {
  const { data, reload } = useApi('/settings');
  const [draft, setDraft] = useState({});
  useEffect(() => { if (data) setDraft(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, JSON.stringify(v)]))); }, [data]);
  if (!data) return null;
  const save = () => {
    const body = {};
    try {
      for (const [k, v] of Object.entries(draft)) if (v !== JSON.stringify(data[k])) body[k] = JSON.parse(v);
    } catch (e) { return errAlert(new Error(`Invalid JSON value: ${e.message}`)); }
    api('/settings', 'POST', body).then(reload).catch(errAlert);
  };
  return (
    <section>
      <div className="topbar"><h1>Settings</h1><button onClick={save}>Save changes</button></div>
      <p className="lede">Values are JSON (numbers, strings in quotes, arrays). Defaults come from the config file on first start.</p>
      <table className="settings">
        <tbody>{Object.keys(draft).sort().map((k) => (
          <tr key={k}><td><code>{k}</code></td>
            <td><input value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} disabled={k === 'claude_bin'} /></td></tr>
        ))}</tbody>
      </table>
    </section>
  );
}

export default function App() {
  const [view, setView] = useState(() => window.location.hash.slice(1) || 'dashboard');
  useEffect(() => { window.location.hash = view; }, [view]);
  const tick = useReload(['tasks']);
  const { data: st } = useApi('/status', tick);
  const views = {
    dashboard: <Dashboard />, tasks: <Tasks key="all" />, blocked: <Tasks key="blocked" status="blocked" />,
    crons: <Crons />, projects: <Projects />, groups: <Groups />, settings: <Settings />,
  };
  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand"><span className="dot" />claude-conductor</div>
        {NAV.map(([k, label]) => (
          <a key={k} className={view === k ? 'active' : ''} onClick={() => setView(k)}>
            {label}
            {k === 'blocked' && st?.counts.blocked > 0 && <span className="badge">{st.counts.blocked}</span>}
            {k === 'tasks' && st?.counts.queued > 0 && <span className="badge muted">{st.counts.queued}</span>}
          </a>
        ))}
      </nav>
      <main>{views[view] || views.dashboard}</main>
    </div>
  );
}
