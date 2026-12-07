"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const organization_js_1 = require("./routes/organization.js");
const app = (0, express_1.default)();
app.use((0, helmet_1.default)());
app.use((0, cors_1.default)());
app.use(express_1.default.json({ limit: '2mb' }));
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
app.listen(port, () => {
    console.log(`LiteFlow Agent Organizer listening on http://localhost:${port}`);
});
