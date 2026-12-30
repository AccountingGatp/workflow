import { Router } from 'express';
import { Client, ClientProject, ProjectWorkItem } from '../models/index.js';
import { ah } from '../middleware/auth.js';
import { authorizedMasterRequest, masterSnapshot } from '../services/kaarbon-master.js';

const router = Router();
router.get('/v1/master-tasks', ah(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!authorizedMasterRequest(req.get('authorization'), process.env.KAARBON_MASTER_SYNC_TOKEN)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // Only master definitions, never daily submissions, employee history or personal info.
  const clients = await Client.find({ status: { $ne: 'inactive' } }).select('_id name').lean();
  const projects = await ClientProject.find({ client: { $in: clients.map(c => c._id) }, deletedAt: null })
    .select('_id name client deletedAt').lean();
  const items = await ProjectWorkItem.find({ project: { $in: projects.map(p => p._id) }, active: { $ne: false } })
    .select('_id project title category frequency weeklyHours active').sort({ project: 1, title: 1, _id: 1 }).lean();
  return res.json(masterSnapshot(projects, clients, items));
}));
export default router;
