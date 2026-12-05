// Servidor central de PelaCord (corre en la máquina de Oracle, detrás de Caddy con HTTPS).
//
// Reemplaza a ZeroTier. Hace tres cosas:
// 1. Malla: cada PelaCord se conecta por WebSocket (wss://.../mesh?key=...) y el servidor reenvía
//    los mensajes (presencia, chat, señales de la llamada, mundo, música...). Habla el mismo
//    protocolo que electron/main.cjs: para la app es un vecino más que no manda presencia.
// 2. Archivos: GET /f/<dueño>/file/<id> le pide el archivo al dueño por su WebSocket; el dueño lo
//    sube en streaming a POST /r/<pedido> y acá se le pasa directo al que lo pidió (con Range).
// 3. TURN: GET /turn da credenciales temporales para coturn, así la voz y el video conectan
//    aunque los dos estén detrás de routers que no se dejan atravesar.
// 4. Música: GET/PUT /music/<id de YouTube> guarda los temas que suben las PCs (ver más abajo).
//
// Todo pide la clave del grupo (PELACORD_KEY). Variables: PELACORD_KEY, TURN_SECRET, TURN_HOST,
// PORT (por defecto 7788, sólo en 127.0.0.1: afuera se entra por Caddy).
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const {pipeline} = require('stream/promises');
const {WebSocketServer, WebSocket} = require('ws');

const PORT = Number(process.env.PORT || 7788);
const KEY = process.env.PELACORD_KEY || '';
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_HOST = process.env.TURN_HOST || '';
const RELAY_ID = `server-${crypto.randomUUID()}`;
const TYPES = new Set(['presence', 'music', 'movie-room', 'world', 'signal', 'messages', 'command', 'leave']);
// Un dispositivo extra de una cuenta (el celular, otra PC) entra como `<cuenta>~<dispositivo>`:
// conserva la identidad de la cuenta sin echar a la sesión que ya estaba.
const PEER_ID = /^[\w-]{1,80}(~[\w-]{1,32})?$/;

/** La cuenta a la que pertenece un peerId (sin el sufijo del dispositivo). */
function accountOf(peerId) {
	return String(peerId).split('~')[0];
}

if (!KEY) {
	console.error('Falta PELACORD_KEY');
	process.exit(1);
}

/** peerId -> socket */
const peers = new Map();
/** socket -> peerId */
const socketIds = new Map();
const seen = new Map();
/** pedido de archivo -> respuesta HTTP que lo espera */
const pending = new Map();

function log(...args) {
	console.log(new Date().toISOString(), ...args);
}

function keyOk(value) {
	const given = Buffer.from(String(value || ''));
	const real = Buffer.from(KEY);
	return given.length === real.length && crypto.timingSafeEqual(given, real);
}

function remember(msgId) {
	const now = Date.now();
	if (seen.has(msgId)) return false;
	seen.set(msgId, now);
	for (const [key, when] of seen) {
		if (seen.size <= 20000 && now - when <= 120000) break;
		seen.delete(key);
	}
	return true;
}

// ---------- Malla ----------

function forward(data, message, source) {
	const target = message.to ? peers.get(message.to) : null;
	if (target) {
		if (target !== source && target.readyState === WebSocket.OPEN) target.send(data);
		return;
	}
	for (const socket of peers.values()) {
		if (socket !== source && socket.readyState === WebSocket.OPEN) socket.send(data);
	}
}

function onMessage(socket, raw) {
	let message;
	try {
		message = JSON.parse(raw.toString());
	} catch {
		return;
	}
	const {from, type, msgId} = message ?? {};
	if (typeof from !== 'string' || !PEER_ID.test(from) || from === RELAY_ID) return;
	if (type === 'hello') {
		const current = socketIds.get(socket);
		if (current) return;
		if (socket.accountId && socket.accountId !== accountOf(from)) {
			socket.close(4003, 'cuenta');
			return;
		}
		socketIds.set(socket, from);
		const previous = peers.get(from);
		peers.set(from, socket);
		if (previous && previous !== socket) previous.terminate();
		log('entró', from, typeof message.name === 'string' ? message.name.slice(0, 40) : '', `(${peers.size} conectados)`);
		return;
	}
	// Un mensaje reenviado conserva a su autor: basta con que la conexión ya se haya presentado.
	if (!socketIds.has(socket)) return;
	if (!TYPES.has(type) || typeof msgId !== 'string' || !remember(msgId)) return;
	forward(raw.toString(), message, socket);
}

