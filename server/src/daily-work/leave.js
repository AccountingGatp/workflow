import { shiftDate } from './dates.js';

export const leaveOverlap = (from, to) => ({ $or: [
  { period: { $ne: true }, date: { $gte: from, $lte: to } },
  { period: true, date: { $lte: to }, $or: [{ through: null }, { through: { $gte: from } }] },
] });

export async function leaveDates(Leave, from, to = from, { currentAvailability = false } = {}) {
  const records = await Leave.find(leaveOverlap(from, to)).select('memberId date through period').lean();

  const dates = new Set();
  for (const record of records) {
    // Current availability must roll over even if the legacy cleanup cron is delayed.
    if (currentAvailability && record.period && !record.through && record.date < from) continue;
    const start = record.date < from ? from : record.date;
    const end = record.period ? (record.through || to) : record.date;
    for (let date = start; date <= end && date <= to; date = shiftDate(date, 1)) {
      dates.add(`${record.memberId}:${date}`);
    }
  }
  return dates;
}

// At 12:30 AM IST, existing open manual leave periods end at the previous IST day.
// Keep the original start and history; never touch account activation.
export async function expireOpenLeaves(Leave, date) {
  return Leave.updateMany({ period: true, through: null, date: { $lt: date } },
    { $set: { through: shiftDate(date, -1) } });
}

export async function setCurrentLeave(Leave, memberId, date, onLeave) {
  const open = { memberId, period: true, through: null };
  if (onLeave) {
    // New manual leave is date-specific, just like Zoho leave.
    await Leave.updateOne({ _id: memberId + ':' + date }, {
      $setOnInsert: { memberId, date, period: false, source: 'manual' },
    }, { upsert: true }).catch(error => { if (error.code !== 11000) throw error; });
    return;
  }
  await Leave.db.transaction(async (session) => {
    await Leave.updateOne(open, { $set: { through: shiftDate(date, -1) } }, { session });
    await Leave.deleteOne({ _id: memberId + ':' + date }, { session });
  });
}
