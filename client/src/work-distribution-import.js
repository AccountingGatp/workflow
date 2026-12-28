const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const norm = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
const shift = (date, offset) => { const d = new Date(date); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
// Excel copy/paste is deliberately a review-only step. An exact description disambiguates duplicate names.
export function reviewPastedRows(text, tasks, people, week) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) return [];
  const header = lines[0].split('\t').map(norm);
  const index = names => header.findIndex(h => names.includes(h));
  const cols = { task: index(['task', 'task name']), description: index(['description']), person: index(['assigned to', 'employee', 'email']), hours: index(['time', 'hours', 'allocated hours']), day: index(['day', 'weekday', 'execution day']), frequency:index(['frequency']) };
  if (cols.task < 0 || cols.person < 0) throw new Error('Copy the sheet headers and rows (Task, Description, Assigned To, Time, Day).');
  return lines.slice(1, 101).flatMap((line, index) => {
    const values = line.split('\t'); const get = column => column < 0 ? '' : (values[column] || '').trim();
    const title = get(cols.task); if (!title) return [];
    const description = get(cols.description); const personName = get(cols.person);
    const named = tasks.filter(t => norm(t.title) === norm(title));
    const descriptionMatches = description ? tasks.filter(t => norm((t.description || '').split('\n')[0]) === norm(description)) : [];
    const exactNamed = descriptionMatches.filter(t => norm(t.title) === norm(title));
    const exact = description ? (exactNamed.length ? exactNamed : descriptionMatches) : named;
    const person = people.filter(p => norm(p.email) === norm(personName) || norm(p.name) === norm(personName));
    let dayText = norm(get(cols.day));
    // Some source sheets have an unlabeled weekday column. Only recover a unique explicit weekday.
    const weekdayCells = values.map(norm).filter(v => days.some(d => [norm(d), `every ${norm(d)}`].includes(v)) || /\b(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)? of (?:every|ever|the) month\b/.test(v));
    if (!dayText && weekdayCells.length === 1) dayText = weekdayCells[0];
    const frequency = norm(get(cols.frequency));
    const monthMatch = dayText.match(/\b([1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+of\s+(?:(?:every|ever|the)\s+)?month\b/);
    const daily = ['daily','everyday','every day','every workday'].includes(dayText) && frequency === 'daily';
    const dayIndex = days.findIndex(d => [norm(d), `every ${norm(d)}`].includes(dayText));
    const hours = get(cols.hours); const validHours = !hours || (Number.isFinite(Number(hours)) && Number(hours) > 0 && Number(hours) <= 24);
    const recurrence = monthMatch && frequency === 'monthly' ? 'monthly' : dayIndex >= 0 && frequency === 'weekly' ? 'weekly' : daily ? 'daily' : 'once';
    // A weekly allocation with 'everyday' is ambiguous; don't multiply weekly hours by six.
    const startDate = recurrence === 'monthly' || recurrence === 'daily' ? week : dayIndex < 0 ? '' : shift(week, dayIndex);
    const task = exact.length === 1 ? exact[0] : null;
    const eligible = task && person.length === 1 && task.eligible.includes(person[0]._id);
    return [{ id: `${index}-${title}`, title, description, personName, dayText, originalHours: hours,
      workItemId: task?._id || '', memberId: eligible ? person[0]._id : '', date: startDate, recurrence, weekday:dayIndex+1, monthDay:monthMatch?Number(monthMatch[1]):undefined, skipWeekend:/weekend/.test(dayText),
      hours: validHours ? hours : '', priority: 'normal', validHours }];
  });
}

