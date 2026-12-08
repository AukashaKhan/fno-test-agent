// Starts the pretend F&O site + scripted agent, then the website in demo mode.
import { startDemoServer, DEMO_PORT } from './mock-server.js';
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${DEMO_PORT}`;
process.env.DEMO_D365_URL = `http://127.0.0.1:${DEMO_PORT}/`;
startDemoServer();
await import('../server.js');
