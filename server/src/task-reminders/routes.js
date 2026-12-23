import { Router } from 'express';
import { ah, requireRole } from '../middleware/auth.js';
import {
  createReminder, deleteReminder, listReminders, reminderChannels, reminderOptions, reminderRoles,
  sendReminder, setReminderStatus, updateReminder,
} from './service.js';

const r = Router();
r.use(requireRole(...reminderRoles));

r.get('/', ah(async (req, res) => res.json(await listReminders(req.user))));
r.get('/options', ah(async (req, res) => res.json(await reminderOptions(req.user))));
r.get('/channels', ah(async (req, res) => res.json(await reminderChannels(req.user))));
r.post('/', ah(async (req, res) => res.status(201).json(await createReminder(req.user, req.body))));
r.put('/:id', ah(async (req, res) => {
  const { reminder, slackNotification } = await updateReminder(req.user, req.params.id, req.body);
  res.json({ ...reminder.toObject(), slackNotification });
}));
r.patch('/:id/status', ah(async (req, res) => res.json(await setReminderStatus(req.user, req.params.id, req.body?.status))));
r.post('/:id/send', ah(async (req, res) => res.json(await sendReminder(req.user, req.params.id))));
r.delete('/:id', ah(async (req, res) => res.json(await deleteReminder(req.user, req.params.id))));

export default r;
