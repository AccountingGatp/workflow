import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';

const Links = mongoose.model('PlannerProposalLink', new mongoose.Schema({
  _id: String, offer: mongoose.Schema.Types.Mixed, expiresAt: Date, closedAt: Date,
  selectedId: String, selectedAt: Date,
}, { collection: 'planner_proposal_links', versionKey: false }));

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const token = z.string().regex(/^[\w-]{43}$/);
const id = z.string().regex(/^[a-f0-9-]{1,36}$/i);
const plan = z.object({
  id, name: z.string().min(1).max(80), scope: z.string().min(1).max(800),
  amount: z.number().finite().positive().max(1e9), currency: z.string().regex(/^[A-Z]{3}$/),
  billing: z.enum(['monthly', 'once']), deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  period: z.string().max(80),
});
const offer = z.object({ clientName: z.string().min(1).max(160), reference: z.string().regex(/^[A-F0-9]{8}$/),
  plans: z.array(plan).min(1).max(3).refine((plans) => new Set(plans.map((p) => p.id)).size === plans.length) });
const state = (link) => ({ selectedId: link?.selectedId ?? null, selectedAt: link?.selectedAt ?? null, expiresAt: link?.expiresAt ?? null });
const unavailable = (res) => res.status(404).json({ error: 'This proposal link is unavailable or has expired. Please contact GATP Solutions.' });
const digest = (value) => createHash('sha256').update(value).digest('hex');
function noStore(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
}

export const plannerProposalRoutes = Router();
plannerProposalRoutes.use(noStore, (req, res, next) => {
  const key = process.env.WORKFLOW_PROPOSAL_API_KEY || '';
  if (key.length < 32) return res.status(503).json({ error: 'Proposal integration unavailable' });
  const expected = Buffer.from('Bearer ' + key);
  const supplied = Buffer.from(req.get('Authorization') || '');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

plannerProposalRoutes.post('/publish', async (req, res) => {
  const input = z.object({ tokenHash: hash, offer }).safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: 'Invalid proposal details' });
  const { tokenHash, offer: proposal } = input.data;
  const link = await Links.findOneAndUpdate({ _id: tokenHash },
    { $setOnInsert: { offer: proposal, expiresAt: new Date(Date.now() + 14 * 86400000) } },
    { upsert: true, new: true }).lean();
  if (link.closedAt || link.expiresAt <= new Date()) return res.status(409).json({ error: 'This link is closed or expired' });
  res.json(state(link));
});

plannerProposalRoutes.post('/status', async (req, res) => {
  const input = z.array(hash).max(500).safeParse(req.body?.hashes);
  if (!input.success) return res.status(400).json({ error: 'Invalid proposal references' });
  const selected = await Links.find({ _id: { $in: input.data }, selectedAt: { $ne: null } }).select('_id selectedAt selectedId').lean();
  res.json(selected.map((link) => ({ tokenHash: link._id, selectedAt: link.selectedAt, selectedId: link.selectedId })));
});

plannerProposalRoutes.post('/close', async (req, res) => {
  const input = hash.safeParse(req.body?.tokenHash);
  if (!input.success) return res.status(400).json({ error: 'Invalid proposal reference' });
  let link;
  try {
    link = await Links.findOneAndUpdate({ _id: input.data, selectedAt: null },
      { $set: { closedAt: new Date() } }, { upsert: true, new: true }).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    link = await Links.findById(input.data).lean();
    if (!link?.selectedAt) throw error;
  }
  res.json(state(link));
});

export const publicProposalRoutes = Router();
publicProposalRoutes.use(noStore);
publicProposalRoutes.post('/view', async (req, res) => {
  const input = token.safeParse(req.body?.token);
  if (!input.success) return unavailable(res);
  const link = await Links.findById(digest(input.data)).lean();
  if (!link?.offer || link.closedAt || link.expiresAt <= new Date()) return unavailable(res);
  const plans = link.selectedId ? link.offer.plans.filter((p) => p.id === link.selectedId) : link.offer.plans;
  res.json({ ...link.offer, plans, ...state(link) });
});
publicProposalRoutes.post('/select', async (req, res) => {
  const input = z.object({ token, planId: id }).safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: 'Choose an available plan' });
  const { token: key, planId } = input.data;
  const _id = digest(key);
  const link = await Links.findOneAndUpdate({ _id, 'offer.plans.id': planId, closedAt: null,
    selectedAt: null, expiresAt: { $gt: new Date() },
  }, { $set: { selectedId: planId, selectedAt: new Date() } }, { new: true }).lean();
  if (link) return res.json(state(link));
  const existing = await Links.findById(_id).lean();
  if (!existing?.offer || existing.closedAt || existing.expiresAt <= new Date()) return unavailable(res);
  if (existing.selectedAt) return res.status(409).json({ error: 'A plan has already been confirmed', ...state(existing) });
  res.status(400).json({ error: 'Choose an available plan' });
});
