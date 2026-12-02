// Baja yt-dlp "desempaquetado" (yt-dlp_win.zip: yt-dlp.exe + _internal) a resources/yt-dlp antes
// de armar el instalador. Arranca mucho más rápido que el .exe de un solo archivo, que se
// descomprime solo en cada corrida. La app lo actualiza sola después (canal nightly).
// Uso: node scripts/fetch-yt-dlp.mjs [--force]
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'resources', 'yt-dlp');
const exe = path.join(target, 'yt-dlp.exe');
const URL_ZIP = 'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_win.zip';

if (fs.existsSync(exe) && !process.argv.includes('--force')) {
	console.log('yt-dlp ya está en', target);
	process.exit(0);
}

const response = await fetch(URL_ZIP);
if (!response.ok) throw new Error(`No se pudo bajar yt-dlp: ${response.status}`);
const zip = path.join(os.tmpdir(), `yt-dlp_win-${Date.now()}.zip`);
fs.writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
fs.rmSync(target, {recursive: true, force: true});
fs.mkdirSync(target, {recursive: true});
execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${target}' -Force`], {stdio: 'inherit'});
fs.rmSync(zip, {force: true});
if (!fs.existsSync(exe)) throw new Error('El zip de yt-dlp no traía yt-dlp.exe');
console.log('yt-dlp', execFileSync(exe, ['--version']).toString().trim(), 'listo en', target);
