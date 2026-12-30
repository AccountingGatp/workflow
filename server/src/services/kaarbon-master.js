import { timingSafeEqual } from 'node:crypto';

const normalized = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function excludedMasterTitle(value) {
  const title = normalized(value);
  return !title || ['other','others'].includes(title) || /^(other tasks?|miscellaneous tasks?|client specific(?: tasks?)?)(?:$| )/.test(title);
}
export function excludedProject(value) {
  return /^(internal(?: |$)|gatp(?: solutions)?(?: |$)|solis labs$|solislabs$)/.test(normalized(value));
}
export function authorizedMasterRequest(header, secret) {
  if (!secret || secret.length < 32 || typeof header !== 'string') return false;
  const a = Buffer.from(header), b = Buffer.from('Bearer ' + secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function masterSnapshot(projects, clients, items) {
  const parents = new Map(clients.map(c => [String(c._id), c]));
  const eligible = new Map(projects.filter(p => !p.deletedAt && parents.has(String(p.client)) &&
    !excludedProject(p.name) && !excludedProject(parents.get(String(p.client)).name)).map(p => [String(p._id), {
      id: String(p._id), name: p.name, clientName: parents.get(String(p.client)).name, tasks: [],
    }]));
  for (const item of items) {
    const project = eligible.get(String(item.project));
    if (!project || item.active === false || excludedMasterTitle(item.title) || excludedMasterTitle(item.category || 'main')) continue;
    project.tasks.push({ id: String(item._id), title: item.title.trim(), frequency: item.frequency || '', hours: item.weeklyHours || '' });
  }
  return { version: 1, complete: true, projects: [...eligible.values()].filter(p => p.tasks.length > 0) };
}
