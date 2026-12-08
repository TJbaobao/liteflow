"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const node_crypto_1 = __importDefault(require("node:crypto"));
const organization_js_1 = require("./routes/organization.js");
const app = (0, express_1.default)();
app.use((0, helmet_1.default)());
const allowedOrigins = (process.env.CORS_ORIGIN ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
if (allowedOrigins.length)
    app.use((0, cors_1.default)({ origin: allowedOrigins }));
app.use(express_1.default.json({ limit: '2mb' }));
const apiToken = process.env.API_TOKEN ?? '';
app.use('/api', (req, res, next) => {
    if (!apiToken || req.path === '/health')
        return next();
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : String(req.headers['x-api-token'] ?? '');
    const presented = node_crypto_1.default.createHash('sha256').update(token).digest();
    const expected = node_crypto_1.default.createHash('sha256').update(apiToken).digest();
    if (node_crypto_1.default.timingSafeEqual(presented, expected))
        return next();
    res.status(401).json({ error: 'Unauthorized' });
});
app.use('/api', organization_js_1.organizationRouter);
app.use(express_1.default.static('public'));
app.get('/', (_req, res) => {
    res.sendFile(process.cwd() + '/public/index.html');
});
app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
});
const port = Number(process.env.PORT ?? 3999);
const host = process.env.HOST ?? '0.0.0.0';
app.listen(port, host, () => {
    console.log(`LiteFlow Agent Organizer listening on http://${host}:${port}`);
});
