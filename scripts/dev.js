import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const serverDir = path.resolve(rootDir, 'server');

const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';
const npxCmd = isWindows ? 'npx.cmd' : 'npx';

console.log('\x1b[36m%s\x1b[0m', '>> Starting MK JOURNEYS full-stack development environment...');

// Start Express API backend
const apiProcess = spawn('node', ['--watch', 'src/server.js'], {
  cwd: serverDir,
  stdio: 'inherit',
  env: { ...process.env }
});

apiProcess.on('error', (err) => {
  console.error('\x1b[31m%s\x1b[0m', `[API] Failed to start backend server: ${err.message}`);
});

apiProcess.on('exit', (code) => {
  if (code !== 0 && code !== null) {
    console.error('\x1b[31m%s\x1b[0m', `[API] Backend process exited with code ${code}. Check server logs for errors.`);
  }
});

// Start Vite frontend
const viteProcess = spawn(npxCmd, ['vite'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWindows,
  env: { ...process.env }
});

viteProcess.on('error', (err) => {
  console.error('\x1b[31m%s\x1b[0m', `[Vite] Failed to start Vite dev server: ${err.message}`);
});

const cleanup = () => {
  try {
    if (isWindows) {
      if (apiProcess.pid) spawn('taskkill', ['/pid', String(apiProcess.pid), '/f', '/t'], { stdio: 'ignore' });
      if (viteProcess.pid) spawn('taskkill', ['/pid', String(viteProcess.pid), '/f', '/t'], { stdio: 'ignore' });
    } else {
      if (apiProcess.pid) apiProcess.kill('SIGTERM');
      if (viteProcess.pid) viteProcess.kill('SIGTERM');
    }
  } catch {}
};

process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('exit', () => { cleanup(); });
