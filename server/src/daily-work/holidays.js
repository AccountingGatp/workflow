import { dateValue, shiftDate } from './dates.js';
import { HttpError } from '../middleware/auth.js';

// Company calendar supplied by GATP. Stored overrides (including removals) always win.
// Never infer public holidays or overwrite an admin's changes on redeployment.
export const initialHolidays = Object.freeze([
  { date: '2026-08-15', name: 'Independence Day' },
  { date: '2026-10-02', name: 'Gandhi Jayanti' },
  { date: '2026-11-08', name: 'Diwali' },
  { date: '2026-12-25', name: 'Christmas' },
  { date: '2027-01-01', name: 'New Year’s Day' },
  { date: '2027-01-26', name: 'Republic Day' },
  { date: '2027-03-22', name: 'Holi' },
]);

export async function holidayCalendar(models, from, to = from) {
  const within = date => (!from || date >= from) && (!to || date <= to);
  const map = new Map(initialHolidays.filter(h => within(h.date)).map(h => [h.date, { ...h }]));
  const range = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  // The optional model fallback supports existing isolated unit-test adapters.
  const saved = models.Holiday ? await models.Holiday.find(from || to ? { _id: range } : {}).lean() : [];
  for (const row of saved) {
    if (row.deleted) map.delete(row._id);
    else map.set(row._id, { date: row._id, name: row.name });
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}
export async function holidayDates(models, from, to) {
  return new Set((await holidayCalendar(models, from, to)).map(h => h.date));
}
export async function isHoliday(models, date) {
  return (await holidayCalendar(models, date)).length > 0;
}
export async function saveHoliday(models, rawDate, rawName) {
  const date = dateValue(rawDate);
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || name.length > 100) throw new HttpError(400, 'Enter a holiday name of up to 100 characters');
  await models.Holiday.updateOne({ _id: date }, { $set: { name, deleted: false } }, { upsert: true, runValidators: true });
  return holidayCalendar(models);
}
export async function removeHoliday(models, rawDate) {
  const date = dateValue(rawDate);
  if (!await isHoliday(models, date)) throw new HttpError(404, 'Holiday not found');
  // Tombstone also suppresses a built-in date permanently.
  await models.Holiday.updateOne({ _id: date }, { $set: { deleted: true } }, { upsert: true });
  return holidayCalendar(models);
}
export function nextWorkingDate(date, holidays, skipSaturday = false) {
  while (holidays.has(date) || new Date(date).getUTCDay() === 0 || (skipSaturday && new Date(date).getUTCDay() === 6)) date = shiftDate(date, 1);
  return date;
}
