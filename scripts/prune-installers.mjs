// Deja en release/ sólo el instalador de la versión actual. Los viejos ya están publicados en
// GitHub y, si quedan en la PC, el buscador de Windows los muestra y abrirlos instala una versión vieja.
import fs from 'node:fs';
import path from 'node:path';

const {version} = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const dir = 'release';
const current = new Set([`Pelacord Setup ${version}.exe`, `Pelacord Setup ${version}.exe.blockmap`]);
let removed = 0;
for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
	if (!/^Pelacord[ -]Setup[ -].+\.exe(\.blockmap)?$/i.test(name) || current.has(name)) continue;
	fs.rmSync(path.join(dir, name), {force: true});
	removed++;
}
console.log(`prune-installers: ${removed} instaladores viejos borrados (queda ${version}).`);
