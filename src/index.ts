import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { organizationRouter } from './routes/organization.js';

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api', organizationRouter);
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
