import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'server');
const distDir = path.join(root, 'dist');
const stageDir = path.join(distDir, 'agent-stage');
const archive = path.join(distDir, 'mayak-agent.tar.gz');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(archive, { force: true });
fs.rmSync(`${archive}.sha256`, { force: true });
fs.mkdirSync(path.join(stageDir, 'server'), { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

const files = fs.readdirSync(serverDir)
  .filter((name) => name.endsWith('.js'))
  .sort();
for (const name of files) {
  fs.copyFileSync(path.join(serverDir, name), path.join(stageDir, 'server', name));
}
fs.copyFileSync(path.join(root, 'package.json'), path.join(stageDir, 'package.json'));

const tar = spawnSync('tar', ['-czf', archive, '-C', stageDir, 'server', 'package.json'], {
  cwd: root,
  encoding: 'utf8',
});
if (tar.error) throw tar.error;
if (tar.status !== 0) {
  throw new Error(`tar завершился с кодом ${tar.status}: ${tar.stderr || ''}`);
}

const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
fs.writeFileSync(`${archive}.sha256`, `${sha256}  mayak-agent.tar.gz\n`, 'utf8');
fs.rmSync(stageDir, { recursive: true, force: true });

const sizeKb = (fs.statSync(archive).size / 1024).toFixed(1);
console.log(`Mayak agent ${packageJson.version}: ${files.length} модулей, ${sizeKb} КБ`);
console.log(`Архив: ${path.relative(root, archive)}`);
console.log(`SHA-256: ${sha256}`);