function drop(socket) {
	const id = socketIds.get(socket);
	socketIds.delete(socket);
	if (id && peers.get(id) === socket) {
		peers.delete(id);
		log('salió', id, `(${peers.size} conectados)`);
	}
}

// ---------- Archivos ----------

function askOwner(req, res, ownerId, filePath) {
	const owner = peers.get(ownerId);
	if (!owner || owner.readyState !== WebSocket.OPEN) {
		res.writeHead(404).end();
		return;
	}
	const reqId = crypto.randomUUID();
	const timer = setTimeout(() => {
		pending.delete(reqId);
		if (!res.headersSent) res.writeHead(504).end();
	}, 20000);
	pending.set(reqId, {res, timer, upload: null});
	res.on('close', () => {
		const entry = pending.get(reqId);
		if (!entry) return;
		pending.delete(reqId);
		clearTimeout(entry.timer);
		entry.upload?.destroy();
	});
	owner.send(JSON.stringify({
		type: 'file-req', from: RELAY_ID, reqId, path: filePath, method: req.method,
		range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
	}));
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition'];

function receiveUpload(req, res, reqId) {
	const entry = pending.get(reqId);
	if (!entry || entry.res.headersSent) {
		res.writeHead(410).end();
		req.resume();
		return;
	}
	clearTimeout(entry.timer);
	entry.upload = req;
	let headers = {};
	try {
		headers = JSON.parse(String(req.headers['x-file-headers'] || '{}'));
	} catch {
		// sin cabeceras
	}
	const out = {'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'};
	for (const name of PASS_HEADERS) if (typeof headers[name] === 'string') out[name] = headers[name];
	const status = Number(req.headers['x-file-status']) || 502;
	entry.res.writeHead(status, out);
	req.pipe(entry.res);
	req.on('end', () => {
		pending.delete(reqId);
		res.writeHead(204).end();
	});
	req.on('error', () => entry.res.destroy());
	req.on('close', () => {
		if (!req.complete) entry.res.destroy();
	});
}

// ---------- TURN ----------

function turnCredentials() {
	if (!TURN_SECRET || !TURN_HOST) return {iceServers: []};
	const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:pelacord`;
	const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
	return {
		iceServers: [
			{urls: `stun:${TURN_HOST}:3478`},
			{urls: [`turn:${TURN_HOST}:3478?transport=udp`, `turn:${TURN_HOST}:3478?transport=tcp`], username, credential},
		],
	};
}

// ---------- Caché de música ----------
//
// Oracle no puede bajar de YouTube (bloquea las IPs de datacenter), así que la llenan las PCs:
// la primera que pone un tema lo sube (PUT /music/<id>) y de ahí en más todos lo bajan de acá.
// Se guardan como mucho MUSIC_MAX_GB; cuando se pasa, se borran los menos escuchados hace más tiempo.

const MUSIC_DIR = process.env.MUSIC_DIR || '/var/lib/pelacord/music';
const MUSIC_MAX = Number(process.env.MUSIC_MAX_GB || 20) * 1024 ** 3;
const MUSIC_ID = /^[\w-]{11}$/;
const MUSIC_TYPES = new Set(['audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/ogg']);
const uploadsInFlight = new Set();
fs.mkdirSync(MUSIC_DIR, {recursive: true});

function musicPaths(id) {
	return {file: path.join(MUSIC_DIR, `${id}.audio`), meta: path.join(MUSIC_DIR, `${id}.json`)};
}

async function serveMusic(req, res, id) {
	const {file, meta} = musicPaths(id);
	const stat = await fs.promises.stat(file).catch(() => null);
	if (!stat) {
		res.writeHead(404).end();
		return;
	}
	let type = 'audio/mp4';
	try {
		type = JSON.parse(await fs.promises.readFile(meta, 'utf8')).type || type;
	} catch {
		// sin datos: m4a
	}
	const now = new Date();
	fs.promises.utimes(file, now, now).catch(() => {});
	let start = 0;
	let end = stat.size - 1;
	const headers = {'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000, immutable'};
	const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
	if (range && (range[1] || range[2])) {
		if (range[1]) {
			start = Number(range[1]);
			if (range[2]) end = Math.min(Number(range[2]), end);
		} else start = Math.max(0, stat.size - Number(range[2]));
		if (start > end) {
			res.writeHead(416, {'Content-Range': `bytes */${stat.size}`}).end();
			return;
		}
		headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
	}
	headers['Content-Length'] = end - start + 1;
	res.writeHead(range && (range[1] || range[2]) ? 206 : 200, headers);
	if (req.method === 'HEAD') {
		res.end();
		return;
	}
	fs.createReadStream(file, {start, end}).on('error', () => res.destroy()).pipe(res);
}

async function receiveMusic(req, res, id) {
	const {file, meta} = musicPaths(id);
	const type = String(req.headers['content-type'] || '').split(';')[0].trim();
	const size = Number(req.headers['content-length']);
	if (!MUSIC_TYPES.has(type) || !(size > 10000 && size < 40 * 1024 * 1024)) {
		res.writeHead(400).end();
		req.resume();
		return;
	}
	if (uploadsInFlight.has(id) || await fs.promises.stat(file).then(() => true, () => false)) {
		res.writeHead(204).end();
		req.resume();
		return;
	}
	uploadsInFlight.add(id);
	const tmp = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		await pipeline(req, fs.createWriteStream(tmp));
		const stat = await fs.promises.stat(tmp);
		if (stat.size !== size) throw new Error('incompleto');
		await fs.promises.writeFile(meta, JSON.stringify({type}));
		await fs.promises.rename(tmp, file);
		log('tema guardado', id, `${Math.round(size / 1024)} KB`);
		res.writeHead(201).end();
		void trimMusic();
	} catch {
		fs.promises.unlink(tmp).catch(() => {});
		if (!res.headersSent) res.writeHead(400).end();
	} finally {
		uploadsInFlight.delete(id);
	}
}

let trimming = false;
async function trimMusic() {
	if (trimming) return;
	trimming = true;
	try {
		const names = (await fs.promises.readdir(MUSIC_DIR)).filter((name) => name.endsWith('.audio'));
		const files = await Promise.all(names.map(async (name) => {
			const stat = await fs.promises.stat(path.join(MUSIC_DIR, name));
			return {id: name.slice(0, -6), size: stat.size, used: stat.mtimeMs};
		}));
		let total = files.reduce((sum, item) => sum + item.size, 0);
		for (const item of files.sort((a, b) => a.used - b.used)) {
			if (total <= MUSIC_MAX) break;
			const {file, meta} = musicPaths(item.id);
			await fs.promises.unlink(file).catch(() => {});
			await fs.promises.unlink(meta).catch(() => {});
			total -= item.size;
		}
	} finally {
		trimming = false;
	}
}

// ---------- Cuentas ----------
//
// Mail + usuario + contraseña, sin verificar el mail. Para CREAR una cuenta hace falta el código
// de invitación (la clave del grupo); para ENTRAR alcanza con mail o usuario y contraseña, así se
// puede usar la misma cuenta desde cualquier lado. Las contraseñas se guardan con scrypt y las
// sesiones como hash del token. Todo en un JSON chico (es un grupo de amigos).

const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || '/var/lib/pelacord/accounts.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const USERNAME = /^[\p{L}\p{N}_.-]{3,24}$/u;
let accounts = {accounts: [], sessions: {}};
try {
	accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
} catch {
	// primera vez
}

let saving = Promise.resolve();
function saveAccounts() {
	const data = JSON.stringify(accounts);
	saving = saving.then(async () => {
		const tmp = `${ACCOUNTS_FILE}.tmp`;
		await fs.promises.writeFile(tmp, data, {mode: 0o600});
		await fs.promises.rename(tmp, ACCOUNTS_FILE);
	}).catch((error) => log('no se pudieron guardar las cuentas', String(error)));
	return saving;
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const scrypt = (password, salt) => new Promise((resolve, reject) => {
	crypto.scrypt(password, salt, 64, {N: 16384, r: 8, p: 1}, (error, key) => (error ? reject(error) : resolve(key)));
});

function accountFromToken(token) {
	if (typeof token !== 'string' || token.length < 20) return null;
	const id = accounts.sessions[hashToken(token)];
	return id ? accounts.accounts.find((account) => account.id === id) ?? null : null;
}

function tokenOf(req, url) {
	const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''))?.[1];
	return bearer || req.headers['x-pelacord-token'] || url.searchParams.get('token') || '';
}

function publicAccount(account, token) {
	return {id: account.id, email: account.email, username: account.username, color: account.color, ...(token ? {token} : {})};
}

function newSession(account) {
	const token = crypto.randomBytes(32).toString('base64url');
	accounts.sessions[hashToken(token)] = account.id;
	return token;
}

/** Intentos fallidos por IP: 10 cada 10 minutos. */
const failures = new Map();
function tooManyFailures(ip) {
	const now = Date.now();
	const entry = failures.get(ip);
	if (!entry || now - entry.since > 10 * 60 * 1000) return false;
	return entry.count >= 10;
}
function failed(ip) {
	const now = Date.now();
	const entry = failures.get(ip);
	if (!entry || now - entry.since > 10 * 60 * 1000) failures.set(ip, {since: now, count: 1});
	else entry.count += 1;
}

function readJson(req, limit = 16 * 1024) {
	return new Promise((resolve) => {
		let body = '';
		req.setEncoding('utf8');
		req.on('data', (chunk) => {
			body += chunk;
			if (body.length > limit) {
				req.destroy();
				resolve(null);
			}
		});
		req.on('end', () => {
			try {
				resolve(JSON.parse(body));
			} catch {
				resolve(null);
			}
		});
		req.on('error', () => resolve(null));
	});
}

function sendJson(res, status, value) {
	res.writeHead(status, {'content-type': 'application/json; charset=utf-8'}).end(JSON.stringify(value));
}

async function register(req, res, ip) {
	const body = await readJson(req);
	if (!body) return sendJson(res, 400, {error: 'Pedido inválido'});
	if (tooManyFailures(ip)) return sendJson(res, 429, {error: 'Demasiados intentos. Probá en unos minutos.'});
	if (!keyOk(body.invite)) {
		failed(ip);
		return sendJson(res, 403, {error: 'El código de invitación no es correcto'});
	}
	const email = String(body.email || '').trim().toLowerCase();
	const username = String(body.username || '').trim();
	const password = String(body.password || '');
	if (!EMAIL.test(email)) return sendJson(res, 400, {error: 'Ese mail no parece válido'});
	if (!USERNAME.test(username)) return sendJson(res, 400, {error: 'El usuario tiene que tener de 3 a 24 letras, números, punto, guion o guion bajo'});
	if (password.length < 6 || password.length > 200) return sendJson(res, 400, {error: 'La contraseña tiene que tener al menos 6 caracteres'});
	if (accounts.accounts.some((account) => account.email === email)) return sendJson(res, 409, {error: 'Ya hay una cuenta con ese mail'});
	if (accounts.accounts.some((account) => account.username.toLowerCase() === username.toLowerCase())) return sendJson(res, 409, {error: 'Ese usuario ya está tomado'});
	// Quien ya usaba PelaCord se queda con su id: así sus mensajes y su perfil siguen siendo suyos.
	const wanted = typeof body.id === 'string' && UUID.test(body.id) && !accounts.accounts.some((account) => account.id === body.id) ? body.id : null;
	const salt = crypto.randomBytes(16).toString('base64');
	const account = {
		id: wanted ?? crypto.randomUUID(),
		email,
		username,
		color: typeof body.color === 'string' && body.color.length <= 40 ? body.color : `hsl(${crypto.randomInt(360)}, 62%, 48%)`,
		salt,
		hash: (await scrypt(password, salt)).toString('base64'),
		createdAt: Date.now(),
	};
	accounts.accounts.push(account);
	const token = newSession(account);
	await saveAccounts();
	log('cuenta nueva', account.username);
	sendJson(res, 201, publicAccount(account, token));
}

async function login(req, res, ip) {
	const body = await readJson(req);
	if (!body) return sendJson(res, 400, {error: 'Pedido inválido'});
	if (tooManyFailures(ip)) return sendJson(res, 429, {error: 'Demasiados intentos. Probá en unos minutos.'});
	const who = String(body.login || '').trim().toLowerCase();
	const account = accounts.accounts.find((item) => item.email === who || item.username.toLowerCase() === who);
	const hash = await scrypt(String(body.password || ''), account?.salt ?? 'x');
	if (!account || !crypto.timingSafeEqual(hash, Buffer.from(account.hash, 'base64'))) {
		failed(ip);
		return sendJson(res, 401, {error: 'Mail, usuario o contraseña incorrectos'});
	}
	const token = newSession(account);
	await saveAccounts();
	sendJson(res, 200, publicAccount(account, token));
}

// ---------- Fotos de perfil y cosméticos ----------
//
// Cada uno sube su foto, banner, partícula y marco: así se ven aunque esté desconectado y quedan
// iguales en todos lados. Cualquiera las puede VER (son imágenes de perfil); sólo el dueño las cambia.

const ASSETS_DIR = process.env.ASSETS_DIR || '/var/lib/pelacord/assets';
const ASSET_KINDS = new Set(['avatar', 'banner', 'particle', 'deco']);
const ASSET_TYPES = {'image/gif': 'gif', 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg'};
fs.mkdirSync(ASSETS_DIR, {recursive: true});

async function serveAsset(req, res, owner, kind) {
	const dir = path.join(ASSETS_DIR, owner);
	let meta;
	try {
		meta = JSON.parse(await fs.promises.readFile(path.join(dir, `${kind}.json`), 'utf8'));
	} catch {
		res.writeHead(404).end();
		return;
	}
	const file = path.join(dir, `${kind}.${meta.ext}`);
	const stat = await fs.promises.stat(file).catch(() => null);
	if (!stat) {
		res.writeHead(404).end();
		return;
	}
	// La URL lleva ?v=<versión>: con cada cambio cambia, así que se puede guardar en caché para siempre.
	res.writeHead(200, {
		'Content-Type': meta.type,
		'Content-Length': stat.size,
		'Cache-Control': 'public, max-age=31536000, immutable',
		'Access-Control-Allow-Origin': '*',
	});
	if (req.method === 'HEAD') return res.end();
	fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

async function receiveAsset(req, res, owner, kind, account) {
	// Con sesión de cuenta, sólo se puede cambiar lo propio.
	if (account && account.id !== owner) {
		res.writeHead(403).end();
		req.resume();
		return;
	}
	const type = String(req.headers['content-type'] || '').split(';')[0].trim();
	const ext = ASSET_TYPES[type];
	const size = Number(req.headers['content-length']);
	if (!ext || !(size > 0 && size <= 10 * 1024 * 1024)) {
		res.writeHead(400).end();
		req.resume();
		return;
	}
	const dir = path.join(ASSETS_DIR, owner);
	await fs.promises.mkdir(dir, {recursive: true});
	const tmp = path.join(dir, `${kind}.${crypto.randomUUID()}.tmp`);
	const hash = crypto.createHash('sha1');
	try {
		req.on('data', (chunk) => hash.update(chunk));
		await pipeline(req, fs.createWriteStream(tmp));
		for (const name of await fs.promises.readdir(dir)) {
			if (name.startsWith(`${kind}.`) && !name.endsWith('.tmp')) await fs.promises.unlink(path.join(dir, name)).catch(() => {});
		}
		await fs.promises.rename(tmp, path.join(dir, `${kind}.${ext}`));
		const version = hash.digest('hex').slice(0, 12);
		await fs.promises.writeFile(path.join(dir, `${kind}.json`), JSON.stringify({type, ext, version}));
		sendJson(res, 200, {path: `/assets/${owner}/${kind}?v=${version}`});
	} catch {
		fs.promises.unlink(tmp).catch(() => {});
		if (!res.headersSent) res.writeHead(400).end();
	}
}

// ---------- HTTP ----------

const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://localhost');
	if (url.pathname === '/health') {
		res.writeHead(200, {'content-type': 'text/plain'}).end('ok\n');
		return;
	}
	const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
	const asset = /^\/assets\/([\w-]{1,80})\/([a-z]+)$/.exec(url.pathname);
	// Ver una foto de perfil no pide nada (las cargan las <img> de la app).
	if (asset && ASSET_KINDS.has(asset[2]) && (req.method === 'GET' || req.method === 'HEAD')) {
		serveAsset(req, res, asset[1], asset[2]).catch(() => res.destroy());
		return;
	}
	if (url.pathname === '/account/register' && req.method === 'POST') {
		register(req, res, ip).catch(() => sendJson(res, 500, {error: 'Error del servidor'}));
		return;
	}
	if (url.pathname === '/account/login' && req.method === 'POST') {
		login(req, res, ip).catch(() => sendJson(res, 500, {error: 'Error del servidor'}));
		return;
	}
	// Todo lo demás: con la clave del grupo o con la sesión de una cuenta.
	const account = accountFromToken(tokenOf(req, url));
	if (!account && !keyOk(req.headers['x-pelacord-key'] || url.searchParams.get('key'))) {
		res.writeHead(401).end();
		req.resume();
		return;
	}
	if (asset && ASSET_KINDS.has(asset[2]) && req.method === 'PUT') {
		receiveAsset(req, res, asset[1], asset[2], account).catch(() => res.destroy());
		return;
	}
	if (url.pathname === '/account/me' && req.method === 'GET') {
		if (!account) return sendJson(res, 401, {error: 'Sin sesión'});
		return sendJson(res, 200, publicAccount(account));
	}
	// Los ids de las cuentas que existen: la app borra de "Desconectados" a los que ya no están.
	if (url.pathname === '/account/ids' && req.method === 'POST') {
		req.resume();
		return sendJson(res, 200, {ids: accounts.accounts.map((entry) => entry.id)});
	}
	if (url.pathname === '/account/logout' && req.method === 'POST') {
		const token = tokenOf(req, url);
		if (token) delete accounts.sessions[hashToken(token)];
		void saveAccounts();
		return sendJson(res, 200, {ok: true});
	}
	const file = /^\/f\/([\w-]{1,80})(\/file\/[^/]+)$/.exec(url.pathname);
	if (file && (req.method === 'GET' || req.method === 'HEAD')) {
		askOwner(req, res, file[1], file[2]);
		return;
	}
	const upload = /^\/r\/([0-9a-f-]{36})$/.exec(url.pathname);
	if (upload && req.method === 'POST') {
		receiveUpload(req, res, upload[1]);
		return;
	}
	const music = /^\/music\/([\w-]+)$/.exec(url.pathname);
	if (music && MUSIC_ID.test(music[1])) {
		if (req.method === 'GET' || req.method === 'HEAD') {
			serveMusic(req, res, music[1]).catch(() => res.destroy());
			return;
		}
		if (req.method === 'PUT') {
			receiveMusic(req, res, music[1]).catch(() => res.destroy());
			return;
		}
	}
	if (url.pathname === '/turn') {
		res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(turnCredentials()));
		return;
	}
	if (url.pathname === '/status') {
		res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({connected: peers.size}));
		return;
	}
	res.writeHead(404).end();
	req.resume();
});

const wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024});
server.on('upgrade', (req, socket, head) => {
	const url = new URL(req.url, 'http://localhost');
	const account = url.pathname === '/mesh' ? accountFromToken(url.searchParams.get('token')) : null;
	if (url.pathname !== '/mesh' || (!account && !keyOk(url.searchParams.get('key')))) {
		socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => {
		// Entró con una cuenta: sólo puede presentarse como esa cuenta.
		ws.accountId = account?.id ?? null;
		wss.emit('connection', ws);
	});
});

wss.on('connection', (socket) => {
	socket.alive = true;
	socket.on('pong', () => {
		socket.alive = true;
	});
	socket.on('message', (raw) => onMessage(socket, raw));
	socket.on('close', () => drop(socket));
	socket.on('error', () => {});
	socket.send(JSON.stringify({type: 'hello', from: RELAY_ID, name: 'Servidor PelaCord', server: true}));
});

setInterval(() => {
	for (const socket of wss.clients) {
		if (!socket.alive) {
			socket.terminate();
			continue;
		}
		socket.alive = false;
		socket.ping();
	}
}, 15000);

server.listen(PORT, '127.0.0.1', () => log(`servidor PelaCord en 127.0.0.1:${PORT}`));
