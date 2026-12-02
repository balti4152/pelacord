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
//
// Todo pide la clave del grupo (PELACORD_KEY). Variables: PELACORD_KEY, TURN_SECRET, TURN_HOST,
// PORT (por defecto 7788, sólo en 127.0.0.1: afuera se entra por Caddy).
const crypto = require('crypto');
const http = require('http');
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
