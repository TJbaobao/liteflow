import { Router } from 'express';
import { z } from 'zod';
import { timelinessReport } from '../stats.js';

export const statsRouter = Router();

const timelinessQuery = z.object({
  days: z.coerce.number().int().min(0).max(3650).optional(),
  teamId: z.string().optional()
});

// 需求流转的时效。days 只看最近几天登记的需求（0 或不传表示全部），teamId 只看某个团队的需求
statsRouter.get('/timeliness', (req, res) => {
  const query = timelinessQuery.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: '参数不正确' });
  res.json(timelinessReport({ days: query.data.days ?? 0, teamId: query.data.teamId ?? '' }));
});
