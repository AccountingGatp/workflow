import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holidayCalendar, initialHolidays, saveHoliday, removeHoliday, nextWorkingDate, holidayDates } from '../src/daily-work/holidays.js';
import { missingSubmissions, reportSchedule } from '../src/daily-work/jobs.js';
import { plansForDay } from '../src/daily-work/planning.js';
import { loadShortfallNotice } from '../src/daily-work/settings.js';

function fixtures() {
  const rows = new Map();
  const models = { Holiday: {
    find(filter) {
      return { lean: async () => [...rows.values()].filter(h => !filter._id || ((!filter._id.$gte || h._id >= filter._id.$gte) && (!filter._id.$lte || h._id <= filter._id.$lte))) };
    },
    async updateOne({ _id }, { $set }) { rows.set(_id, { ...rows.get(_id), _id, ...$set }); },
  }};
  return models;
}

test('initial dates, override, remove without reappearing, re-add, and reject invalid input', async () => {
  const models = fixtures();
  assert.deepEqual(await holidayCalendar(models), initialHolidays);
  assert.equal((await saveHoliday(models, '2027-01-02', 'Office closed')).length, 8);
  assert.equal((await saveHoliday(models, '2027-01-02', 'Office closed')).length, 8);
  assert.equal((await removeHoliday(models, '2027-01-01')).length, 7);
  assert.deepEqual(await holidayCalendar(models, '2027-01-01'), []);
  assert.equal((await saveHoliday(models, '2027-01-01', 'New Year')).length, 8);
  assert.deepEqual(await holidayCalendar(models, '2027-01-01'), [{date:'2027-01-01',name:'New Year'}]);
  await assert.rejects(saveHoliday(models,'2027-02-30','Invalid'), /valid date/);
  await assert.rejects(saveHoliday(models,'2027-01-03','  '), /holiday name/);
  await assert.rejects(removeHoliday(models,'2027-01-03'), /not found/);
});

test('attendance and scheduling exclude holidays but retain Friday summary and prior-day reports', async () => {
  const models = fixtures();
  const holiday = '2027-01-01';
  const result = await missingSubmissions(models, holiday, {shift:'morning'});
  assert.equal(result.expected, 0); assert.deepEqual(result.missing, []); assert.equal(result.holiday.name, 'New Year’s Day');
  const dates = await holidayDates(models);
  assert.deepEqual(reportSchedule(holiday,5,dates),{morning:false,afternoon:false,weekly:true,incomplete:true});
  assert.equal(reportSchedule('2027-01-02',6,dates).incomplete,false);
  assert.equal(reportSchedule('2027-01-04',1,dates).morning,true);
  assert.equal(nextWorkingDate(holiday,dates),'2027-01-02');
  assert.equal(nextWorkingDate(holiday,dates,true),'2027-01-04');
  const notice = await loadShortfallNotice({...models,ShortfallSetting:{findById:()=>({lean:async()=>null})}}, {date:holiday, entries:[{hours:2}]}, {role:'employee'});
  assert.equal(notice,'');
});

test('pending assignment is optional on holiday, preserved for next workday; saved history remains', async () => {
  const models = fixtures();
  const plan = {_id:'p',memberId:'m',date:'2027-01-01',projectId:'project',workItemId:'task',recurrence:'once'};
  const source = {rows:[plan],submissions:[]};
  assert.deepEqual(await plansForDay(models,'m','2027-01-01',['project'],null,{source,readOnly:true}),[]);
  const next = await plansForDay(models,'m','2027-01-02',['project'],null,{source,readOnly:true});
  assert.equal(next[0]._id,'p'); assert.equal(next[0].carriedForward,true);
  const logged = {rows:[plan],submissions:[{date:'2027-01-01',entries:[{planId:'p',status:'complete'}]}]};
  const history = await plansForDay(models,'m','2027-01-01',['project'],null,{source:logged,readOnly:true});
  assert.equal(history[0].completed,true);
  assert.equal(plan.date,'2027-01-01');
});
