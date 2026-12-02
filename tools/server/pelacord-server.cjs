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
const PEER_ID = /^[\w-]{1,80}$/;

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

// ---------- HTTP ----------

const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://localhost');
	if (url.pathname === '/health') {
		res.writeHead(200, {'content-type': 'text/plain'}).end('ok\n');
		return;
	}
	if (!keyOk(req.headers['x-pelacord-key'] || url.searchParams.get('key'))) {
		res.writeHead(401).end();
		req.resume();
		return;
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
	if (url.pathname !== '/mesh' || !keyOk(url.searchParams.get('key'))) {
		socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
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
