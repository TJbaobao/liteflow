import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import crypto from 'node:crypto';
import { organizationRouter } from './routes/organization.js';
import { statsRouter } from './routes/stats.js';
import { isResourceUploadPath } from './resourceLibrary.js';

const app = express();
app.use(helmet());

const allowedOrigins = (process.env.CORS_ORIGIN ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
if (allowedOrigins.length) app.use(cors({ origin: allowedOrigins }));

const jsonBody = express.json({ limit: '2mb' });
// 技能文件上传的请求体更大，不经过全局的限制，由对应的路由按自己的上限解析
app.use((req, res, next) => (isResourceUploadPath(req.path) ? next() : jsonBody(req, res, next)));

const apiToken = process.env.API_TOKEN ?? '';
app.use('/api', (req, res, next) => {
  if (!apiToken || req.path === '/health') return next();
  const header = String(req.headers.authorization ?? '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-api-token'] ?? '');
  const presented = crypto.createHash('sha256').update(token).digest();
  const expected = crypto.createHash('sha256').update(apiToken).digest();
  if (crypto.timingSafeEqual(presented, expected)) return next();
  res.status(401).json({ error: 'Unauthorized' });
});

app.use('/api', organizationRouter);
app.use('/api/stats', statsRouter);
app.use(express.static('public'));

app.get('/', (_req, res) => {
  res.sendFile(process.cwd() + '/public/index.html');
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const port = Number(process.env.PORT ?? 3999);
const host = process.env.HOST ?? '0.0.0.0';
app.listen(port, host, () => {
  console.log(`LiteFlow Agent Organizer listening on http://${host}:${port}`);
});
