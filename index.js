import { config } from './lib/config.js';
import { connectDB } from './lib/db.js';
import { SessionManager } from './lib/sessionManager.js';
import { startWeb } from './lib/web.js';

process.on('unhandledRejection', e => console.error('Unhandled rejection:', e));
process.on('uncaughtException', e => console.error('Uncaught exception:', e));

await connectDB(config.MONGODB_URI);
const manager = new SessionManager();
await manager.restore();
startWeb(manager);
console.log('SHADOWXCHEATZZ multi-account manager is ready.');
