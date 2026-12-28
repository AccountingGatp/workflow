import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  Bell, LayoutDashboard, CalendarCheck, CheckSquare, FolderKanban, Users, Repeat, ShieldCheck, History, LogOut, Menu, Moon, Sun, Settings, Workflow, Mail as MailIcon,
} from 'lucide-react';
import { useAuth, useApi, useToast, ROLE_LABEL } from './lib.jsx';
import { Avatar, BrandName } from './ui.jsx';

function ThemeToggle() {
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem('ka.theme'); } catch { return null; } });
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
    try { theme ? localStorage.setItem('ka.theme', theme) : localStorage.removeItem('ka.theme'); } catch { /* ignore */ }
  }, [theme]);
  const dark = theme ? theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  return (
    <button className="btn btn-ghost icon-btn" onClick={() => setTheme(dark ? 'light' : 'dark')} aria-label="Toggle dark mode">
      {dark ? <Sun size={20} /> : <Moon size={20} />}
    </button>
  );
}

export default function Layout({ mailEnabled }) {
  const { user, logout, can } = useAuth();
  const toast = useToast();
  const [signingOut, setSigningOut] = useState(false);
  async function signOut() {
    setSigningOut(true);
    try { await logout(); }
    catch (error) { toast(error.message); setSigningOut(false); }
  }
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  const requests = useApi(can.super ? '/access-requests' : null, [loc.pathname]);
  const signInRequests = useApi(can.super ? '/sign-in-requests' : null, [loc.pathname]);
  const { reload: reloadSignInRequests } = signInRequests;
  useEffect(() => {
    if (!can.super) return;
    window.addEventListener('focus', reloadSignInRequests);
    return () => window.removeEventListener('focus', reloadSignInRequests);
  }, [can.super, reloadSignInRequests]);
  const pending = ((requests.data || []).filter?.((r) => r.status === 'pending').length || 0) +
    (signInRequests.data?.pending.length || 0);

  const item = (to, Icon, label, extra) => (
    <NavLink to={to} end={to === '/'} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
      <Icon size={20} />{label}{extra}
    </NavLink>
  );

  return (
    <div className="shell">
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <nav className={`sidebar ${open ? 'open' : ''}`} aria-label="Main">
        <div className="brand"><BrandName /></div>
        {!can.super && item(can.hr ? '/my-work' : '/', CheckSquare, 'My work')}
        {item('/daily-work', CalendarCheck, 'Daily Work')}
        {can.manage && item('/work-distribution', CalendarCheck, 'Work Distribution')}
        {(can.manage || can.hr) && item('/overview', LayoutDashboard, 'Overview')}
        {mailEnabled && item('/mail', MailIcon, 'Mail')}
        {item('/clients', FolderKanban, 'Projects')}
        {(can.manage || can.hr) && item('/recurring', Repeat, 'Recurring work')}
        <div className="nav-label">Organisation</div>
        {can.manage && item('/task-reminders', Bell, 'Task Reminders')}
        {item('/automations', Workflow, 'Automations')}
        {(can.super || can.hr) && item('/people', Users, 'People')}
        {can.manage && item('/mcp-connections', ShieldCheck, 'MCP Connections')}
        {can.super && item('/settings', Settings, 'Settings')}
        {can.manage && item('/access', ShieldCheck, 'Access', pending ? <span className="count">{pending}</span> : null)}
        {(can.manage || can.hr) && item('/audit', History, 'Activity log')}
        <div className="sidebar-foot">
          <div className="me">
            <Avatar name={user.name} />
            <div className="me-info"><div className="me-name">{user.name}</div><div className="small muted">{ROLE_LABEL[user.role]}</div></div>
            <button className="btn btn-ghost icon-btn" onClick={signOut} disabled={signingOut} aria-label="Sign out" title="Sign out"><LogOut size={18} /></button>
          </div>
        </div>
      </nav>
      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost icon-btn menu-btn" onClick={() => setOpen(true)} aria-label="Open menu"><Menu size={22} /></button>
          <div className="spacer" />
          <ThemeToggle />
        </header>
        <main className="content"><Outlet context={signInRequests} /></main>
      </div>
    </div>
  );
}
