// Proceso principal de la app de escritorio de Pelacord.
//
// Red:
//   - Se conecta al servidor central de PelaCord (por internet, con la clave del grupo): ahí se
//     encuentran todos, se reenvían los mensajes, pasan los archivos y salen las credenciales TURN
//     para la voz. Ver tools/server/pelacord-server.cjs.
//   - En la misma red local además se descubren por broadcast UDP y se conectan directo.
//   - Abre un servidor WebSocket de señalización (y de archivos) en el puerto PORT.

const {app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, Menu, net, protocol, safeStorage, session, shell, Notification, nativeImage, Tray, webContents} = require('electron');
const path = require('node:path');
const os = require('node:os');
const dgram = require('node:dgram');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {isIPv4} = require('node:net');
const {pipeline} = require('node:stream/promises');
const {spawn} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const {WebSocketServer, WebSocket} = require('ws');
const {startUpdateLoop} = require('./update-loop.cjs');

let autoUpdater = null;
try {
	({autoUpdater} = require('electron-updater'));
} catch {
	autoUpdater = null;
}

const PORT = Number(process.env.PELACORD_PORT || 7788);
const DISCOVERY_PORT = Number(process.env.PELACORD_DISCOVERY_PORT || 7787);
const DEV_URL = process.env.PELACORD_DEV_URL || 'http://localhost:5175';

// WebRTC: sin esto, Chromium esconde las IPs locales con mDNS y los peers no se ven por ZeroTier.
// CalculateNativeWinOcclusion: Windows avisaba "ventana tapada" con un juego en pantalla completa
// y Chromium la trataba como oculta (menos prioridad para la llamada).
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');
// Que la llamada no pierda prioridad cuando la app queda atrás de un juego (como hace Discord).
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Protocolo propio para reproducir videos cacheados temporalmente.
protocol.registerSchemesAsPrivileged([
	{scheme: 'pelacord-media', privileges: {stream: true, bypassCSP: true, supportFetchAPI: true}},
]);

// Codificación por hardware (NVENC / Media Foundation) para no cargar la CPU al compartir.
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-accelerated-video-encode');
app.commandLine.appendSwitch('enable-features', 'AcceleratedVideoEncoder,AcceleratedVideoDecodeLinuxGL');

let mainWindow = null;
let tray = null;

/**
 * Prioridad "por encima de lo normal" para todos los procesos de PelaCord (ventana, audio, GPU,
 * red). Con un juego usando el 100% de la CPU, Windows repartía el tiempo parejo y el audio de la
 * llamada se trababa: la voz se capturaba y mandaba a los tirones (ping de 250 ms y 2 s de buffer
 * del otro lado). Es lo mismo que hace Discord con su motor de voz. Se repite porque Chromium crea
 * procesos nuevos (el de audio arranca recién al entrar a la llamada).
 */
const raisedPids = new Set();
function raiseProcessPriority() {
	if (process.platform !== 'win32') return;
	try {
		for (const metric of app.getAppMetrics()) {
			if (raisedPids.has(metric.pid)) continue;
			try {
				os.setPriority(metric.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
				raisedPids.add(metric.pid);
			} catch {
				// un proceso que ya terminó o sin permiso: se ignora
			}
		}
	} catch {
		// se ignora
	}
}
app.whenReady().then(() => {
	raiseProcessPriority();
	setInterval(raiseProcessPriority, 5000);
});
/** Cerrar la ventana la esconde (como Discord); sólo se sale de verdad desde la bandeja. */
let isQuitting = false;
let myPeerId = null;
let myName = '';
let listenPort = 0;

/** peerId -> socket */
const peers = new Map();
/** socket -> peerId */
const socketIds = new Map();
const sockets = new Map();
const outgoingByAddress = new Map();
const peerPresences = new Map();
/** peerId -> sesión que se despidió (cerró la app). Si vuelve, llega con otra sesión. */
const departedSessions = new Map();
let ownPresence = null;
let manualPeers = [];

function sendHello(socket) {
	if (myPeerId && socket.readyState === WebSocket.OPEN) {
		socket.send(JSON.stringify({type: 'hello', from: myPeerId, name: myName}));
	}
}

function sendToRenderer(channel, payload) {
	if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function peerAddress(socket) {
	return sockets.get(socket)?.address;
}

function presentPeer(id, payload) {
	const address = peerAddress(peers.get(id));
	// Vecino directo (misma red local): sus archivos se bajan directo. Si no, pasan por el
	// servidor: `p-<id>.localhost` es este mismo equipo (Chromium resuelve *.localhost a 127.0.0.1)
	// y handleFileRequest se lo pide al servidor central.
	const files = address && address !== serverAddress()
		? {fileHost: address}
		: {fileHost: `p-${id}.localhost`, filePort: listenPort};
	sendToRenderer('pelacord:presence', {from: id, payload: {...payload, ...files}});
}

function selectPeerSocket(id) {
	const previous = peers.get(id);
	const score = (socket) => {
		const info = sockets.get(socket);
		// Una conexión por una red virtual (ZeroTier, Hamachi) es la peor opción: va última.
		return (inVirtualSubnet(info.localAddress) ? 0 : 2) + (Number(info.outgoing === (myPeerId < id)));
	};
	let best = previous?.readyState === WebSocket.OPEN && socketIds.has(previous) ? previous : null;
	for (const [socket, peerId] of socketIds) {
		if (peerId === id && socket.readyState === WebSocket.OPEN && (!best || score(socket) > score(best))) best = socket;
	}
	if (!best) {
		peers.delete(id);
		return;
	}
	peers.set(id, best);
	if (best !== previous && peerPresences.has(id)) presentPeer(id, peerPresences.get(id).payload);
}

function dropSocket(socket) {
	const id = socketIds.get(socket);
	socketIds.delete(socket);
	sockets.delete(socket);
	if (!id) return;
	selectPeerSocket(id);
}

function attachSocket(socket, connection, outgoing, expectedId) {
	const address = connection?.remoteAddress?.replace(/^::ffff:/, '');
	sockets.set(socket, {address: isIPv4(address) ? address : undefined, localAddress: connection?.localAddress, outgoing, expectedId, alive: true, attachedAt: Date.now()});
	socket.on('pong', () => {
		const info = sockets.get(socket);
		if (info) info.alive = true;
	});
	sendHello(socket);
}

// ---------- Red de seguridad del proceso principal ----------
//
// Un error inesperado acá (por ejemplo, un manejador de HTTP que tira) mostraba la ventana
// "A JavaScript error occurred in the main process" y asustaba al usuario. Se registra y se sigue:
// la app no se cierra y el problema queda en la consola para poder mirarlo.
process.on('uncaughtException', (error) => {
	console.error('[pelacord] excepción no capturada en el proceso principal:', error);
});
process.on('unhandledRejection', (reason) => {
	console.error('[pelacord] promesa rechazada sin manejar en el proceso principal:', reason);
});

// ---------- Interfaces de red (ZeroTier primero) ----------

function localInterfaces() {
	const result = [];
	const interfaces = os.networkInterfaces();
	for (const [name, addresses] of Object.entries(interfaces)) {
		if (!addresses) continue;
		for (const address of addresses) {
			if (address.family !== 'IPv4' || address.internal) continue;
			result.push({
				name,
				address: address.address,
				netmask: address.netmask,
				isZeroTier: /zerotier|^zt/i.test(name),
				isVirtual: VIRTUAL_ADAPTER.test(name),
			});
		}
	}
	return result;
}

/**
 * Redes virtuales (ZeroTier, Hamachi, VPNs, máquinas virtuales). Ya no se usan para nada: todo va
 * por el servidor o por WebRTC con STUN/TURN. Si la llamada o la malla pasaban por una de estas
 * (ZeroTier arranca solo con Windows), el tráfico daba la vuelta por sus servidores de reenvío:
 * "directo" en el cartel, pero 15 s de ping y "Reconectando...".
 */
const VIRTUAL_ADAPTER = /zerotier|^zt|hamachi|radmin|tailscale|wireguard|openvpn|nordlynx|proton|warp|vpn|tap|tun|vethernet|hyper-v|wsl|virtualbox|vmware|docker|loopback/i;

function ipv4ToInt(ip) {
	const parts = String(ip).split('.').map(Number);
	if (parts.length !== 4 || parts.some((part) => !(part >= 0 && part <= 255))) return null;
	return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** ¿La IP cae dentro de la red de alguna de mis placas virtuales? */
function inVirtualSubnet(ip) {
	const value = ipv4ToInt(String(ip || '').replace(/^::ffff:/, ''));
	if (value === null) return false;
	return localInterfaces().some((entry) => {
		if (!entry.isVirtual) return false;
		const base = ipv4ToInt(entry.address);
		const mask = ipv4ToInt(entry.netmask);
		return base !== null && mask !== null && ((value & mask) >>> 0) === ((base & mask) >>> 0);
	});
}

/** Direcciones de las placas de red (IPv4 e IPv6), marcando las virtuales. Para filtrar la llamada. */
function networkSummary() {
	const real = [];
	const virtual = [];
	for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
		for (const address of addresses ?? []) {
			if (address.internal) continue;
			const entry = {address: address.address, netmask: address.netmask, family: address.family === 'IPv6' || address.family === 6 ? 'IPv6' : 'IPv4'};
			(VIRTUAL_ADAPTER.test(name) ? virtual : real).push(entry);
		}
	}
	return {real, virtual};
}

ipcMain.handle('pelacord:networks', () => networkSummary());

function broadcastAddress(ip, netmask) {
	const ipParts = ip.split('.').map(Number);
	const maskParts = netmask.split('.').map(Number);
	return ipParts.map((part, index) => (part & maskParts[index]) | (~maskParts[index] & 255)).join('.');
}

// ---------- Descubrimiento automático (UDP broadcast) ----------

const discoverySenders = new Map();
let discoveryReady = false;

function listenForAnnouncements() {
	const discoverySocket = dgram.createSocket({type: 'udp4', reuseAddr: true});
	discoverySocket.on('error', (error) => console.error('[pelacord] discovery error', error.message));
	discoverySocket.on('message', (buffer, rinfo) => {
		let message;
		try {
			message = JSON.parse(buffer.toString());
		} catch {
			return;
		}
		if (message?.type !== 'announce' || typeof message.id !== 'string' || !message.id || message.id === myPeerId) return;
		if (inVirtualSubnet(rinfo.address)) return;
		connectPeer(rinfo.address, Number(message.port), message.id);
	});
	discoverySocket.bind(DISCOVERY_PORT, () => {
		discoveryReady = true;
		console.log(`[pelacord] descubrimiento escuchando en udp/${DISCOVERY_PORT}`);
		announce();
	});
}

function startDiscovery() {
	if (DISCOVERY_PORT > 0) listenForAnnouncements();
	setInterval(announce, 3000);
	setInterval(() => {
		const now = Date.now();
		for (const [id, presence] of peerPresences) {
			if (now - presence.receivedAt > 30000) peerPresences.delete(id);
		}
		for (const [socket, info] of sockets) {
			// Una conexión recién abierta todavía puede no haber recibido el "hola": se le dan 10 s.
			// Antes se cortaba si justo caía el chequeo entre que abría y que llegaba la presentación.
			const unidentified = !socketIds.has(socket) && now - (info.attachedAt ?? 0) > 10000;
			if (!info.alive || unidentified) {
				socket.terminate();
				continue;
			}
			if (!socketIds.has(socket)) continue;
			if (socket.readyState !== WebSocket.OPEN) continue;
			info.alive = false;
			socket.ping();
		}
	}, 8000);
}

function announce() {
	if (!myPeerId || !listenPort) return;
	for (const {host, port} of manualPeers) connectPeer(host, port);
	if (!discoveryReady) return;
	const payload = Buffer.from(JSON.stringify({type: 'announce', id: myPeerId, name: myName, port: listenPort}));
	// Sólo la red de verdad (la de tu casa): por ZeroTier/Hamachi ya no se busca a nadie.
	const selected = localInterfaces().filter((entry) => !entry.isVirtual && !entry.address.startsWith('169.254.'));
	const active = new Set(selected.map((entry) => entry.address));
	for (const [address, sender] of discoverySenders) {
		if (active.has(address)) continue;
		discoverySenders.delete(address);
		sender.socket.close();
	}
	for (const {address, netmask} of selected) {
		const target = broadcastAddress(address, netmask);
		const existing = discoverySenders.get(address);
		if (existing) {
			if (existing.ready) existing.socket.send(payload, DISCOVERY_PORT, target, () => {});
			continue;
		}
		const sender = {socket: dgram.createSocket('udp4'), ready: false};
		discoverySenders.set(address, sender);
		sender.socket.on('error', () => {
			if (discoverySenders.get(address) !== sender) return;
			discoverySenders.delete(address);
			sender.socket.close();
		});
		sender.socket.bind(0, address, () => {
			sender.socket.setBroadcast(true);
			sender.ready = true;
			sender.socket.send(payload, DISCOVERY_PORT, target, () => {});
		});
	}
}

// ---------- Señalización (WebSocket) ----------

/**
 * Ids de mensajes ya vistos.
 *
 * La malla REENVÍA: un mensaje dirigido puede llegar dos veces (directo y por un tercero que lo
 * retransmitió). Sin esto, el mismo comando se aplicaba DOS veces — a la Jam le duplicaba la cola
 * (agregabas 12 canciones y quedaban 24) — y las señales de la llamada llegaban repetidas, que es
 * lo que rompía el WebRTC ("Called in wrong state: stable").
 *
 * Con 2 personas no pasaba: no había un tercero que reenviara. Apareció al ser 3.
 */
const seenMessages = new Map();

function rememberMessage(msgId) {
	const now = Date.now();
	if (seenMessages.has(msgId)) return false;
	seenMessages.set(msgId, now);
	for (const [key, when] of seenMessages) {
		if (seenMessages.size <= 10000 && now - when <= 120000) break;
		seenMessages.delete(key);
	}
	return true;
}

function broadcast(message, exceptPeer) {
	if (!message.msgId) {
		message.msgId = crypto.randomUUID();
		rememberMessage(message.msgId);
	}
	const data = JSON.stringify(message);
	const target = peers.get(message.to);
	if (target?.readyState === WebSocket.OPEN && socketIds.get(target) !== exceptPeer) {
		target.send(data);
		return;
	}
	for (const [id, socket] of peers) {
		if (id === exceptPeer) continue;
		if (socket.readyState === WebSocket.OPEN) socket.send(data);
	}
}

function handleMessage(socket, raw) {
	let message;
	try {
		message = JSON.parse(raw.toString());
	} catch {
		return;
	}
	const {from, to, type, payload, msgId} = message ?? {};
	if (typeof from !== 'string' || !from || from === myPeerId) return;
	const info = sockets.get(socket);
	if (!info) return;
	// Sólo la presentación vincula una conexión a su vecino. Un paquete reenviado conserva su autor.
	if (type === 'hello' || (!socketIds.has(socket) && type === 'presence' && from === info.expectedId)) {
		const current = socketIds.get(socket);
		if ((current && current !== from) || (info.expectedId && info.expectedId !== from)) return;
		if (!current) {
			socketIds.set(socket, from);
			selectPeerSocket(from);
			if (ownPresence && myPeerId) socket.send(JSON.stringify(ownPresence));
		}
		if (type === 'hello') return;
	}
	const neighbor = socketIds.get(socket);
	if (!neighbor || !['presence', 'music', 'movie-room', 'world', 'signal', 'messages', 'command', 'leave'].includes(type)) return;
	if (typeof msgId !== 'string' || !rememberMessage(msgId)) return;
	if (type === 'leave') {
		// Cerró la app: se lo saca YA de la llamada y de la lista (antes se esperaba a que su
		// presencia venciera, ~15 s con su cuadrito "conectando" en la llamada).
		const session = payload?.session;
		const previous = peerPresences.get(from);
		// Una despedida vieja (de una sesión anterior) no puede echar a alguien que volvió a entrar.
		if (!previous || session === undefined || previous.payload.session === session) {
			peerPresences.delete(from);
			// Una presencia de esa misma sesión que todavía venía en camino no lo puede "revivir".
			if (session !== undefined) departedSessions.set(from, session);
			sendToRenderer('pelacord:peer-left', {id: from});
		}
	} else if (type === 'presence') {
		if (payload?.id !== from) return;
		if (departedSessions.has(from)) {
			if (departedSessions.get(from) === payload.session) return;
			departedSessions.delete(from);
		}
		const previous = peerPresences.get(from);
		if (previous && ((previous.payload.session ?? 0) > (payload.session ?? 0) ||
			(previous.payload.session === payload.session && (previous.payload.seq ?? -1) >= (payload.seq ?? 0)))) return;
		peerPresences.set(from, {payload, receivedAt: Date.now()});
		presentPeer(from, payload);
	} else if (!to || to === myPeerId) {
		sendToRenderer(`pelacord:${type}`, {from, payload});
	}
	if (to !== myPeerId) broadcast(message, neighbor);
}

function createSignallingServer(port) {
	const server = http.createServer(handleFileRequest);
	const wss = new WebSocketServer({server});
	wss.on('error', () => {}); // The listener reports bind failures through the HTTP server.
	wss.on('connection', (socket, request) => {
		// Alguien con una versión vieja que entra por ZeroTier/Hamachi: se corta, va por el servidor.
		if (inVirtualSubnet(request.socket.remoteAddress)) {
			socket.terminate();
			return;
		}
		attachSocket(socket, request.socket, false);
		socket.on('message', (raw) => handleMessage(socket, raw));
		socket.on('close', () => dropSocket(socket));
		socket.on('error', () => {});
	});
	return server.listen(port, '0.0.0.0');
}

function onListening(wss) {
	listenPort = wss.address().port;
	console.log(`[pelacord] señalización escuchando en tcp/${listenPort}`);
	announce();
}

function startServer() {
	let wss = createSignallingServer(PORT);
	wss.on('listening', () => onListening(wss));
	wss.on('error', (error) => {
		if (error.code === 'EADDRINUSE') {
			console.warn(`[pelacord] tcp/${PORT} ocupado; usando un puerto libre`);
			wss = createSignallingServer(0);
			wss.on('listening', () => onListening(wss));
			wss.on('error', (fallbackError) => console.error('[pelacord] signalling error', fallbackError.message));
			return;
		}
		console.error('[pelacord] signalling error', error.message);
	});
}

// ---------- Servidor central ----------

const DEFAULT_SERVER_URL = 'https://137-131-148-28.sslip.io';
// Clave del grupo incluida en el instalador (decisión del dueño: es para él y unos amigos). Así se conecta
// sola, sin pegar nada. Vive en electron/server-key.json, que NO se sube a git (el repo es público):
// se empaqueta en el instalador. Sin ese archivo, la clave se pega en Ajustes > Servidor.
function loadBundledServerKey() {
	try {
		return String(JSON.parse(fs.readFileSync(path.join(__dirname, 'server-key.json'), 'utf8')).key || '');
	} catch {
		return '';
	}
}
const DEFAULT_SERVER_KEY = loadBundledServerKey();
/** key: clave del grupo (vieja forma de entrar). token/account: la sesión de la cuenta. */
let serverConfig = {url: DEFAULT_SERVER_URL, key: DEFAULT_SERVER_KEY, token: '', account: null};
let serverSocket = null;
let serverRetry = null;
let serverDelay = 2000;
let serverError = '';

function serverConfigPath() {
	return path.join(app.getPath('userData'), 'server.json');
}

function loadServerConfig() {
	try {
		const saved = JSON.parse(fs.readFileSync(serverConfigPath(), 'utf8'));
		serverConfig = {
			url: typeof saved.url === 'string' && saved.url ? saved.url : DEFAULT_SERVER_URL,
			key: typeof saved.key === 'string' && saved.key ? saved.key : DEFAULT_SERVER_KEY,
			token: typeof saved.token === 'string' ? saved.token : '',
			account: saved.account && typeof saved.account.id === 'string' ? saved.account : null,
		};
	} catch {
		// sin configuración guardada
	}
}

function saveServerConfig() {
	fs.writeFileSync(serverConfigPath(), JSON.stringify(serverConfig));
}

/** ¿Hay con qué entrar al servidor? (sesión de cuenta o clave del grupo) */
function serverAuthed() {
	return Boolean(serverConfig.token || serverConfig.key);
}

function serverAddress() {
	return serverSocket ? sockets.get(serverSocket)?.address : undefined;
}

function serverConnected() {
	return Boolean(serverSocket && serverSocket.readyState === WebSocket.OPEN && socketIds.has(serverSocket));
}

function connectServer() {
	if (serverRetry) {
		clearTimeout(serverRetry);
		serverRetry = null;
	}
	if (!myPeerId || !serverAuthed() || !serverConfig.url) return;
	if (serverSocket && (serverSocket.readyState === WebSocket.OPEN || serverSocket.readyState === WebSocket.CONNECTING)) return;
	let target;
	try {
		target = new URL('/mesh', serverConfig.url);
	} catch {
		serverError = 'Dirección de servidor inválida';
		return;
	}
	target.protocol = target.protocol === 'http:' ? 'ws:' : 'wss:';
	if (serverConfig.token) target.searchParams.set('token', serverConfig.token);
	else target.searchParams.set('key', serverConfig.key);
	const socket = new WebSocket(target.toString(), {handshakeTimeout: 10000});
	serverSocket = socket;
	socket.on('open', () => {
		serverDelay = 2000;
		serverError = '';
		console.log('[pelacord] conectado al servidor', serverConfig.url);
		attachSocket(socket, socket._socket, true);
	});
	socket.on('unexpected-response', (_request, response) => {
		serverError = response.statusCode === 401 ? 'Clave incorrecta' : `El servidor respondió ${response.statusCode}`;
		socket.terminate();
	});
	socket.on('message', (raw) => {
		let message = null;
		try {
			message = JSON.parse(raw.toString());
		} catch {
			return;
		}
		if (message?.type === 'file-req') {
			void sendFileToServer(message);
			return;
		}
		handleMessage(socket, raw);
	});
	socket.on('close', () => {
		dropSocket(socket);
		if (serverSocket !== socket) return;
		serverSocket = null;
		if (!serverError) serverError = 'Sin conexión con el servidor';
		serverRetry = setTimeout(connectServer, serverDelay);
		serverDelay = Math.min(serverDelay * 2, 30000);
	});
	socket.on('error', (error) => {
		if (!serverError) serverError = error.code === 'ENOTFOUND' ? 'No se encuentra el servidor' : 'No se pudo conectar al servidor';
	});
}

function reconnectServer() {
	const previous = serverSocket;
	serverSocket = null;
	serverDelay = 2000;
	serverError = '';
	previous?.terminate();
	connectServer();
}

/** Conexiones al servidor reutilizables: abrir una nueva (TLS) costaba ~200 ms por pedido. */
const serverAgents = {
	'https:': new https.Agent({keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16}),
	'http:': new http.Agent({keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16}),
};

function serverRequest(pathname, options = {}) {
	const target = new URL(pathname, serverConfig.url);
	const client = target.protocol === 'http:' ? http : https;
	const auth = serverConfig.token ? {Authorization: `Bearer ${serverConfig.token}`} : {'x-pelacord-key': serverConfig.key};
	return client.request(target, {agent: serverAgents[target.protocol], ...options, headers: {...options.headers, ...auth}});
}

// ---------- Cuentas ----------

function accountCall(pathname, body) {
	return new Promise((resolve) => {
		const data = JSON.stringify(body ?? {});
		const request = serverRequest(pathname, {method: 'POST', timeout: 15000, headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)}});
		request.on('response', (response) => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', (chunk) => { text += chunk; });
			response.on('end', () => {
				let value = {};
				try {
					value = JSON.parse(text);
				} catch {
					// respuesta vacía
				}
				resolve({status: response.statusCode, value});
			});
		});
		request.on('timeout', () => request.destroy(new Error('timeout')));
		request.on('error', () => resolve({status: 0, value: {error: 'No se pudo conectar con el servidor'}}));
		request.end(data);
	});
}

async function startSession(pathname, body) {
	const {status, value} = await accountCall(pathname, body);
	if ((status !== 200 && status !== 201) || typeof value.token !== 'string') {
		return {ok: false, error: value.error || `El servidor respondió ${status}`};
	}
	const {token, ...account} = value;
	serverConfig = {...serverConfig, token, account};
	saveServerConfig();
	iceCache = null;
	reconnectServer();
	return {ok: true, account};
}

ipcMain.handle('pelacord:account', () => ({account: serverConfig.account, hasKey: Boolean(serverConfig.key)}));

ipcMain.handle('pelacord:account-register', (_event, value) => startSession('/account/register', {
	// Si esta PC ya tenía la clave del grupo, sirve como código de invitación.
	invite: String(value?.invite || '').trim() || serverConfig.key,
	email: value?.email, username: value?.username, password: value?.password, id: value?.id, color: value?.color,
}));

ipcMain.handle('pelacord:account-login', (_event, value) => startSession('/account/login', {login: value?.login, password: value?.password}));

/** Ids de las cuentas que existen en el servidor (null si no se pudo preguntar). */
ipcMain.handle('pelacord:account-ids', async () => {
	const {status, value} = await accountCall('/account/ids', {});
	return status === 200 && Array.isArray(value.ids) ? value.ids.filter((id) => typeof id === 'string') : null;
});

ipcMain.handle('pelacord:account-logout', async () => {
	if (serverConfig.token) await accountCall('/account/logout', {});
	serverConfig = {...serverConfig, token: '', account: null};
	saveServerConfig();
	reconnectServer();
	return {ok: true};
});

/** El servidor pide un archivo mío para otro: se lee del servidor local y se le sube en streaming. */
async function sendFileToServer(message) {
	const {reqId, path: filePath, range, method} = message;
	if (typeof reqId !== 'string' || !/^[0-9a-f-]{36}$/.test(reqId) || typeof filePath !== 'string' || !/^\/file\/[^/]+$/.test(filePath)) return;
	const local = http.request({host: '127.0.0.1', port: listenPort, path: filePath, method: method === 'HEAD' ? 'HEAD' : 'GET', headers: range ? {Range: String(range)} : {}});
	local.on('error', () => {});
	local.on('response', (response) => {
		const headers = {};
		for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
			if (response.headers[name]) headers[name] = String(response.headers[name]);
		}
		const upload = serverRequest(`/r/${reqId}`, {
			method: 'POST',
			headers: {'x-file-status': String(response.statusCode), 'x-file-headers': JSON.stringify(headers), 'content-type': 'application/octet-stream'},
		});
		upload.on('error', () => response.destroy());
		upload.on('response', (reply) => reply.resume());
		response.pipe(upload);
	});
	local.end();
}

/** Un archivo de otro (pedido a p-<id>.localhost): se trae por el servidor central. */
function proxyPeerFile(peerId, req, res) {
	const pathname = new URL(req.url, 'http://localhost').pathname;
	if (!serverAuthed() || !/^\/file\/[^/]+$/.test(pathname)) {
		res.writeHead(404).end();
		return;
	}
	const upstream = serverRequest(`/f/${encodeURIComponent(peerId)}${pathname}`, {
		method: req.method === 'HEAD' ? 'HEAD' : 'GET',
		headers: req.headers.range ? {Range: req.headers.range} : {},
	});
	upstream.on('response', (response) => {
		const headers = {};
		for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
			if (response.headers[name]) headers[name] = response.headers[name];
		}
		res.writeHead(response.statusCode || 502, headers);
		response.pipe(res);
	});
	upstream.on('error', () => {
		if (!res.headersSent) res.writeHead(502);
		res.end();
	});
	res.on('close', () => upstream.destroy());
	upstream.end();
}

let iceCache = null;
/** STUN/TURN para la voz y el video: credenciales temporales del servidor (vencen en un día). */
async function iceServers() {
	const fallback = [{urls: 'stun:stun.l.google.com:19302'}];
	if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
	if (!serverAuthed()) return fallback;
	try {
		const body = await new Promise((resolve, reject) => {
			const request = serverRequest('/turn', {method: 'GET', timeout: 5000});
			request.on('response', (response) => {
				let data = '';
				response.setEncoding('utf8');
				response.on('data', (chunk) => { data += chunk; });
				response.on('end', () => (response.statusCode === 200 ? resolve(data) : reject(new Error(String(response.statusCode)))));
			});
			request.on('timeout', () => request.destroy(new Error('timeout')));
			request.on('error', reject);
			request.end();
		});
		const servers = JSON.parse(body).iceServers;
		if (!Array.isArray(servers) || servers.length === 0) return fallback;
		iceCache = {servers: [...servers, ...fallback], until: Date.now() + 6 * 3600 * 1000};
		return iceCache.servers;
	} catch {
		return fallback;
	}
}

ipcMain.handle('pelacord:ice-servers', () => iceServers());

function connectPeer(host, port, peerId) {
	if (!isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535) return;
	const endpoint = `${host}:${port}`;
	if (outgoingByAddress.has(endpoint)) return;
	const socket = new WebSocket(`ws://${endpoint}`, {handshakeTimeout: 5000});
	outgoingByAddress.set(endpoint, socket);
	socket.on('open', () => {
		attachSocket(socket, socket._socket, true, peerId);
	});
	socket.on('message', (raw) => handleMessage(socket, raw));
	socket.on('close', () => {
		outgoingByAddress.delete(endpoint);
		dropSocket(socket);
	});
	socket.on('error', () => {});
}

// ---------- Ventana ----------

/** Ruta del ícono de la app: en la instalada va a resources, en dev al repo. */
function appIconPath() {
	const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'icon.ico') : null;
	if (packaged && fs.existsSync(packaged)) return packaged;
	const dev = path.join(__dirname, '..', 'build', 'icon.ico');
	if (fs.existsSync(dev)) return dev;
	const png = path.join(__dirname, '..', 'build', 'icons', '32x32.png');
	return fs.existsSync(png) ? png : null;
}

/**
 * Después de una actualización, Windows a veces sigue mostrando el ícono viejo guardado en su caché
 * (el de Electron por defecto). La primera vez que arranca cada versión nueva se le pide que refresque
 * los íconos (una sola vez, en segundo plano).
 */
function refreshIconCacheOnUpdate() {
	if (process.platform !== 'win32' || !app.isPackaged) return;
	try {
		const marker = path.join(app.getPath('userData'), 'icon-version.txt');
		const seen = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : '';
		if (seen === app.getVersion()) return;
		fs.writeFileSync(marker, app.getVersion());
		const tool = path.join(process.env.WINDIR || 'C:\Windows', 'System32', 'ie4uinit.exe');
		if (fs.existsSync(tool)) spawn(tool, ['-show'], {windowsHide: true, detached: true, stdio: 'ignore'}).unref();
	} catch (error) {
		console.error('[pelacord] refresh icon cache', String(error));
	}
}

function createWindow() {
	refreshIconCacheOnUpdate();
	const iconPath = appIconPath();
	// Si arrancó con la PC (--hidden), se abre directo en la bandeja sin molestar.
	const startHidden = process.argv.includes('--hidden');
	mainWindow = new BrowserWindow({
		width: 1280,
		height: 800,
		minWidth: 940,
		show: !startHidden,
		backgroundColor: '#0b0912',
		autoHideMenuBar: true,
		// Sin barra de título: los botones de minimizar/maximizar/cerrar los dibuja la app
		// (WindowControls.tsx), así combinan con el fondo animado. Los nativos de Windows se
		// pintaban con un color sólido que quedaba como un parche arriba a la derecha.
		titleBarStyle: 'hidden',
		icon: iconPath ?? undefined,
		webPreferences: {
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			autoplayPolicy: 'no-user-gesture-required',
			// El reproductor de películas usa <webview>: es la única forma de controlar el video de
			// otro origen (leer su tiempo, mandarle play/pausa/seek) y de taparle los clics.
			webviewTag: true,
			// La llamada tiene que seguir a full con la ventana minimizada o tapada por un juego.
			// Sin esto Chromium "manda al fondo" a la ventana: le baja la prioridad al proceso donde
			// corre WebRTC y, con un juego al 100% de CPU, la voz llegaba con 2 s de demora.
			backgroundThrottling: false,
		},
	});
	/**
	 * Reglas para el <webview> del reproductor de películas.
	 *
	 * Los embeds de películas abren publicidad al hacer clic y a veces al arrancar. Acá se cierra
	 * esa puerta: sin ventanas nuevas, sin navegar afuera, sin Node, y con nuestro puente cargado
	 * (que además deja el video sin clics).
	 */
	mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
		delete webPreferences.preloadURL;
		webPreferences.nodeIntegration = false;
		webPreferences.contextIsolation = true;
		webPreferences.preload = path.join(__dirname, 'movie-preload.cjs');
		if (!/^https:\/\/([a-z0-9-]+\.)?cinesrc\.st\//i.test(String(params.src || ''))) event.preventDefault();
	});
	// Nada de ventanas emergentes desde el reproductor (ni desde nadie que no sea la app).
	app.on('web-contents-created', (_event, contents) => {
		if (contents.getType() !== 'webview') return;
		contents.setWindowOpenHandler(() => ({action: 'deny'}));
		contents.on('will-navigate', (event, url) => {
			if (!/^https:\/\/([a-z0-9-]+\.)?cinesrc\.st\//i.test(url)) event.preventDefault();
		});
	});
	mainWindow.webContents.setWindowOpenHandler(({url}) => {
		void shell.openExternal(url);
		return {action: 'deny'};
	});
	// Cerrar (la X) esconde la ventana: la app sigue viva en la bandeja.
	// Si la bandeja no existe, cerrar cierra DE VERDAD (nunca dejar al usuario encerrado).
	const sendWindowState = () => sendToRenderer('pelacord:window-state', {maximized: mainWindow.isMaximized()});
	mainWindow.on('maximize', sendWindowState);
	mainWindow.on('unmaximize', sendWindowState);
	mainWindow.on('close', (event) => {
		if (isQuitting || !tray) return;
		event.preventDefault();
		mainWindow.hide();
	});
	if (process.env.PELACORD_DEV_URL || !app.isPackaged) {
		void mainWindow.loadURL(DEV_URL);
	} else {
		void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
	}
}

function showWindow() {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

/** Registra (o saca) el arranque automático con Windows, abierto en la bandeja. */
function setLoginItem(enabled) {
	if (!app.isPackaged) return;
	try {
		app.setLoginItemSettings({openAtLogin: Boolean(enabled), args: ['--hidden']});
	} catch (error) {
		console.error('[pelacord] login item error', String(error));
	}
}

function loginItemEnabled() {
	if (!app.isPackaged) return false;
	try {
		return app.getLoginItemSettings().openAtLogin;
	} catch {
		return false;
	}
}

function createTray() {
	const iconPath = appIconPath();
	if (!iconPath) {
		console.warn('[pelacord] sin ícono: no se crea la bandeja (cerrar cerrará la app)');
		return;
	}
	try {
		tray = new Tray(iconPath);
		tray.setToolTip('Pelacord');
		const refresh = () => {
			tray.setContextMenu(
				Menu.buildFromTemplate([
					{label: 'Abrir Pelacord', click: () => showWindow()},
					{type: 'separator'},
					{
						label: 'Abrir al prender la PC',
						type: 'checkbox',
						checked: loginItemEnabled(),
						click: (item) => {
							setLoginItem(item.checked);
							refresh();
						},
					},
					{type: 'separator'},
					{
						label: 'Salir',
						click: () => {
							isQuitting = true;
							app.quit();
						},
					},
				]),
			);
		};
		refresh();
		// Click en el ícono (o doble click) trae la ventana al frente.
		tray.on('click', () => showWindow());
	} catch (error) {
		console.error('[pelacord] tray error', String(error));
	}
}

// ---------- Puente con la interfaz ----------

ipcMain.on('pelacord:hello', (_event, identity) => {
	if (identity && typeof identity.id === 'string') {
		const changed = myPeerId !== null && myPeerId !== identity.id;
		myPeerId = identity.id;
		myName = identity.name || '';
		for (const socket of sockets.keys()) sendHello(socket);
		announce();
		// Cambió de id (entró con una cuenta): el servidor ya lo conocía con el viejo.
		if (changed) reconnectServer();
		else connectServer();
	}
});

ipcMain.on('pelacord:presence', (_event, payload) => {
	if (!myPeerId || !payload) return;
	ownPresence = {type: 'presence', from: myPeerId, payload: {...payload, fileHost: localAddress(), filePort: listenPort}};
	broadcast(ownPresence);
});

ipcMain.on('pelacord:signal', (_event, message) => {	if (!myPeerId || !message) return;
	broadcast({type: 'signal', from: myPeerId, to: message.to, payload: message.payload});
});

/** Manda un comando a un peer puntual (por ejemplo: moverlo a otro canal de voz). */
ipcMain.on('pelacord:command', (_event, message) => {
	if (!myPeerId || !message || !message.to) return;
	broadcast({type: 'command', from: myPeerId, to: message.to, payload: message.payload});
});

/** Difunde el estado de la Jam a todos los de la malla. */
ipcMain.on('pelacord:music', (_event, payload) => {
	if (!myPeerId) return;
	broadcast({type: 'music', from: myPeerId, payload});
});

/** Difunde el estado de mi sala de Pelaflix (película, minuto y si está pausada). */
/** Mundo 3D: posición, look, gestos y juegos de mesa (difundido, o dirigido con `to`). */
ipcMain.on('pelacord:world', (_event, message) => {
	if (!myPeerId || !message || !message.payload) return;
	broadcast({type: 'world', from: myPeerId, to: message.to, payload: message.payload});
});

ipcMain.on('pelacord:movie-room', (_event, payload) => {
	if (!myPeerId) return;
	broadcast({type: 'movie-room', from: myPeerId, payload});
});

/** Manda el log de mensajes: dirigido a un peer (reconciliación) o difundido (mensaje nuevo). */ipcMain.on('pelacord:messages', (_event, message) => {
	if (!myPeerId || !message || !message.payload) return;
	broadcast({type: 'messages', from: myPeerId, to: message.to, payload: message.payload});
});

ipcMain.handle('pelacord:peers', () => [...peers.keys()]);

function parsePeerAddresses(input) {
	return [...new Set(String(input || '').split(/[\s,]+/).filter(Boolean))].map((value) => {
		const [host, rawPort, extra] = value.split(':');
		const port = rawPort === undefined ? PORT : Number(rawPort);
		if (extra !== undefined || !isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`Dirección inválida: ${value}`);
		}
		return {host, port};
	});
}

function peerSettingsPath() {
	return path.join(app.getPath('userData'), 'network-peers.txt');
}

ipcMain.handle('pelacord:network-info', () => ({
	addresses: localInterfaces().map((entry) => `${entry.address}:${listenPort}`),
	manual: manualPeers.map(({host, port}) => `${host}:${port}`).join('\n'),
	connected: peerPresences.size,
	server: {url: serverConfig.url, hasKey: serverAuthed(), connected: serverConnected(), error: serverConnected() ? '' : serverError},
}));

ipcMain.handle('pelacord:set-server', (_event, value) => {
	const url = String(value?.url || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '');
	const key = typeof value?.key === 'string' ? value.key.trim() : serverConfig.key;
	try {
		if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('protocolo');
	} catch {
		return {ok: false, error: 'La dirección tiene que empezar con https://'};
	}
	serverConfig = {...serverConfig, url, key};
	iceCache = null;
	try {
		fs.writeFileSync(serverConfigPath(), JSON.stringify(serverConfig));
	} catch (error) {
		return {ok: false, error: error.message};
	}
	reconnectServer();
	return {ok: true};
});

ipcMain.handle('pelacord:set-network-peers', (_event, value) => {
	try {
		const next = parsePeerAddresses(value);
		fs.writeFileSync(peerSettingsPath(), next.map(({host, port}) => `${host}:${port}`).join('\n'));
		manualPeers = next;
		announce();
		return {ok: true};
	} catch (error) {
		return {ok: false, error: error.message};
	}
});

// ---------- yt-dlp (bajar el audio de un link, para el reproductor de música) ----------

/**
 * Ruta del binario: empaquetado vive en resources, en desarrollo en la carpeta del proyecto.
 * Se prefiere la versión "desempaquetada" (carpeta yt-dlp/ con _internal): la de un solo .exe se
 * descomprime sola en cada corrida y tardaba ~1,5 s en arrancar, contra ~0,6 s de esta.
 */
function ytDlpPath() {
	const roots = [process.resourcesPath, path.join(__dirname, '..', 'resources')].filter(Boolean);
	for (const root of roots) {
		for (const candidate of [path.join(root, 'yt-dlp', 'yt-dlp.exe'), path.join(root, 'yt-dlp.exe')]) {
			if (fs.existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/** Procesos de yt-dlp vivos. Sin esto quedan huérfanos cuando se cierra o reinicia la app. */
const ytDlpChildren = new Set();
/** La búsqueda en curso: si llega otra, se mata la anterior (si no, se apilan procesos). */
let currentSearch = null;

/** Mata un proceso y TODA su descendencia (yt-dlp puede lanzar ffmpeg). */
function killTree(child) {
	if (!child || !child.pid) return;
	try {
		if (process.platform === 'win32') {
			// En Windows child.kill() no mata a los hijos: taskkill /T se lleva el árbol entero.
			spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {windowsHide: true});
		} else {
			child.kill('SIGKILL');
		}
	} catch {
		// se ignora
	}
}

function killAllYtDlp() {
	for (const child of ytDlpChildren) killTree(child);
	ytDlpChildren.clear();
	currentSearch = null;
}

// Al cerrar la app no puede quedar ningún yt-dlp corriendo.
app.on('will-quit', killAllYtDlp);

/** Corre yt-dlp y devuelve la salida. `onSpawn` recibe el proceso por si hay que matarlo después. */
function runYtDlp(args, timeoutMs = 60000, onSpawn) {
	return new Promise((resolve) => {
		const bin = ytDlpPath();
		if (!bin) {
			resolve({ok: false, error: 'yt-dlp no está disponible'});
			return;
		}
		// OJO: antes se le pasaba "--js-runtimes node:<Electron>" para resolver el reproductor web de
		// YouTube. Desde fines de 2026 YouTube rechaza con 403 TODOS los links que salen por ese camino
		// (probado: 4 de 4 temas), y la música tardaba en fallar, reintentaba y muchas veces no sonaba.
		// Sin runtime, yt-dlp usa los clientes que no necesitan JavaScript y los links andan (4 de 4).
		const child = spawn(bin, args, {
			windowsHide: true,
			env: {...process.env, ELECTRON_RUN_AS_NODE: '1'},
		});
		ytDlpChildren.add(child);
		if (onSpawn) onSpawn(child);
		let out = '';
		let err = '';
		let finished = false;
		const finish = (result) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			ytDlpChildren.delete(child);
			resolve(result);
		};
		const timer = setTimeout(() => {
			killTree(child);
			finish({ok: false, error: 'tardó demasiado'});
		}, timeoutMs);
		child.stdout.on('data', (chunk) => {
			out += chunk.toString();
		});
		child.stderr.on('data', (chunk) => {
			err += chunk.toString();
		});
		child.on('error', (error) => finish({ok: false, error: String(error)}));
		child.on('close', (code) => {
			finish(code === 0 ? {ok: true, output: out.trim()} : {ok: false, error: err.trim() || `salió con ${code}`});
		});
	});
}

/**
 * Soundboard: baja el audio de un video de YouTube para subirlo como sonido (después se recorta en la
 * app). Se baja el audio tal cual viene (m4a u opus), sin convertir, y se borra el temporal.
 */
ipcMain.handle('pelacord:youtube-sound', async (_event, rawUrl) => {
	let url;
	try {
		url = new URL(String(rawUrl || '').trim());
	} catch {
		return {ok: false, error: 'Ese link no es válido.'};
	}
	if (!/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)$/i.test(url.hostname)) {
		return {ok: false, error: 'Tiene que ser un link de YouTube.'};
	}
	const dir = path.join(app.getPath('temp'), `pelacord-sound-${crypto.randomUUID()}`);
	try {
		fs.mkdirSync(dir, {recursive: true});
		const result = await runYtDlp([
			'--no-playlist',
			'--no-warnings',
			'-f', 'bestaudio[ext=m4a]/bestaudio[acodec=opus]/bestaudio',
			'--max-filesize', '40M',
			'-o', path.join(dir, 'audio.%(ext)s'),
			'--print', 'after_move:%(title)s',
			'--print', 'after_move:filepath',
			url.toString(),
		], 240000);
		if (!result.ok) {
			const text = String(result.error || '');
			if (/max-filesize|larger than/i.test(text)) return {ok: false, error: 'Ese video es muy largo (el audio pasa de 40 MB).'};
			return {ok: false, error: 'No se pudo bajar el audio de ese video.'};
		}
		const lines = result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
		const filePath = lines.reverse().find((line) => line.startsWith(dir)) ?? fs.readdirSync(dir).map((name) => path.join(dir, name))[0];
		const title = lines.find((line) => !line.startsWith(dir)) || 'sonido';
		if (!filePath || !fs.existsSync(filePath)) return {ok: false, error: 'El video no tiene audio para bajar (o es muy largo).'};
		const ext = path.extname(filePath).slice(1).toLowerCase() || 'm4a';
		const mime = ext === 'm4a' || ext === 'mp4' ? 'audio/mp4' : ext === 'webm' ? 'audio/webm' : ext === 'opus' ? 'audio/ogg' : 'audio/mpeg';
		const safeTitle = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80);
		return {ok: true, name: `${safeTitle}.${ext}`, mime, data: fs.readFileSync(filePath)};
	} catch (error) {
		console.error('[pelacord] youtube-sound error', String(error));
		return {ok: false, error: 'No se pudo bajar el audio de ese video.'};
	} finally {
		fs.rm(dir, {recursive: true, force: true}, () => {});
	}
});

ipcMain.handle('pelacord:ytdlp-version', async () => {
	const result = await runYtDlp(['--version'], 20000);
	return result.ok ? result.output : null;
});

/**
 * Miniatura LIVIANA de un video (320x180).
 *
 * yt-dlp devuelve como última miniatura la más grande (hasta 1280px): para una fila de 40px se
 * bajaban ~200 KB por resultado y la lista de búsqueda tardaba en pintarse.
 */
function ytThumbnail(id) {
	return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

/** Convierte una entrada de yt-dlp en un resultado de búsqueda (mismo formato en todos lados). */
function ytEntryToResult(entry) {
	const id = String(entry?.id || '');
	return {
		id,
		title: String(entry?.title || ''),
		duration: Number(entry?.duration) || 0,
		thumbnail: id ? ytThumbnail(id) : String(entry?.thumbnails?.[0]?.url || ''),
		author: String(entry?.uploader || entry?.channel || ''),
		url: String(entry?.url || `https://www.youtube.com/watch?v=${id}`),
	};
}

/** "3:45" o "1:02:03" → segundos. */
function parseClock(text) {
	const parts = String(text || '').trim().split(':').map(Number);
	if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return 0;
	return parts.reduce((total, part) => total * 60 + part, 0);
}

/** Texto de un nodo de la API de YouTube ({simpleText} o {runs: [{text}]}). */
function ytText(node) {
	if (!node) return '';
	if (typeof node.simpleText === 'string') return node.simpleText;
	return Array.isArray(node.runs) ? node.runs.map((run) => run?.text ?? '').join('') : '';
}

/**
 * Búsqueda RÁPIDA: la misma API que usa la página de YouTube (una sola petición HTTPS).
 *
 * Lanzar yt-dlp para buscar tardaba 2-5 s (arranca un proceso, carga Python y el reproductor de
 * YouTube). Esto responde en ~300-600 ms. Si YouTube cambia algo y falla, se cae a yt-dlp, así
 * que en el peor caso queda igual que antes.
 */
async function innertubeSearch(query, count) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 7000);
	try {
		const response = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
			method: 'POST',
			signal: controller.signal,
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': AUDIO_USER_AGENT,
				'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
			},
			body: JSON.stringify({
				context: {client: {clientName: 'WEB', clientVersion: '2.20241120.01.00', hl: 'es'}},
				query,
				// Filtro "sólo videos" (sin canales, playlists ni shorts mezclados).
				params: 'EgIQAQ==',
			}),
		});
		if (!response.ok) return null;
		const data = await response.json();
		const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? [];
		const results = [];
		for (const section of sections) {
			for (const item of section?.itemSectionRenderer?.contents ?? []) {
				const video = item?.videoRenderer;
				// Sin duración = transmisión en vivo: no se puede reproducir como tema de la Jam.
				if (!video?.videoId || !video.lengthText) continue;
				results.push({
					id: String(video.videoId),
					title: ytText(video.title),
					duration: parseClock(ytText(video.lengthText)),
					thumbnail: ytThumbnail(video.videoId),
					author: ytText(video.ownerText) || ytText(video.longBylineText),
					url: `https://www.youtube.com/watch?v=${video.videoId}`,
				});
				if (results.length >= count) return results;
			}
		}
		return results.length > 0 ? results : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** Últimas búsquedas (10 min): buscar lo mismo dos veces es instantáneo. */
const searchCache = new Map();
const SEARCH_CACHE_MS = 10 * 60 * 1000;

function rememberSearch(key, results) {
	searchCache.delete(key);
	searchCache.set(key, {at: Date.now(), results});
	while (searchCache.size > 80) searchCache.delete(searchCache.keys().next().value);
}

/** Búsqueda con yt-dlp (el camino lento, de respaldo). */
async function ytDlpSearch(clean, count) {
	// Una sola búsqueda a la vez: la anterior se mata. Sin esto se apilan procesos de yt-dlp.
	if (currentSearch) {
		killTree(currentSearch);
		currentSearch = null;
	}
	// "flat-playlist" trae sólo los datos de la lista: rápido, no toca cada video.
	const result = await runYtDlp(
		['--dump-single-json', '--flat-playlist', '--no-warnings', `ytsearch${count}:${clean}`],
		30000,
		(child) => {
			currentSearch = child;
		},
	);
	currentSearch = null;
	if (!result.ok) return null;
	try {
		const parsed = JSON.parse(result.output);
		return (parsed.entries || []).map(ytEntryToResult);
	} catch (error) {
		console.warn('[pelacord] búsqueda de YouTube ilegible:', String(error));
		return null;
	}
}

/**
 * Busca en YouTube y devuelve la lista (título, duración, miniatura, autor).
 * Es la búsqueda del reproductor: lo que el usuario escribe o el tema de una playlist de Spotify.
 */
ipcMain.handle('pelacord:yt-search', async (_event, query, limit = 15) => {
	const clean = String(query || '').trim();
	if (!clean) return [];
	const count = Math.min(25, Math.max(1, Number(limit) || 15));
	const key = `${count}:${clean.toLowerCase()}`;
	const cached = searchCache.get(key);
	if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) return cached.results;
	const results = (await innertubeSearch(clean, count)) ?? (await ytDlpSearch(clean, count));
	if (!results) return [];
	if (results.length > 0) rememberSearch(key, results);
	return results;
});

/**
 * Resuelve VARIAS búsquedas (al agregar una playlist de Spotify entera).
 *
 * Primero por la API rápida, de a 5 en paralelo; lo que no aparezca se resuelve con yt-dlp.
 * Devuelve un resultado por consulta, EN EL MISMO ORDEN (null si esa no encontró nada).
 */
ipcMain.handle('pelacord:yt-search-batch', async (_event, queries) => {
	const list = (Array.isArray(queries) ? queries : []).map((query) => String(query || '').trim()).filter(Boolean);
	if (list.length === 0) return [];
	const found = new Array(list.length).fill(null);
	let cursor = 0;
	await Promise.all(
		Array.from({length: Math.min(5, list.length)}, async () => {
			while (cursor < list.length) {
				const index = cursor++;
				const key = `1:${list[index].toLowerCase()}`;
				const cached = searchCache.get(key);
				const results = cached && Date.now() - cached.at < SEARCH_CACHE_MS ? cached.results : await innertubeSearch(list[index], 1);
				if (results?.[0]) {
					found[index] = results[0];
					rememberSearch(key, results);
				}
			}
		}),
	);
	const missing = list.map((_, index) => index).filter((index) => !found[index]);
	if (missing.length === 0) return found;
	const fallback = await ytDlpBatch(missing.map((index) => list[index]));
	missing.forEach((index, position) => {
		found[index] = fallback[position] ?? null;
	});
	return found;
});

/** Varias búsquedas con yt-dlp (una corrida para todas; si se desalinean, de a una). */
async function ytDlpBatch(list) {
	const args = ['--dump-json', '--flat-playlist', '--no-warnings', '--ignore-errors', ...list.map((query) => `ytsearch1:${query}`)];
	const result = await runYtDlp(args, 90000);
	const lines = result.ok ? result.output.split('\n').filter((line) => line.trim().startsWith('{')) : [];
	// Si alguna búsqueda no devolvió nada, las líneas se desalinean y quedaría una canción por otra:
	// en ese caso se resuelve de a una (más lento, pero seguro).
	if (lines.length === list.length) {
		return lines.map((line) => {
			try {
				return ytEntryToResult(JSON.parse(line));
			} catch {
				return null;
			}
		});
	}
	const single = [];
	for (const query of list) {
		const one = await runYtDlp(['--dump-single-json', '--flat-playlist', '--no-warnings', `ytsearch1:${query}`], 30000);
		if (!one.ok) {
			single.push(null);
			continue;
		}
		try {
			const entry = JSON.parse(one.output)?.entries?.[0];
			single.push(entry ? ytEntryToResult(entry) : null);
		} catch {
			single.push(null);
		}
	}
	return single;
}

/**
 * Audio ya resuelto por tema, hasta poco antes de que venza su URL.
 *
 * Resolver con yt-dlp tarda 2-4 s. Antes se hacía SIEMPRE al dar play (y de nuevo si alguien
 * volvía a poner el mismo tema). Ahora se guarda hasta que la URL firmada esté por vencer, y el
 * próximo tema de la cola se resuelve por adelantado (prefetch). Si igual vence o da 403, el proxy
 * de audio (serveAudio) la vuelve a resolver solo.
 */
const audioSourceCache = new Map();
/** Resoluciones en curso: dos pedidos del mismo tema esperan la misma corrida de yt-dlp. */
const audioResolving = new Map();

function audioSourceExpiry(url) {
	try {
		const expire = Number(new URL(url).searchParams.get('expire'));
		if (expire > 0) return expire * 1000 - 15 * 60 * 1000;
	} catch {
		// URL rara: se usa el plazo por defecto
	}
	return Date.now() + 45 * 60 * 1000;
}

function rememberAudioSource(target, source) {
	audioSourceCache.delete(target);
	audioSourceCache.set(target, {source, expiresAt: audioSourceExpiry(source.url)});
	while (audioSourceCache.size > 40) audioSourceCache.delete(audioSourceCache.keys().next().value);
}

function resolveAudioCached(target) {
	const key = String(target || '').trim();
	if (!key) return Promise.resolve(null);
	const hit = audioSourceCache.get(key);
	if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.source);
	const running = audioResolving.get(key);
	if (running) return running;
	const promise = resolveAudioUrl(key)
		.then((source) => {
			if (source) rememberAudioSource(key, source);
			return source;
		})
		.finally(() => audioResolving.delete(key));
	audioResolving.set(key, promise);
	return promise;
}

// ---------- Caché de música en el servidor ----------
//
// Oracle no puede bajar de YouTube (bloquea las IPs de datacenter). Entonces la primera PC que pone
// un tema lo sube al servidor (YouTube le da el tema entero en ~0,5 s si se pide por rangos) y de
// ahí en más todos lo bajan del servidor: arranca en ~0,2 s, sin correr yt-dlp.

/** Id de YouTube de un link o de un id suelto (los temas de la Jam vienen de las dos formas). */
function youtubeId(target) {
	const value = String(target || '').trim();
	if (/^[\w-]{11}$/.test(value)) return value;
	try {
		const url = new URL(value);
		if (/(^|\.)youtu\.be$/.test(url.hostname)) return /^\/([\w-]{11})/.exec(url.pathname)?.[1] ?? null;
		if (/(^|\.)youtube\.com$/.test(url.hostname)) {
			const id = url.searchParams.get('v') ?? /^\/(?:shorts|embed|live)\/([\w-]{11})/.exec(url.pathname)?.[1];
			return id && /^[\w-]{11}$/.test(id) ? id : null;
		}
	} catch {
		// no es un link
	}
	return null;
}

const serverSongs = new Set();
const songUploads = new Set();

/** ¿El servidor ya tiene el tema? Si tarda más de 1,5 s se sigue por yt-dlp. */
function serverHasSong(id) {
	if (!id || !serverAuthed()) return Promise.resolve(false);
	if (serverSongs.has(id)) return Promise.resolve(true);
	return new Promise((resolve) => {
		const request = serverRequest(`/music/${id}`, {method: 'HEAD', timeout: 1500});
		request.on('response', (response) => {
			response.resume();
			const ok = response.statusCode === 200;
			if (ok) serverSongs.add(id);
			resolve(ok);
		});
		request.on('timeout', () => request.destroy());
		request.on('error', () => resolve(false));
		request.end();
	});
}

/** Baja el tema entero de YouTube (rápido, por rango) y lo sube al servidor. En segundo plano. */
async function uploadSong(id, source) {
	if (!id || !source?.url || !serverAuthed() || songUploads.has(id) || serverSongs.has(id)) return;
	songUploads.add(id);
	try {
		if (await serverHasSong(id)) return;
		const headers = {'User-Agent': AUDIO_USER_AGENT, Range: 'bytes=0-'};
		for (const name of ['User-Agent', 'Accept', 'Accept-Language', 'Referer', 'Origin']) {
			if (typeof source.headers?.[name] === 'string') headers[name] = source.headers[name];
		}
		await new Promise((resolve) => {
			const download = https.get(source.url, {headers, family: 4, timeout: 30000}, (remote) => {
				const size = Number(remote.headers['content-length']);
				const type = String(remote.headers['content-type'] || 'audio/mp4').split(';')[0].trim();
				if ((remote.statusCode !== 200 && remote.statusCode !== 206) || !(size > 10000)) {
					remote.resume();
					resolve();
					return;
				}
				const upload = serverRequest(`/music/${id}`, {method: 'PUT', headers: {'content-type': type, 'content-length': String(size)}});
				upload.on('response', (reply) => {
					reply.resume();
					if (reply.statusCode === 201 || reply.statusCode === 204) serverSongs.add(id);
					resolve();
				});
				upload.on('error', () => {
					remote.destroy();
					resolve();
				});
				remote.on('error', () => {
					upload.destroy();
					resolve();
				});
				remote.pipe(upload);
			});
			download.on('timeout', () => download.destroy());
			download.on('error', () => resolve());
		});
	} catch (error) {
		console.warn('[pelacord] no se pudo subir el tema al servidor:', String(error));
	} finally {
		songUploads.delete(id);
	}
}

/** Sirve un tema desde la caché del servidor. Devuelve false si no se pudo (y no mandó nada). */
function pipeServerSong(id, req, res) {
	return new Promise((resolve) => {
		const upstream = serverRequest(`/music/${id}`, {method: 'GET', headers: req.headers.range ? {Range: req.headers.range} : {}});
		upstream.on('response', (remote) => {
			if (remote.statusCode !== 200 && remote.statusCode !== 206) {
				remote.resume();
				serverSongs.delete(id);
				resolve(false);
				return;
			}
			const headers = {'Content-Type': remote.headers['content-type'] || 'audio/mp4', 'Accept-Ranges': 'bytes'};
			for (const name of ['content-length', 'content-range']) {
				if (remote.headers[name] !== undefined) headers[name] = remote.headers[name];
			}
			res.writeHead(remote.statusCode, headers);
			void pipeline(remote, res).then(() => resolve(true), () => resolve(true));
		});
		upstream.on('error', () => resolve(res.headersSent));
		res.once('close', () => upstream.destroy());
		upstream.end();
	});
}

/** Resuelve con yt-dlp y, de paso, deja el tema subido al servidor para los demás. */
function resolveAndShare(target) {
	return resolveAudioCached(target).then((source) => {
		const id = youtubeId(target);
		if (source && id) void uploadSong(id, source);
		return source;
	});
}

/** El próximo tema de la cola: se prepara en segundo plano para que arranque al instante. */
ipcMain.on('pelacord:yt-prefetch', (_event, target) => {
	void serverHasSong(youtubeId(target)).then((cached) => (cached ? null : resolveAndShare(target))).catch(() => {});
});

/**
 * Devuelve la URL del audio (para streamear, sin descargar el archivo), servida por el proxy local.
 */
ipcMain.handle('pelacord:yt-audio-url', async (_event, target) => {
	const id = youtubeId(target);
	// Primero la caché del servidor: si ya lo puso alguien, ni se corre yt-dlp.
	const cached = await serverHasSong(id);
	const source = cached ? null : await resolveAndShare(target);
	if (!cached && !source) return null;
	// Se sirve desde la app (ver serveAudio): así no depende de IPv6 ni de las cabeceras de CORS
	// de googlevideo, y si la URL vence se vuelve a resolver sola.
	const token = crypto.randomUUID();
	audioStreams.set(token, {target: String(target || ''), source, cachedId: cached ? id : null});
	// Se guardan las últimas 20 para no crecer sin control (una por tema que suena).
	if (audioStreams.size > 20) {
		const [oldest] = audioStreams.keys();
		audioStreams.delete(oldest);
	}
	return listenPort ? `http://127.0.0.1:${listenPort}/audio/${token}` : null;
});

/**
 * Se actualiza solo, en el canal NIGHTLY (sale build casi todos los días): YouTube cambia
 * seguido y así siempre tenemos lo último. Se corre al arrancar y cada 6 h, sin molestar:
 * si falla, se sigue con la versión que hay.
 */
async function updateYtDlp() {
	const result = await runYtDlp(['--update-to', 'nightly'], 180000);
	console.log('[pelacord] yt-dlp update:', result.ok ? result.output.split('\n').slice(-1)[0] : result.error);
}

// ---------- Spotify (iniciar sesión y traer TUS playlists) ----------
//
// Se usa el flujo "Authorization Code + PKCE": es el único que deja iniciar sesión a una persona
// y ver SUS playlists (el flujo de credenciales de cliente no sabe de quién son las cosas).
// PKCE no necesita el secreto del cliente; el secreto de abajo es para el OTRO flujo (buscar
// playlists públicas sin iniciar sesión), que todavía no se usa.
//
// OJO: la Redirect URI tiene que estar registrada IGUAL (letra por letra) en el panel de Spotify.

const SPOTIFY_CLIENT_ID = '79a44472751948cdba2b111fa2fd8b4b';
// Viaja dentro de la app: es un grupo de amigos y el usuario decidió no rotarlo.
const SPOTIFY_CLIENT_SECRET = 'cc2179f8def94ecdbf101610b22c2ff1';
const SPOTIFY_REDIRECT = 'http://127.0.0.1:8899/callback';
const SPOTIFY_SCOPES = 'playlist-read-private playlist-read-collaborative user-read-private user-read-email';

function spotifyStorePath() {
	return path.join(app.getPath('userData'), 'spotify.json');
}

/** Lee la sesión guardada (el refresh token va cifrado con lo que dé Windows, si se puede). */
function readSpotifyStore() {
	try {
		const data = JSON.parse(fs.readFileSync(spotifyStorePath(), 'utf8'));
		if (data && data.encrypted) {
			if (!safeStorage.isEncryptionAvailable()) return null;
			return JSON.parse(safeStorage.decryptString(Buffer.from(data.encrypted, 'base64')));
		}
		return data && data.refreshToken ? data : null;
	} catch {
		return null;
	}
}

function writeSpotifyStore(value) {
	try {
		const payload = safeStorage.isEncryptionAvailable()
			? {encrypted: safeStorage.encryptString(JSON.stringify(value)).toString('base64')}
			: value;
		fs.writeFileSync(spotifyStorePath(), JSON.stringify(payload), 'utf8');
	} catch (error) {
		console.warn('[pelacord] no se pudo guardar la sesión de Spotify:', String(error));
	}
}

function clearSpotifyStore() {
	try {
		fs.unlinkSync(spotifyStorePath());
	} catch {
		// no estaba: nada que borrar
	}
}

/** Access token vigente. Se refresca solo cuando está por vencer (duran una hora). */
let spotifyAccess = null;
async function spotifyToken() {
	const store = readSpotifyStore();
	if (!store?.refreshToken) return null;
	if (spotifyAccess && spotifyAccess.expiresAt > Date.now() + 30000) return spotifyAccess.token;
	const res = await fetch('https://accounts.spotify.com/api/token', {
		method: 'POST',
		headers: {'Content-Type': 'application/x-www-form-urlencoded'},
		body: new URLSearchParams({grant_type: 'refresh_token', refresh_token: store.refreshToken, client_id: SPOTIFY_CLIENT_ID}),
	});
	if (!res.ok) {
		// Si el refresh token ya no sirve, se olvida la sesión (así la interfaz vuelve a pedir login).
		if (res.status === 400) {
			console.warn('[pelacord] la sesión de Spotify ya no sirve: se pide iniciar sesión de nuevo');
			clearSpotifyStore();
			spotifyAccess = null;
		}
		return null;
	}
	const data = await res.json();
	if (!data.access_token) return null;
	spotifyAccess = {token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000};
	// Spotify a veces entrega un refresh token nuevo: se guarda para no perderlo.
	if (data.refresh_token) writeSpotifyStore({...store, refreshToken: data.refresh_token});
	return spotifyAccess.token;
}

/** Lee el detalle del error que manda Spotify (a veces explica exactamente qué pasa). */
async function spotifyDetail(res) {
	try {
		const data = await res.json();
		const message = data?.error?.message;
		if (typeof message === 'string') return message;
		if (typeof data?.error_description === 'string') return data.error_description;
		if (typeof data?.error === 'string') return data.error;
		return '';
	} catch {
		return '';
	}
}

/** Mensaje legible para los códigos de error de Spotify. */
function spotifyErrorMessage(status, detail = '') {
	// 403 por NO estar habilitado como usuario de la app (modo Development). Es el caso típico de
	// "mi amigo se logueó y no le aparece nada": el login anda, pero la API le responde 403 a todo.
	if (status === 403 && /not registered|may not be registered/i.test(detail)) {
		return 'Tu cuenta todavía no está habilitada para esta app. El dueño de la app tiene que agregarte en el panel de Spotify (Settings → Users Management → Add new user, con tu nombre real y tu email de Spotify) y después volvés a iniciar sesión.';
	}
	if (status === 401) return 'La sesión de Spotify venció: volvé a iniciar sesión.';
	if (status === 403) return 'Spotify no entrega las canciones de esta playlist por API (sólo lo hace con las tuyas). Se intenta leer la página pública.';
	if (status === 404) return 'Esa playlist ya no existe.';
	if (status === 429) return 'Spotify está limitando los pedidos: probá de nuevo en un rato.';
	return detail ? `Spotify respondió ${status}: ${detail}` : `Spotify respondió ${status}.`;
}

function base64Url(buffer) {
	return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** El par de PKCE: un secreto que se manda hasheado y se guarda para el canje. */
function pkcePair() {
	const verifier = base64Url(crypto.randomBytes(48));
	return {verifier, challenge: base64Url(crypto.createHash('sha256').update(verifier).digest())};
}

/**
 * Inicia sesión: abre el navegador en la pantalla de Spotify, escucha la vuelta en
 * 127.0.0.1:8899 y canjea el código por los tokens. Devuelve cuando terminó (o falló).
 */
ipcMain.handle('pelacord:spotify-login', async () => {
	const {verifier, challenge} = pkcePair();
	const state = base64Url(crypto.randomBytes(12));
	const authUrl = `https://accounts.spotify.com/authorize?${new URLSearchParams({
		client_id: SPOTIFY_CLIENT_ID,
		response_type: 'code',
		redirect_uri: SPOTIFY_REDIRECT,
		code_challenge_method: 'S256',
		code_challenge: challenge,
		state,
		scope: SPOTIFY_SCOPES,
	})}`;

	return new Promise((resolve) => {
		let settled = false;
		let timer = null;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				server.close();
			} catch {
				// ya estaba cerrado
			}
			resolve(result);
		};

		const server = http.createServer(async (req, res) => {
			const url = new URL(req.url, SPOTIFY_REDIRECT);
			if (url.pathname !== '/callback') {
				res.writeHead(404);
				res.end();
				return;
			}
			const page = (title, detail) =>
				`<!doctype html><meta charset="utf-8"><title>${title}</title>` +
				`<body style="font-family:Segoe UI,system-ui,sans-serif;background:#121212;color:#fff;display:flex;` +
				`align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center">` +
				`<h1 style="color:#1ed760;margin:0 0 8px">${title}</h1><p style="color:#b3b3b3;margin:0">${detail}</p></div>`;
			const code = url.searchParams.get('code');
			const denied = url.searchParams.get('error');
			if (denied || !code || url.searchParams.get('state') !== state) {
				res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
				res.end(page('No se pudo iniciar sesión', 'Podés cerrar esta pestaña y volver a Pelacord.'));
				finish({ok: false, error: denied ? 'Cancelaste el inicio de sesión en Spotify.' : 'La respuesta de Spotify no era la esperada.'});
				return;
			}
			res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
			res.end(page('¡Listo!', 'Ya podés volver a Pelacord: tus playlists están ahí.'));
			const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
				method: 'POST',
				headers: {'Content-Type': 'application/x-www-form-urlencoded'},
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code,
					redirect_uri: SPOTIFY_REDIRECT,
					client_id: SPOTIFY_CLIENT_ID,
					code_verifier: verifier,
				}),
			});
			const data = await tokenRes.json().catch(() => ({}));
			if (!tokenRes.ok || !data.refresh_token) {
				const detail = String(data.error_description || data.error || `HTTP ${tokenRes.status}`);
				finish({
					ok: false,
					error: /redirect/i.test(detail)
						? `Spotify rechazó la redirección. En tu panel de Spotify (Redirect URIs) agregá exactamente: ${SPOTIFY_REDIRECT}`
						: detail,
				});
				return;
			}
			spotifyAccess = {token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000};
			writeSpotifyStore({refreshToken: data.refresh_token});
			finish({ok: true});
		});

		server.on('error', (error) => {
			finish({
				ok: false,
				error:
					error.code === 'EADDRINUSE'
						? 'El puerto 8899 está ocupado (¿hay otra app usándolo?). Cerrá lo que lo esté usando y probá de nuevo.'
						: `No se pudo escuchar la vuelta de Spotify: ${error.message}`,
			});
		});
		server.listen(8899, '127.0.0.1', () => {
			void shell.openExternal(authUrl).catch((error) => finish({ok: false, error: `No se pudo abrir el navegador: ${error.message}`}));
		});
		timer = setTimeout(() => finish({ok: false, error: 'Pasaron 3 minutos sin respuesta de Spotify.'}), 180000);
	});
});

/**
 * Token de APLICACIÓN (Client Credentials): sirve para lo que no necesita saber quién sos, como
 * buscar playlists públicas. Es el único uso que le quedó al secreto del cliente.
 */
let spotifyAppAccess = null;
async function spotifyAppToken() {
	if (spotifyAppAccess && spotifyAppAccess.expiresAt > Date.now() + 30000) return spotifyAppAccess.token;
	const basic = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
	const res = await fetch('https://accounts.spotify.com/api/token', {
		method: 'POST',
		headers: {'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}`},
		body: 'grant_type=client_credentials',
	});
	if (!res.ok) return null;
	const data = await res.json().catch(() => ({}));
	if (!data.access_token) return null;
	spotifyAppAccess = {token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000};
	return spotifyAppAccess.token;
}

/** Con qué se arma el grid de playlists destacadas del buscador. */
const SPOTIFY_DISCOVER_TERMS = ['top hits', 'éxitos', 'rock clásico', 'reggaeton', 'cumbia', 'pop', 'música de los 80', 'indie'];

let spotifyDiscoverCache = null;

/**
 * Playlists destacadas para el buscador.
 *
 * Se arman con búsquedas reales de Spotify: los endpoints de "destacados" ya no existen (dan 403
 * desde febrero 2026). Devuelve sólo los datos de la tarjeta; las canciones se leen después del
 * embed público, playlist por playlist (porque la API no entrega el contenido de playlists ajenas).
 */
ipcMain.handle('pelacord:spotify-discover', async () => {
	if (spotifyDiscoverCache && Date.now() - spotifyDiscoverCache.at < 30 * 60 * 1000) {
		return {ok: true, playlists: spotifyDiscoverCache.playlists, cached: true};
	}
	const token = await spotifyAppToken();
	if (!token) return {ok: false, error: 'No se pudieron buscar playlists destacadas.', playlists: []};
	const found = new Map();
	for (const term of SPOTIFY_DISCOVER_TERMS) {
		const res = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(term)}&type=playlist&limit=6`, {
			headers: {Authorization: `Bearer ${token}`},
		});
		if (!res.ok) continue;
		const data = await res.json().catch(() => ({}));
		for (const item of data.playlists?.items ?? []) {
			if (!item?.id || found.has(item.id)) continue;
			found.set(item.id, {
				id: String(item.id),
				name: String(item.name || 'Playlist'),
				owner: String(item.owner?.display_name || item.owner?.id || ''),
				tracks: Number(item.tracks?.total) || 0,
				// Las ajenas no se pueden leer por API: se leen del embed público.
				readable: false,
				image: String(item.images?.[0]?.url || ''),
				url: String(item.external_urls?.spotify || ''),
			});
		}
	}
	const playlists = [...found.values()].slice(0, 24);
	spotifyDiscoverCache = {playlists, at: Date.now()};
	return {ok: true, playlists};
});

/** ¿Hay sesión? Devuelve también el nombre para saludar y la dirección de vuelta que hay que registrar. */
ipcMain.handle('pelacord:spotify-status', async () => {
	const store = readSpotifyStore();
	if (!store?.refreshToken) return {connected: false, redirectUri: SPOTIFY_REDIRECT};
	const token = await spotifyToken();
	if (!token) return {connected: false, redirectUri: SPOTIFY_REDIRECT};
	const res = await fetch('https://api.spotify.com/v1/me', {headers: {Authorization: `Bearer ${token}`}});
	if (!res.ok) {
		// Ojo: acá es donde se ve si la cuenta está habilitada. Un 403 significa que el dueño de la
		// app no la agregó como usuario: el login anda, pero no puede pedir nada.
		const error = spotifyErrorMessage(res.status, await spotifyDetail(res));
		return {connected: true, name: store.name ?? '', redirectUri: SPOTIFY_REDIRECT, error, blocked: res.status === 403};
	}
	const me = await res.json().catch(() => ({}));
	const name = me.display_name || me.id || '';
	if (name && name !== store.name) writeSpotifyStore({...store, name});
	return {connected: true, name, image: me.images?.[0]?.url ?? '', redirectUri: SPOTIFY_REDIRECT};
});

/** Todas las playlists del usuario (con paginado: Spotify devuelve de a 50). */
ipcMain.handle('pelacord:spotify-playlists', async () => {
	const token = await spotifyToken();
	if (!token) return {ok: false, error: 'No hay sesión de Spotify.'};
	const playlists = [];
	let url = 'https://api.spotify.com/v1/me/playlists?limit=50';
	for (let page = 0; page < 20 && url; page++) {
		const res = await fetch(url, {headers: {Authorization: `Bearer ${token}`}});
		if (!res.ok) return {ok: false, error: spotifyErrorMessage(res.status, await spotifyDetail(res)), playlists};
		const data = await res.json().catch(() => ({}));
		for (const item of data.items ?? []) {
			if (!item) continue;
			// OJO: Spotify renombró "tracks" a "items" (febrero 2026). Y para las playlists que NO son
			// tuyas ya no manda el contenido: viene solo la metadata y `items` no está. Por eso se
			// marca `readable`: la interfaz dice la verdad en vez de mostrar "0 canciones".
			const info = item.items ?? item.tracks;
			playlists.push({
				id: String(item.id || ''),
				name: String(item.name || 'Playlist'),
				owner: String(item.owner?.display_name || item.owner?.id || ''),
				tracks: Number(info?.total) || 0,
				readable: Boolean(item.items),
				image: String(item.images?.[0]?.url || ''),
				url: String(item.external_urls?.spotify || ''),
			});
		}
		url = data.next || '';
	}
	return {ok: true, playlists};
});

/** Las canciones de una playlist (nombre, artistas, duración). */
ipcMain.handle('pelacord:spotify-tracks', async (_event, playlistId) => {
	const token = await spotifyToken();
	if (!token) return {ok: false, error: 'No hay sesión de Spotify.'};
	const id = String(playlistId || '').trim();
	if (!id) return {ok: false, error: 'Falta la playlist.'};
	// Spotify renombró /tracks a /items (y el campo "track" a "item"): se prueban los dos.
	let useItems = true;
	let url = `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/items?limit=100`;
	const tracks = [];
	for (let page = 0; page < 30 && url; page++) {
		const res = await fetch(url, {headers: {Authorization: `Bearer ${token}`}});
		if (res.status === 404 && useItems) {
			useItems = false;
			url = `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/tracks?limit=100`;
			continue;
		}
		if (!res.ok) return {ok: false, error: spotifyErrorMessage(res.status, await spotifyDetail(res)), tracks};
		const data = await res.json().catch(() => ({}));
		for (const item of data.items ?? []) {
			const track = item?.item ?? item?.track;
			if (!track?.name) continue;
			// La portada del álbum (la más chica alcanza para una fila de lista).
			const images = track.album?.images ?? [];
			const image = String(images[images.length - 1]?.url || images[0]?.url || '');
			tracks.push({
				title: String(track.name),
				artists: (track.artists ?? []).map((artist) => artist.name).filter(Boolean).join(', '),
				duration: Math.round((Number(track.duration_ms) || 0) / 1000),
				image,
			});
		}
		url = data.next || '';
	}
	return {ok: true, tracks};
});

/**
 * Lee las canciones de una playlist PÚBLICA de otra persona.
 *
 * Por qué así: Spotify cerró la puerta por API. El contenido de una playlist ajena no se entrega
 * ni con el token de la cuenta ni con el de la aplicación, aunque sea pública. Lo que SÍ sigue
 * público es el EMBED (`open.spotify.com/embed/playlist/ID`), que arma la lista con JavaScript en
 * el navegador. Así que se carga ese embed en una ventana OCULTA y se leen las filas del DOM.
 *
 * Es leer una página pública, no saltarse un login (no usa cookies ni sesión). Si Spotify cambia
 * el embed, esto deja de andar: por eso se devuelve un error claro en vez de inventar canciones.
 */
const SPOTIFY_EMBED_READER = `(() => {
	const rows = [...document.querySelectorAll('li[data-testid^="tracklist-row"]')];
	// El "E" de explícito es una etiqueta adentro del título/artista: se saca antes de leer el texto.
	const clean = (cell) => {
		if (!cell) return '';
		const copy = cell.cloneNode(true);
		copy.querySelectorAll('[data-testid="tag"]').forEach((tag) => tag.remove());
		return (copy.textContent || '').trim();
	};
	return rows.map((row) => {
		const duration = (row.querySelector('[data-testid="duration-cell"]')?.textContent || '').trim();
		const [minutes, seconds] = duration.split(':').map((part) => Number(part) || 0);
		return {title: clean(row.querySelector('h3')), artists: clean(row.querySelector('h4')), duration: minutes * 60 + seconds};
	}).filter((track) => track.title);
})()`;

/** Lo ya leído de una playlist pública (para no volver a abrir la ventana cada vez). */
const spotifyPublicCache = new Map();

ipcMain.handle('pelacord:spotify-public-playlist', async (_event, playlistId) => {
	const id = String(playlistId || '').trim();
	if (!/^[A-Za-z0-9]{16,40}$/.test(id)) return {ok: false, error: 'Esa playlist no tiene un id válido.'};
	const cached = spotifyPublicCache.get(id);
	if (cached && Date.now() - cached.at < 10 * 60 * 1000) return {ok: true, tracks: cached.tracks, cached: true};

	const win = new BrowserWindow({
		show: false,
		width: 1100,
		height: 900,
		webPreferences: {
			// Ventana aislada: sin Node y con su propia partición (no toca ninguna sesión).
			contextIsolation: true,
			nodeIntegration: false,
			partition: 'pelacord-spotify-public',
			// Sin esto, Windows frena los temporizadores de una ventana oculta y la lista no se arma.
			backgroundThrottling: false,
		},
	});
	try {
		await win.loadURL(`https://open.spotify.com/embed/playlist/${id}`);
		for (let attempt = 0; attempt < 24; attempt++) {
			const tracks = await win.webContents.executeJavaScript(SPOTIFY_EMBED_READER, true);
			if (Array.isArray(tracks) && tracks.length > 0) {
				spotifyPublicCache.set(id, {tracks, at: Date.now()});
				return {ok: true, tracks};
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		return {ok: false, error: 'La página de Spotify no devolvió las canciones (¿la playlist es privada?).'};
	} catch (error) {
		return {ok: false, error: `No se pudo abrir la página de Spotify: ${error.message}`};
	} finally {
		try {
			win.destroy();
		} catch {
			// ya estaba cerrada
		}
	}
});

/** Cerrar sesión: se olvida el token guardado. */
ipcMain.handle('pelacord:spotify-logout', () => {
	clearSpotifyStore();
	spotifyAccess = null;
	return true;
});

// ---------- TMDB (catálogo de películas) ----------
//
// Sólo se usa para el CATÁLOGO (títulos, sinopsis, portadas, duración). El video lo pone el
// reproductor. El token de lectura es de la cuenta del usuario y viaja en la app (es un dato
// pensado para clientes, no un secreto).

const TMDB_TOKEN =
	'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJmMzA2NTcxNzY3OGM5ZGYyMmM4MzJkNjA4YTNmNWQ0ZCIsIm5iZiI6MTc0MDU1MzAzNi4yNzYsInN1YiI6IjY3YmViYjRjMzljYjc4MjBkMGVmYTZhZCIsInNjb3BlcyI6WyJhcGlfcmVhZCJdLCJ2ZXJzaW9uIjoxfQ.YywcjHmQXKeINIMDHIrukk8dtXTQbW_c04_Qg9vR3j8';
const TMDB_BASE = 'https://api.themoviedb.org/3';
/** Los datos en español: títulos y sinopsis se leen como corresponde. */
const TMDB_LANGUAGE = 'es-AR';

/** Una película o serie, con las imágenes ya resueltas y sólo lo que usa la interfaz. */
function tmdbMovie(item, mediaType = 'movie') {
	if (!item?.id) return null;
	return {
		id: Number(item.id),
		// Ojo: las series usan "name" en vez de "title" y "first_air_date" en vez de "release_date".
		mediaType: item.media_type === 'tv' || item.media_type === 'movie' ? String(item.media_type) : mediaType,
		title: String(item.title || item.name || ''),
		overview: String(item.overview || ''),
		poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : '',
		backdrop: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : '',
		year: String(item.release_date || item.first_air_date || '').slice(0, 4),
		rating: Math.round((Number(item.vote_average) || 0) * 10) / 10,
		/** Cuántos votos tiene: se usa para dejar afuera lo que no conoce nadie. */
		votes: Number(item.vote_count) || 0,
		popularity: Number(item.popularity) || 0,
		runtime: Number(item.runtime) || Number(item.episode_run_time?.[0]) || 0,
		genres: (item.genres ?? []).map((genre) => genre.name).filter(Boolean),
	};
}

/**
 * Las filas del catálogo.
 *
 * Para sumar SERIES más adelante alcanza con agregar entradas acá (`/tv/...` con mediaType 'tv'):
 * todo el resto (detalle, imágenes y el reproductor) ya trabaja con el tipo de contenido.
 */
const TMDB_ROWS = [
	{title: 'Tendencias de la semana', path: '/trending/movie/week', mediaType: 'movie', minVotes: 300},
	{title: 'Populares', path: '/movie/popular', mediaType: 'movie', minVotes: 300},
	{title: 'Mejor valoradas', path: '/movie/top_rated', mediaType: 'movie', minVotes: 300},
	{title: 'En cartel', path: '/movie/now_playing', mediaType: 'movie', minVotes: 50},
	// Lo que todavía no se estrenó no tiene votos: no se filtra.
	{title: 'Próximamente', path: '/movie/upcoming', mediaType: 'movie', minVotes: 0},
];

/** Con esto se deja afuera lo que no conoce nadie (proyectos chicos, cosas raras). */
const TMDB_MIN_POPULARITY = 15;
/** En la búsqueda se es más permisivo: si buscás algo puntual, tiene que aparecer. */
const TMDB_SEARCH_MIN_VOTES = 20;

async function tmdb(path, params = {}) {
	const url = new URL(`${TMDB_BASE}${path}`);
	url.searchParams.set('language', TMDB_LANGUAGE);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
	try {
		const res = await fetch(url, {headers: {Authorization: `Bearer ${TMDB_TOKEN}`, accept: 'application/json'}});
		if (!res.ok) {
			console.warn('[pelacord] TMDB respondió', res.status, path);
			return null;
		}
		return await res.json();
	} catch (error) {
		console.warn('[pelacord] TMDB no respondió:', String(error));
		return null;
	}
}

/** Las filas del catálogo en un solo pedido, ya filtradas. */
ipcMain.handle('pelacord:tmdb-rows', async () => {
	const data = await Promise.all(TMDB_ROWS.map((row) => tmdb(row.path)));
	const rows = TMDB_ROWS.map((row, index) => {
		const movies = (data[index]?.results ?? [])
			.map((item) => tmdbMovie(item, row.mediaType))
			.filter((movie) => Boolean(movie))
			// Se deja afuera lo que no conoce nadie: proyectos chicos, cosas raras.
			.filter((movie) => movie.votes >= row.minVotes && movie.popularity >= TMDB_MIN_POPULARITY);
		return {title: row.title, movies};
	}).filter((row) => row.movies.length > 0);
	const hero = rows[0]?.movies?.find((movie) => movie.backdrop) ?? rows[0]?.movies?.[0] ?? null;
	return {ok: rows.length > 0, rows, hero};
});

/**
 * Buscar películas por nombre.
 *
 * Se busca en los DOS idiomas y se junta: así da igual si escribís "el padrino" o "the godfather".
 * El español va primero, así los títulos quedan en castellano cuando existen en los dos.
 */
ipcMain.handle('pelacord:tmdb-search', async (_event, query) => {
	const clean = String(query || '').trim();
	if (!clean) return {ok: true, movies: []};
	const [spanish, english] = await Promise.all([
		tmdb('/search/movie', {query: clean, page: 1, include_adult: false}),
		tmdb('/search/movie', {query: clean, page: 1, include_adult: false, language: 'en-US'}),
	]);
	const found = new Map();
	for (const data of [spanish, english]) {
		for (const item of data?.results ?? []) {
			const movie = tmdbMovie(item);
			// En la búsqueda se es permisivo (si buscás algo puntual tiene que aparecer) pero se
			// exige un mínimo de votos para colar basura.
			if (!movie || movie.votes < TMDB_SEARCH_MIN_VOTES || found.has(movie.id)) continue;
			found.set(movie.id, movie);
		}
	}
	// Los más conocidos primero.
	const movies = [...found.values()].sort((a, b) => b.popularity - a.popularity).slice(0, 40);
	return {ok: true, movies};
});

/** El detalle de una película (o serie) con duración y géneros. */
ipcMain.handle('pelacord:tmdb-movie', async (_event, id, mediaType = 'movie') => {
	const movieId = Number(id) || 0;
	if (!movieId) return {ok: false, movie: null};
	const type = mediaType === 'tv' ? 'tv' : 'movie';
	const data = await tmdb(`/${type}/${movieId}`);
	return {ok: Boolean(data), movie: data ? tmdbMovie(data, type) : null};
});

/**
 * Subtítulos: se muestran a pedido (los elige cada persona).
 *
 * El video NO recibe clics a propósito (así no salta publicidad), pero su panel de subtítulos
 * necesita clics de verdad. Así que esto hace el ida y vuelta: cuando se pide, muestra su barra y
 * le devuelve los clics al reproductor para que la persona elija; cuando se apaga, lo vuelve a
 * dejar cerrado y sin clics.
 */
// La película en la tele del mundo 3D: un id para capturar el video del <webview> como stream
// (así se dibuja EN la pantalla de la tele, en vez de un recuadro encima de todo).
ipcMain.handle('pelacord:movie-media-source', (event, viewId) => {
	try {
		const contents = webContents.fromId(Number(viewId));
		if (!contents || contents.isDestroyed()) return null;
		return contents.getMediaSourceId(event.sender);
	} catch (error) {
		console.error('[pelacord] movie media source', String(error));
		return null;
	}
});

ipcMain.handle('pelacord:movie-subtitles', async (_event, viewId, enable) => {
	const guest = webContents.fromId(Number(viewId) || 0);
	if (!guest || guest.getType() !== 'webview') return {ok: false, error: 'No encontré el reproductor.'};
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const js = (code) => guest.executeJavaScript(code).catch(() => null);

	if (!enable) {
		await js('window.__pelacordClicsPermitidos = false; true');
		await js("document.body.style.pointerEvents = 'none'; document.body.style.userSelect = 'none'; true");
		await js("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); true");
		await js(`(() => {
			if (document.getElementById('pelacord-movie-css')) return true;
			const style = document.createElement('style');
			style.id = 'pelacord-movie-css';
			style.textContent = 'media-control-bar, .notflix-controlbar { display: none !important; }';
			document.head.appendChild(style);
			return true;
		})()`);
		return {ok: true};
	}

	// Se muestra su barra y se devuelven los clics, para poder elegir los subtítulos.
	await js("document.getElementById('pelacord-movie-css')?.remove(); true");
	await js('window.__pelacordClicsPermitidos = true; true');
	await js("document.body.style.pointerEvents = 'auto'; document.body.style.userSelect = 'auto'; true");
	await wait(600);
	// Y se abre su panel de subtítulos con un clic de verdad (los sintéticos los ignora).
	const caja = await js(`(() => {
		const el = [...document.querySelectorAll('button')].find((b) => /subtitle settings/i.test(b.getAttribute('aria-label') || ''));
		if (!el) return null;
		const r = el.getBoundingClientRect();
		if (r.width < 2 || r.height < 2) return null;
		return {x: r.left + r.width / 2, y: r.top + r.height / 2};
	})()`);
	if (caja) {
		const x = Math.round(caja.x);
		const y = Math.round(caja.y);
		guest.sendInputEvent({type: 'mouseMove', x, y});
		await wait(100);
		guest.sendInputEvent({type: 'mouseDown', x, y, button: 'left', clickCount: 1});
		await wait(70);
		guest.sendInputEvent({type: 'mouseUp', x, y, button: 'left', clickCount: 1});
	}
	return {ok: true};
});

// ---------- Preview de links (se baja acá porque en el renderer lo bloquea el CORS) ----------

const linkPreviews = new Map();

/** Saca las etiquetas og: del HTML, sin traer un parser de por medio. */
function extractLinkMeta(html, url) {
	const meta = (name) => {
		const patterns = [
			new RegExp(`<meta[^>]+property=["']og:${name}["'][^>]+content=["']([^"']+)["']`, 'i'),
			new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:${name}["']`, 'i'),
			new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']+)["']`, 'i'),
		];
		for (const pattern of patterns) {
			const match = html.match(pattern);
			if (match && match[1]) return match[1];
		}
		return '';
	};
	const decode = (value) =>
		value
			.replace(/&quot;/g, '"')
			.replace(/&#0?39;/g, "'")
			.replace(/&amp;/g, '&')
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.trim();
	const rawTitle = meta('title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
	let image = meta('image');
	if (image.startsWith('//')) image = `https:${image}`;
	else if (image.startsWith('/')) {
		try {
			image = new URL(image, url).toString();
		} catch {
			image = '';
		}
	}
	return {
		url,
		title: decode(rawTitle).slice(0, 160),
		description: decode(meta('description')).slice(0, 300),
		image,
		siteName: decode(meta('site_name')).slice(0, 80),
	};
}

ipcMain.handle('pelacord:link-preview', async (_event, target) => {
	if (typeof target !== 'string' || !/^https?:/i.test(target)) return null;
	if (linkPreviews.has(target)) return linkPreviews.get(target);
	// YouTube no manda og: en el HTML que se baja sin sesión, pero tiene su propia API de datos.
	const YOUTUBE_PATTERN = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/i;

	try {
		const videoId = (target.match(YOUTUBE_PATTERN) || [])[1];
		if (videoId) {
			const info = await net.fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`);
			if (info.ok) {
				const data = await info.json();
				const preview = {
					url: target,
					title: String(data.title || '').slice(0, 160),
					description: String(data.author_name || '').slice(0, 120),
					image: String(data.thumbnail_url || ''),
					siteName: 'YouTube',
				};
				linkPreviews.set(target, preview);
				return preview;
			}
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 6000);
		const response = await net.fetch(target, {redirect: 'follow', signal: controller.signal});
		clearTimeout(timer);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const type = response.headers.get('content-type') || '';
		if (!type.includes('html')) throw new Error('no es HTML');
		// Sólo el principio: alcanza para las etiquetas y no baja un sitio entero.
		const html = (await response.text()).slice(0, 250000);
		const preview = extractLinkMeta(html, target);
		linkPreviews.set(target, preview);
		return preview;
	} catch (error) {
		console.warn('[pelacord] sin preview de', target, String(error));
		linkPreviews.set(target, null);
		return null;
	}
});

// ---------- Compartir archivos (servidos desde el disco, con reanudación) ----------

/** id -> {path, name, size, mime} */
const sharedFiles = new Map();

/**
 * Registro en disco de los adjuntos compartidos.
 *
 * Sin esto, al reiniciar la app el mapa quedaba vacío y TODAS las URLs ya mandadas respondían 404
 * para siempre (se veía en la consola del usuario: "10.243...:7789/file/<id> 404" en bucle).
 * Con el registro, el id sigue vivo mientras el archivo siga en disco.
 */
function sharedFilesIndexPath() {
	return path.join(app.getPath('userData'), 'shared-files.json');
}

function saveSharedFiles() {
	try {
		// Sólo los adjuntos: los assets de perfil (avatar, banner, marco, partículas) ya se guardan
		// aparte y con ids fijos.
		const entries = [...sharedFiles.entries()]
			.filter(([id]) => !PROFILE_ASSETS.includes(id))
			.slice(-500)
			.map(([id, file]) => ({id, ...file}));
		fs.writeFileSync(sharedFilesIndexPath(), JSON.stringify(entries));
	} catch {
		// si no se puede guardar, se sigue igual
	}
}

function restoreSharedFiles() {
	try {
		const entries = JSON.parse(fs.readFileSync(sharedFilesIndexPath(), 'utf8'));
		let restored = 0;
		for (const entry of Array.isArray(entries) ? entries : []) {
			if (!entry?.id || !entry.path || !fs.existsSync(entry.path)) continue;
			sharedFiles.set(entry.id, {path: entry.path, name: entry.name, mime: entry.mime, size: entry.size});
			restored += 1;
		}
		if (restored > 0) console.log(`[pelacord] adjuntos compartidos restaurados: ${restored}`);
	} catch {
		// sin registro: no pasa nada
	}
}

function localAddress() {
	// La red de verdad de la casa; nunca ZeroTier, Hamachi ni placas de máquinas virtuales (con una
	// de esas los demás no podían bajar la foto ni los archivos, y si era ZeroTier todo iba lentísimo).
	const all = localInterfaces();
	const candidatas = all.filter((entry) => !entry.isVirtual && !entry.address.startsWith('169.254.'));
	return (candidatas[0] ?? all[0])?.address ?? '127.0.0.1';
}

// ---------- Proxy de audio (música de la Jam) ----------
//
// El audio NO se le pasa al reproductor como URL de YouTube: se sirve desde acá. Dos motivos reales:
//
// 1. Esas URLs se firman para una IPv4 (viene "ip=..." adentro). Si Chromium las pide por IPv6
//    responde 403 — y por eso la música andaba "a veces sí, a veces no". Acá se baja SIEMPRE por
//    IPv4, así que el 403 no puede pasar.
// 2. El <audio> de la app la necesita cross-origin con CORS, y googlevideo no manda las cabeceras
//    de CORS: el elemento quedaba SIN NINGUNA FUENTE ("NotSupportedError: The element has no
//    supported sources"). Servido desde localhost con CORS, el reproductor lo toma como propio.
//
// Además, si la URL venció, acá se vuelve a resolver sola y se reintenta (antes se cortaba la música).

/** token -> {target: link de YouTube, source: URL directa y cabeceras de audio} */
const audioStreams = new Map();

async function resolveAudioUrl(target) {
	const value = String(target || '').trim();
	if (!value) return null;
	const url = /^https?:/i.test(value) ? value : `https://www.youtube.com/watch?v=${value}`;
	// Opus (webm) primero: es la mejor calidad que da YouTube (~160 kbps); m4a (AAC 128) de respaldo.
	const format = 'bestaudio[acodec=opus][protocol=https]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/best[protocol=https]';
	const base = ['-4', '-f', format, '--dump-single-json', '--no-playlist', '--no-warnings', url];
	// Primero con el cliente por defecto. Si YouTube lo rechaza (pasa cuando cambian las reglas y
	// sale 403), se prueba con el cliente "android_vr", que es el que quedó funcionando cuando el
	// otro falla (verificado a mano: web_safari, tv y web_embedded NO sirven, piden tokens extra).
	// Antes, si fallaba la primera, el reproductor recibía un 502 y la música no arrancaba.
	const intentos = [base, [...base, '--extractor-args', 'youtube:player_client=android_vr']];
	let ultimoError = '';
	for (const args of intentos) {
		const result = await runYtDlp(args, 30000);
		if (result.ok) {
			try {
				const info = JSON.parse(result.output);
				if (typeof info.url === 'string' && info.url.startsWith('https://')) return {url: info.url, headers: info.http_headers};
			} catch {
				ultimoError = 'yt-dlp devolvió una respuesta inválida';
			}
			continue;
		}
		ultimoError = result.error || '';
	}
	console.warn('[pelacord] no se pudo sacar el audio:', ultimoError || 'sin URL');
	return null;
}

const AUDIO_USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** Baja una URL de audio y la escribe en la respuesta. Devuelve true si salió bien. */
function pipeAudio({url, headers: sourceHeaders}, req, res, onStatus) {
	return new Promise((resolve) => {
		const headers = {'User-Agent': AUDIO_USER_AGENT};
		for (const name of ['User-Agent', 'Accept', 'Accept-Language', 'Referer', 'Origin']) {
			if (typeof sourceHeaders?.[name] === 'string') headers[name] = sourceHeaders[name];
		}
		if (req.headers.range) headers.Range = req.headers.range;
		let terminado = false;
		const terminar = (valor) => {
			if (terminado) return;
			terminado = true;
			resolve(valor);
		};
		const upstream = https.get(url, {headers, family: 4}, (remote) => {
			onStatus(remote.statusCode || 0);
			if (remote.statusCode !== 200 && remote.statusCode !== 206) {
				remote.resume();
				terminar(false);
				return;
			}
			const responseHeaders = {
				'Content-Type': remote.headers['content-type'] || 'audio/mp4',
				'Accept-Ranges': 'bytes',
			};
			for (const name of ['content-length', 'content-range']) {
				if (remote.headers[name] !== undefined) responseHeaders[name] = remote.headers[name];
			}
			res.writeHead(remote.statusCode, responseHeaders);
			void pipeline(remote, res).then(() => terminar(true), () => terminar(false));
		});
		res.once('close', () => upstream.destroy());
		upstream.on('error', () => terminar(false));
		upstream.setTimeout(30000, () => upstream.destroy());
	});
}

/** Sirve el audio de un tema. Si la URL venció, la resuelve de nuevo y reintenta una vez. */
async function serveAudio(token, req, res) {
	try {
		const entry = audioStreams.get(token);
		if (!entry) {
			res.writeHead(404);
			res.end();
			return;
		}
		if (entry.cachedId) {
			if (await pipeServerSong(entry.cachedId, req, res)) return;
			if (res.headersSent || res.destroyed) return;
			// El servidor no lo tiene más (o no responde): se sigue por YouTube como siempre.
			entry.cachedId = null;
			entry.source = await resolveAndShare(entry.target);
			if (!entry.source) {
				res.writeHead(502).end();
				return;
			}
		}
		let status = 0;
		const previous = entry.source;
		const ok = await pipeAudio(previous, req, res, (code) => {
			status = code;
		});
		if (ok || res.destroyed) return;
		console.warn(`[pelacord] el audio respondió ${status}: se resuelve de nuevo`);
		// OJO: si ya se mandaron las cabeceras NO se puede reintentar (tiraría
		// "Cannot write headers after they are sent" y eso ROMPE EL PROCESO PRINCIPAL: salía la
		// ventana de "A JavaScript error occurred in the main process"). Se corta y listo: el
		// reproductor se da cuenta del error y vuelve a pedir el audio (ver el reintento en la app).
		if (res.headersSent) {
			res.end();
			return;
		}
		entry.refresh ??= (entry.source !== previous ? Promise.resolve(entry.source) : resolveAudioUrl(entry.target)).then((source) => {
			if (source) {
				entry.source = source;
				// La guardada ya no sirve (por eso falló): se reemplaza por la nueva.
				rememberAudioSource(String(entry.target || '').trim(), source);
			} else {
				audioSourceCache.delete(String(entry.target || '').trim());
			}
			return source;
		}).finally(() => { entry.refresh = null; });
		const fresh = await entry.refresh;
		if (res.destroyed) return;
		if (!fresh) {
			if (!res.headersSent) {
				res.writeHead(502);
				res.end();
			}
			return;
		}
		const retry = await pipeAudio(fresh, req, res, () => {});
		if (!retry && !res.headersSent) {
			res.writeHead(502);
			res.end();
		}
	} catch (error) {
		// Un manejador de HTTP NUNCA puede tirar: si tira, se cae la app entera.
		console.error('[pelacord] error sirviendo audio', String(error));
		try {
			if (!res.headersSent) res.writeHead(500);
			res.end();
		} catch {
			// ya estaba cerrada
		}
	}
}

async function handleFileRequest(req, res) {
	try {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'Range');
		res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, {Allow: 'GET, HEAD, OPTIONS'}).end();
			return;
		}
		const peerHost = /^p-([\w-]{1,80})\.localhost(?::\d+)?$/i.exec(String(req.headers.host || ''));
		if (peerHost && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
			proxyPeerFile(peerHost[1], req, res);
			return;
		}
		const pathname = new URL(req.url, 'http://localhost').pathname;
		const audio = /^\/audio\/(.+)$/.exec(pathname);
		if (audio && req.socket.remoteAddress === '127.0.0.1' && req.method === 'GET') {
			await serveAudio(audio[1], req, res);
			return;
		}
		const match = /^\/file\/(.+)$/.exec(pathname);
		const file = match ? sharedFiles.get(match[1]) : null;
		const stat = file ? await fs.promises.stat(file.path).catch(() => null) : null;
		if (!stat?.isFile()) {
			res.writeHead(404);
			res.end();
			return;
		}
		res.setHeader('Accept-Ranges', 'bytes');
		res.setHeader('Content-Type', file.mime || 'application/octet-stream');
		res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.name)}"`);
		let start = 0;
		let end = stat.size - 1;
		if (req.headers.range) {
			const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
			if (range?.[1]) {
				start = Number(range[1]);
				if (range[2]) end = Math.min(Number(range[2]), end);
			} else if (range?.[2]) {
				start = Math.max(0, stat.size - Number(range[2]));
			} else {
				start = stat.size;
			}
			if (start > end) {
				res.writeHead(416, {'Content-Range': `bytes */${stat.size}`}).end();
				return;
			}
			res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
		}
		res.writeHead(req.headers.range ? 206 : 200, {'Content-Length': end - start + 1});
		if (req.method === 'HEAD' || stat.size === 0) res.end();
		else await pipeline(fs.createReadStream(file.path, {start, end}), res);
	} catch (error) {
		if (res.destroyed) return;
		console.warn('[pelacord] error sirviendo archivo:', error.message);
		if (res.headersSent) res.destroy();
		else res.writeHead(500).end();
	}
}

ipcMain.handle('pelacord:file-endpoint', async () => {
	// OJO: si el servidor de archivos todavía no terminó de escuchar, el puerto es 0. Devolver 0
	// hacía que las fotos y los adjuntos de este equipo NO cargaran para los demás (la URL quedaba
	// sin puerto y el navegador caía en "descargar" en vez de mostrar la imagen). Se espera un toque.
	for (let intento = 0; intento < 60 && !listenPort; intento++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return {host: localAddress(), port: listenPort};
});

ipcMain.handle('pelacord:share-file', (_event, payload) => {
	const {filePath, name, mime, size} = payload ?? {};
	if (!filePath || !fs.existsSync(filePath)) return null;
	const id = crypto.randomUUID();
	sharedFiles.set(id, {path: filePath, name: name || path.basename(filePath), mime: mime || '', size: size || fs.statSync(filePath).size});
	saveSharedFiles();
	return id;
});

ipcMain.handle('pelacord:share-buffer', (_event, payload) => {
	const {name, mime, data} = payload ?? {};
	if (!name || !data) return null;
	try {
		const dir = path.join(app.getPath('userData'), 'shared-files');
		fs.mkdirSync(dir, {recursive: true});
		const safe = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
		const filePath = path.join(dir, `${crypto.randomUUID()}-${safe}`);
		fs.writeFileSync(filePath, Buffer.from(data));
		const id = crypto.randomUUID();
		sharedFiles.set(id, {path: filePath, name: safe, mime: mime || '', size: fs.statSync(filePath).size});
		saveSharedFiles();
		return id;
	} catch (error) {
		console.error('[pelacord] share-buffer error', String(error));
		return null;
	}
});

/** Soundboard: si este equipo ya tiene guardado un archivo compartido (propio o bajado de otro). */
ipcMain.handle('pelacord:has-shared-file', (_event, id) => {
	const file = typeof id === 'string' ? sharedFiles.get(id) : null;
	return Boolean(file && fs.existsSync(file.path));
});

/**
 * Soundboard: guarda una copia de un archivo bajado de otro peer CON EL MISMO id, y lo sirve.
 * Así cada uno que tiene un sonido se lo puede pasar a los demás aunque el que lo subió esté apagado.
 */
ipcMain.handle('pelacord:cache-shared-file', (_event, payload) => {
	const {id, name, mime, data} = payload ?? {};
	if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id) || !data) return false;
	if (sharedFiles.has(id) && fs.existsSync(sharedFiles.get(id).path)) return true;
	try {
		const dir = path.join(app.getPath('userData'), 'shared-files');
		fs.mkdirSync(dir, {recursive: true});
		const safe = String(name || 'sonido').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120);
		const filePath = path.join(dir, `${id}-${safe}`);
		fs.writeFileSync(filePath, Buffer.from(data));
		sharedFiles.set(id, {path: filePath, name: safe, mime: mime || '', size: fs.statSync(filePath).size});
		saveSharedFiles();
		return true;
	} catch (error) {
		console.error('[pelacord] cache-shared-file error', String(error));
		return false;
	}
});

ipcMain.handle('pelacord:open-path', async (_event, target) => {
	if (typeof target === 'string') await shell.openPath(target);
});

// ---------- Assets propios del perfil (avatar y banner, persistentes) ----------
//
// Un GIF animado se sirve desde el servidor P2P en vez de viajar como data URL en cada
// mensaje de presencia: así se conserva la animación y el mensaje queda liviano.
// Los ids "avatar" y "banner" son estables y los archivos se guardan en userData para
// sobrevivir reinicios (si no, al reiniciar se rompían para los demás).
const PROFILE_ASSETS = ['avatar', 'banner', 'particle', 'deco'];

function profileAssetDirectory() {
	return path.join(app.getPath('userData'), 'profile-assets');
}

function assetMime(filePath) {
	if (/\.gif$/i.test(filePath)) return 'image/gif';
	if (/\.png$/i.test(filePath)) return 'image/png';
	if (/\.jpe?g$/i.test(filePath)) return 'image/jpeg';
	return 'image/webp';
}

/**
 * Las versiones anteriores (0.1.5 a 0.1.9) guardaban sólo el avatar en userData/avatar.
 * Se migra una vez para que al actualizar no se pierda la foto.
 */
function migrateLegacyAvatar() {
	try {
		const legacy = path.join(app.getPath('userData'), 'avatar');
		const files = fs.readdirSync(legacy).filter((name) => name.startsWith('avatar.'));
		if (files.length === 0) return;
		const dir = profileAssetDirectory();
		fs.mkdirSync(dir, {recursive: true});
		const target = path.join(dir, files[0]);
		if (!fs.existsSync(target)) {
			fs.copyFileSync(path.join(legacy, files[0]), target);
			console.log('[pelacord] avatar migrado a la carpeta nueva');
		}
	} catch {
		// nada que migrar
	}
}

function registerSavedProfileAssets() {	try {
		const dir = profileAssetDirectory();
		let restored = 0;
		for (const name of fs.readdirSync(dir)) {
			const match = /^(avatar|banner|particle|deco)\.(gif|webp|png|jpe?g)$/i.exec(name);
			if (!match) continue;
			const filePath = path.join(dir, name);
			sharedFiles.set(match[1], {
				path: filePath,
				name,
				mime: assetMime(name),
				size: fs.statSync(filePath).size,
			});
			restored += 1;
		}
		if (restored > 0) console.log(`[pelacord] assets de perfil restaurados: ${restored}`);
	} catch {
		// sin assets guardados: no pasa nada
	}
}

/**
 * Sube una imagen del perfil (foto, banner, partícula, marco) al servidor y devuelve su URL.
 * Desde el servidor la ven todos aunque esta PC esté apagada. null si no se pudo.
 */
function uploadProfileAsset(kind, filePath, mime) {
	if (!myPeerId || !serverAuthed()) return Promise.resolve(null);
	return new Promise((resolve) => {
		let size = 0;
		try {
			size = fs.statSync(filePath).size;
		} catch {
			resolve(null);
			return;
		}
		const request = serverRequest(`/assets/${encodeURIComponent(myPeerId)}/${kind}`, {
			method: 'PUT',
			timeout: 20000,
			headers: {'content-type': mime, 'content-length': String(size)},
		});
		request.on('response', (response) => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', (chunk) => { text += chunk; });
			response.on('end', () => {
				try {
					const value = JSON.parse(text);
					resolve(response.statusCode === 200 && typeof value.path === 'string' ? new URL(value.path, serverConfig.url).toString() : null);
				} catch {
					resolve(null);
				}
			});
		});
		request.on('timeout', () => request.destroy());
		request.on('error', () => resolve(null));
		fs.createReadStream(filePath).on('error', () => request.destroy()).pipe(request);
	});
}

/** Sube las imágenes del perfil que ya estaban guardadas en esta PC (perfiles de antes). */
ipcMain.handle('pelacord:sync-profile-assets', async () => {
	const urls = {};
	for (const kind of PROFILE_ASSETS) {
		const file = sharedFiles.get(kind);
		if (!file) continue;
		const url = await uploadProfileAsset(kind, file.path, file.mime);
		if (url) urls[kind] = url;
	}
	return urls;
});

ipcMain.handle('pelacord:share-profile-asset', async (_event, payload) => {
	const {kind, name, mime, data} = payload ?? {};
	if (!PROFILE_ASSETS.includes(kind) || !data) return false;
	try {
		const dir = profileAssetDirectory();
		fs.mkdirSync(dir, {recursive: true});
		// Se borra la versión anterior de ese asset (puede tener otra extensión).
		for (const existing of fs.readdirSync(dir)) {
			if (existing.startsWith(`${kind}.`)) {
				try {
					fs.unlinkSync(path.join(dir, existing));
				} catch {
					// se ignora
				}
			}
		}
		const animated = mime === 'image/gif' || /\.gif$/i.test(String(name ?? ''));
		const ext = animated ? 'gif' : 'webp';
		const fileName = `${kind}.${ext}`;
		const filePath = path.join(dir, fileName);
		fs.writeFileSync(filePath, Buffer.from(data));
		const savedMime = animated ? 'image/gif' : mime || 'image/webp';
		sharedFiles.set(kind, {
			path: filePath,
			name: fileName,
			mime: savedMime,
			size: fs.statSync(filePath).size,
		});
		// También al servidor: así se ve aunque esta PC esté apagada. Si no se puede, queda por P2P.
		const url = await uploadProfileAsset(kind, filePath, savedMime);
		return url ? {ok: true, url} : true;
	} catch (error) {
		console.error('[pelacord] share-profile-asset error', String(error));
		return false;
	}
});

// ---------- Cache temporal de videos (se reproducen y se borran solos) ----------

function mediaDirectory() {
	return path.join(app.getPath('temp'), 'pelacord-media');
}

function cleanupMediaCache() {
	const dir = mediaDirectory();
	const maxAge = 3 * 24 * 60 * 60 * 1000;
	const now = Date.now();
	try {
		for (const entry of fs.readdirSync(dir)) {
			try {
				const filePath = path.join(dir, entry);
				if (now - fs.statSync(filePath).mtimeMs > maxAge) fs.rmSync(filePath, {force: true});
			} catch {
				// ignore
			}
		}
	} catch {
		// sin carpeta
	}
}

function registerMediaProtocol() {
	const dir = mediaDirectory();
	const peersDir = peerAvatarDirectory();
	fs.mkdirSync(dir, {recursive: true});
	fs.mkdirSync(peersDir, {recursive: true});
	cleanupMediaCache();
	protocol.handle('pelacord-media', (request) => {
		const url = new URL(request.url);
		const name = path.basename(decodeURIComponent(url.pathname));
		// pelacord-media://peer/<archivo> sirve las fotos de perfil guardadas de los demás.
		const base = url.hostname === 'peer' ? peersDir : dir;
		const filePath = path.join(base, name);
		if (!name || !fs.existsSync(filePath)) return new Response('No encontrado', {status: 404});
		return net.fetch(pathToFileURL(filePath).toString());
	});
}

/** Fotos de perfil de los demás, guardadas en disco para que sigan viéndose offline. */
function peerAvatarDirectory() {
	return path.join(app.getPath('userData'), 'peer-avatars');
}

ipcMain.handle('pelacord:cache-avatar', async (_event, payload) => {
	const {peerId, url, kind} = payload ?? {};
	if (!peerId || typeof url !== 'string' || !/^https?:/i.test(url)) return null;
	try {
		const dir = peerAvatarDirectory();
		fs.mkdirSync(dir, {recursive: true});
		const client = url.startsWith('https') ? https : http;
		const safeId = String(peerId).replace(/[^a-zA-Z0-9_-]/g, '_');
		const safeKind = kind === 'banner' || kind === 'deco' || kind === 'particle' ? kind : 'avatar';
		const result = await new Promise((resolve, reject) => {
			client
				.get(url, (response) => {
					if (response.statusCode !== 200) {
						reject(new Error(`HTTP ${response.statusCode}`));
						return;
					}
					const type = String(response.headers['content-type'] ?? '');
					const extension = type.includes('gif') ? 'gif' : type.includes('png') ? 'png' : 'webp';
					const name = `${safeId}-${safeKind}.${extension}`;
					const target = path.join(dir, name);
					const out = fs.createWriteStream(target);
					response.on('error', reject);
					out.on('error', reject);
					out.on('finish', () => out.close(() => resolve(name)));
					response.pipe(out);
				})
				.on('error', reject);
		});
		return `pelacord-media://peer/${result}`;
	} catch {
		return null;
	}
});

// ---------- Notificaciones de Windows y globito en la barra ----------

/**
 * Windows necesita que el AppUserModelID coincida con el del acceso directo para que las
 * notificaciones aparezcan con el nombre y el ícono de la app (no como "Electron").
 *
 * Las pruebas de desarrollo (electron.exe) usan OTRO id: si comparten el de la app instalada,
 * Windows termina mostrando la app como "Electron" en el buscador y en el menú Inicio.
 */
const APP_USER_MODEL_ID = app.isPackaged ? 'app.pelacord.desktop' : 'app.pelacord.dev';
app.setAppUserModelId(APP_USER_MODEL_ID);

/**
 * Baja la foto de quien manda el mensaje para usarla como ícono de la notificación.
 *
 * El renderer manda además `iconDataUrl` (un PNG ya convertido): eso es lo primero que se usa,
 * porque `nativeImage` no sabe leer GIF y los avatares animados caían al ícono de la app.
 * Se cachea por URL (la imagen no cambia).
 */
const notificationIcons = new Map();

async function fetchNotificationIcon(url) {
	if (!url || typeof url !== 'string' || !/^https?:/i.test(url)) return null;
	if (notificationIcons.has(url)) return notificationIcons.get(url);
	try {
		const response = await net.fetch(url);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
		if (image.isEmpty()) throw new Error('formato no soportado');
		notificationIcons.set(url, image);
		return image;
	} catch (error) {
		console.warn('[pelacord] no se pudo bajar la foto para la notificación:', String(error));
		return null;
	}
}

ipcMain.on('pelacord:notify', (_event, payload) => {
	const {title, body, channelId, silent, iconUrl, iconDataUrl} = payload ?? {};
	if (!title && !body) return;
	void (async () => {
		try {
			const fromDataUrl =
				typeof iconDataUrl === 'string' && iconDataUrl.startsWith('data:image/')
					? nativeImage.createFromDataURL(iconDataUrl)
					: null;
			const icon = (fromDataUrl && !fromDataUrl.isEmpty() ? fromDataUrl : null) ?? (await fetchNotificationIcon(iconUrl));
			const notification = new Notification({
				title: String(title ?? 'Pelacord'),
				body: String(body ?? ''),
				silent: Boolean(silent),
				icon: icon ?? appIconPath() ?? undefined,
			});
			notification.on('click', () => {
				if (!mainWindow || mainWindow.isDestroyed()) return;
				if (mainWindow.isMinimized()) mainWindow.restore();
				mainWindow.show();
				mainWindow.focus();
				sendToRenderer('pelacord:notification-click', {channelId});
			});
			notification.show();
		} catch (error) {
			console.error('[pelacord] notify error', String(error));
		}
	})();
});

// ---------- Atajos globales (funcionan aunque la app no tenga el foco) ----------

/** Acciones que se pueden disparar con un atajo. */
const HOTKEY_ACTIONS = ['mute', 'deafen', 'shareScreen', 'shareFocused'];
/** Atajos registrados ahora, para poder darlos de baja al cambiarlos. */
let registeredHotkeys = [];
let windowsHotkeys;
let recordingHotkey = false;

function fireHotkey(action) {
	if (!recordingHotkey) sendToRenderer('pelacord:hotkey', {action});
}

function registerHotkeys(bindings) {
	const entries = (Array.isArray(bindings) ? bindings : []).filter((entry) =>
		HOTKEY_ACTIONS.includes(entry?.action) && typeof entry.accelerator === 'string' && entry.accelerator);
	if (process.platform === 'win32') {
		// Leer el estado de la tecla no reserva el atajo para PelaCord: Discord lo sigue recibiendo.
		try {
			windowsHotkeys ??= require('./windows-hotkeys.cjs').createWindowsHotkeys(fireHotkey);
			windowsHotkeys.setPaused(recordingHotkey);
			return windowsHotkeys.setBindings(entries);
		} catch (error) {
			console.warn('[pelacord] no se pudo cargar el lector de atajos:', error.message);
			return entries;
		}
	}
	for (const accelerator of registeredHotkeys) {
		try {
			globalShortcut.unregister(accelerator);
		} catch {
			// se ignora
		}
	}
	registeredHotkeys = [];
	const failed = [];
	for (const {action, accelerator} of entries) {
		try {
			// No se trae la ventana al frente: el atajo tiene que funcionar sin robar el foco
			// (si no, "compartir la ventana enfocada" no tendría sentido).
			const ok = globalShortcut.register(accelerator, () => fireHotkey(action));
			if (ok) registeredHotkeys.push(accelerator);
			else failed.push({action, accelerator});
		} catch {
			failed.push({action, accelerator});
		}
	}
	return failed;
}

ipcMain.handle('pelacord:set-hotkeys', (_event, bindings) => registerHotkeys(bindings));
ipcMain.on('pelacord:recording-hotkey', (event, recording) => {
	if (event.sender !== mainWindow?.webContents) return;
	recordingHotkey = recording === true;
	windowsHotkeys?.setPaused(recordingHotkey);
});

/** Colores de la barra de título, para que siga el tema elegido. */
/** Botones propios de la ventana. Cerrar hace lo mismo que la X nativa: esconde en la bandeja. */
ipcMain.on('pelacord:window-control', (_event, action) => {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (action === 'minimize') mainWindow.minimize();
	else if (action === 'maximize') {
		if (mainWindow.isMaximized()) mainWindow.unmaximize();
		else mainWindow.maximize();
	} else if (action === 'close') mainWindow.close();
});

ipcMain.handle('pelacord:window-maximized', () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()));

ipcMain.on('pelacord:set-titlebar', (_event, payload) => {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	// Ya no hay botones nativos (ver WindowControls): no hay nada que pintar.
	return;
	const {color, symbolColor} = payload ?? {};
	try {
		mainWindow.setTitleBarOverlay({
			color: color || '#1a181e',
			symbolColor: symbolColor || '#b1acbb',
			height: 40,
		});
	} catch (error) {
		console.error('[pelacord] titlebar error', String(error));
	}
});

/** Globito (overlay icon) sobre el ícono de la barra de tareas: el típico puntito rojo. */ipcMain.on('pelacord:badge', (_event, payload) => {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	const {dataUrl, description} = payload ?? {};
	try {
		if (!dataUrl) {
			mainWindow.setOverlayIcon(null, '');
			return;
		}
		const image = nativeImage.createFromDataURL(String(dataUrl));
		if (image.isEmpty()) return;
		mainWindow.setOverlayIcon(image, String(description ?? 'Mensajes sin leer'));
	} catch (error) {
		console.error('[pelacord] badge error', String(error));
	}
});

// ---------- Actualizaciones (electron-updater) ----------

/**
 * URL del feed SIN la API de GitHub: `releases/latest/download` siempre apunta a la última
 * release y lo sirve el CDN. La API de GitHub permite sólo 60 pedidos/hora, así que usarla
 * con chequeos seguidos hacía que la cuota se agotara y las actualizaciones no llegaran.
 */
const UPDATE_FEED_URL =
	process.env.PELACORD_UPDATE_URL || 'https://github.com/balti4152/pelacord/releases/latest/download';

/**
 * Cada cuánto se vuelve a chequear MIENTRAS la app está abierta (1 minuto), así una versión
 * nueva aparece sola sin tener que cerrar y volver a abrir. Si un chequeo falla, el intervalo
 * se duplica hasta 30 minutos para no golpear de más. Además se chequea siempre al iniciar.
 */
const UPDATE_INTERVAL_MS = Number(process.env.PELACORD_UPDATE_INTERVAL || 60000);
/**
 * Tope del backoff. Se deja bajo a propósito: un 404 suele ser transitorio (la release
 * todavía se estaba subiendo), así que conviene reintentar pronto y no esperar media hora.
 */
const UPDATE_MAX_INTERVAL_MS = 300000;

/** Deja un registro en userData para poder diagnosticar si algo falla. */
function logUpdater(message) {
	console.log(`[pelacord] ${message}`);
	try {
		const file = path.join(app.getPath('userData'), 'updater.log');
		fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
	} catch {
		// si no se puede escribir, no pasa nada
	}
}

function setupUpdater() {
	if (!autoUpdater) return;
	// El feed va por el CDN (sin API): se puede chequear seguido sin agotar la cuota.
	try {
		autoUpdater.setFeedURL({provider: 'generic', url: UPDATE_FEED_URL});
	} catch (error) {
		console.error('[pelacord] setFeedURL error', String(error));
	}
	autoUpdater.autoDownload = true;
	autoUpdater.autoInstallOnAppQuit = true;
	const send = (payload) => sendToRenderer('pelacord:update-status', payload);
	autoUpdater.on('checking-for-update', () => send({state: 'checking'}));
	autoUpdater.on('update-available', (info) => {
		logUpdater(`actualización disponible: ${info?.version}`);
		send({state: 'available', version: info?.version});
	});
	autoUpdater.on('update-not-available', (info) => {
		logUpdater(`al día (última: ${info?.version ?? '?'})`);
		send({state: 'none'});
	});
	autoUpdater.on('download-progress', (progress) => send({state: 'downloading', percent: Math.round(progress?.percent ?? 0)}));
	autoUpdater.on('update-downloaded', (info) => {
		logUpdater(`descargada: ${info?.version}`);
		send({state: 'downloaded', version: info?.version});
	});
	autoUpdater.on('error', (error) => {
		logUpdater(`error: ${String(error?.message ?? error)}`);
		send({state: 'error', error: String(error?.message ?? error)});
	});
	if (!app.isPackaged) {
		logUpdater('sin chequear: la app no está empaquetada (modo dev)');
		return;
	}

	let downloading = false;
	let loop = null;

	autoUpdater.on('update-available', () => {
		downloading = true;
	});
	autoUpdater.on('update-downloaded', () => {
		downloading = false;
		// Ya está descargada: se deja de chequear (queda el cartel de "Reiniciar").
		if (loop) loop.stop();
	});
	autoUpdater.on('error', () => {
		downloading = false;
	});

	// Chequeo periódico mientras la app está abierta: una versión nueva aparece sola.
	loop = startUpdateLoop({
		task: () => autoUpdater.checkForUpdates(),
		interval: UPDATE_INTERVAL_MS,
		maxInterval: UPDATE_MAX_INTERVAL_MS,
		delay: 5000,
		shouldSkip: () => downloading,
		log: () => logUpdater('chequeando…'),
	});
	app.on('before-quit', () => loop.stop());
}

ipcMain.handle('pelacord:check-update', async () => {
	if (!autoUpdater || !app.isPackaged) return {ok: false, error: 'solo en la app instalada'};
	try {
		await autoUpdater.checkForUpdates();
		return {ok: true};
	} catch (error) {
		return {ok: false, error: String(error?.message ?? error)};
	}
});

ipcMain.handle('pelacord:get-login-item', () => loginItemEnabled());

ipcMain.handle('pelacord:set-login-item', (_event, enabled) => {
	setLoginItem(Boolean(enabled));
	return loginItemEnabled();
});

ipcMain.handle('pelacord:install-update', () => {
	if (!autoUpdater) return false;
	try {
		// Hay que salir de verdad: si no, el cierre sólo esconde la ventana.
		isQuitting = true;
		// Silencioso y volviendo a abrir la app sola: el usuario no ve el instalador.
		autoUpdater.quitAndInstall(true, true);
		return true;
	} catch {
		return false;
	}
});

ipcMain.handle('pelacord:cache-media', async (_event, payload) => {	const {url, name} = payload ?? {};
	if (!url || !name) return {ok: false, error: 'datos'};
	const dir = mediaDirectory();
	fs.mkdirSync(dir, {recursive: true});
	const safe = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
	const target = path.join(dir, safe);
	if (fs.existsSync(target) && fs.statSync(target).size > 0) return {ok: true, name: safe};
	try {
		const client = url.startsWith('https') ? https : http;
		await new Promise((resolve, reject) => {
			client
				.get(url, (response) => {
					if (response.statusCode !== 200 && response.statusCode !== 206) {
						reject(new Error(`HTTP ${response.statusCode}`));
						return;
					}
					const out = fs.createWriteStream(target);
					response.on('error', reject);
					out.on('error', reject);
					out.on('finish', () => out.close(() => resolve()));
					response.pipe(out);
				})
				.on('error', reject);
		});
		return {ok: true, name: safe};
	} catch (error) {
		try {
			fs.rmSync(target, {force: true});
		} catch {
			// ignore
		}
		return {ok: false, error: String(error)};
	}
});

const activeDownloads = new Map();

ipcMain.handle('pelacord:cancel-download', (_event, id) => {
	const entry = activeDownloads.get(id);
	if (!entry) return false;
	entry.cancelled = true;
	try {
		entry.request?.destroy();
	} catch {
		// ignore
	}
	return true;
});

ipcMain.handle('pelacord:download-file', async (_event, payload) => {
	const {url, name, size, id, attachmentId} = payload ?? {};
	if (!/^https?:\/\//i.test(url || '') || !name || typeof id !== 'string') return {ok: false, error: 'Datos de descarga inválidos'};
	const dir = app.getPath('downloads');
	const cleanName = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 180) || 'archivo';
	const safe = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleanName) ? `_${cleanName}` : cleanName;
	const key = crypto.createHash('sha256').update(String(attachmentId || url)).digest('hex').slice(0, 24);
	const part = path.join(dir, `.pelacord-${key}.part`);
	if (activeDownloads.has(id) || [...activeDownloads.values()].some((entry) => entry.part === part)) {
		return {ok: false, error: 'El archivo ya se está descargando'};
	}
	const entry = {request: null, part, cancelled: false};
	activeDownloads.set(id, entry);
	const progress = (extra) => sendToRenderer('pelacord:download-progress', {id, name: safe, ...extra});
	try {
		fs.mkdirSync(dir, {recursive: true});
		const startSize = fs.existsSync(part) ? fs.statSync(part).size : 0;
		progress({received: startSize, total: size || 0, speed: 0});
		await new Promise((resolve, reject) => {
			const client = url.startsWith('https') ? https : http;
			const request = client.get(url, {headers: startSize > 0 ? {Range: `bytes=${startSize}-`} : {}}, (response) => {
				const rangeHeader = response.headers['content-range'] || '';
				if (response.statusCode === 416 && startSize > 0 && rangeHeader === `bytes */${startSize}` && size === startSize) {
					response.resume();
					resolve();
					return;
				}
				if (response.statusCode !== 200 && response.statusCode !== 206) {
					response.resume();
					reject(new Error(`HTTP ${response.statusCode}`));
					return;
				}
				const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(rangeHeader);
				const partial = response.statusCode === 206;
				if (partial && (!range || Number(range[1]) !== startSize || Number(range[2]) + 1 !== Number(range[3]))) {
					response.resume();
					reject(new Error('El servidor devolvió un rango incompleto'));
					return;
				}
				const total = partial ? Number(range[3]) : Number(response.headers['content-length'] ?? size ?? 0);
				const out = fs.createWriteStream(part, {flags: partial && startSize > 0 ? 'a' : 'w'});
				let received = partial ? startSize : 0;
				let lastEmit = Date.now();
				let lastBytes = received;
				response.on('data', (chunk) => {
					received += chunk.length;
					const now = Date.now();
					if (now - lastEmit >= 300) {
						const speed = (received - lastBytes) / ((now - lastEmit) / 1000);
						progress({received, total, speed});
						lastEmit = now;
						lastBytes = received;
					}
				});
				void pipeline(response, out).then(() => {
					if (total && received !== total) reject(new Error('La descarga quedó incompleta'));
					else resolve();
				}, reject);
			});
			entry.request = request;
			request.setTimeout(12000, () => request.destroy(new Error('El equipo remoto no respondió')));
			request.on('error', reject);
		});
		if (entry.cancelled) throw new Error('Descarga cancelada');
		let target = path.join(dir, safe);
		const ext = path.extname(safe);
		let counter = 1;
		while (fs.existsSync(target)) target = path.join(dir, `${path.basename(safe, ext)} (${counter++})${ext}`);
		fs.renameSync(part, target);
		const bytes = fs.statSync(target).size;
		progress({received: bytes, total: bytes, done: true, path: target});
		return {ok: true, path: target};
	} catch (error) {
		if (entry.cancelled) {
			// Cancelar a propósito: se borra el temporal.
			try {
				fs.rmSync(part, {force: true});
			} catch {
				// ignore
			}
			progress({cancelled: true});
			return {ok: false, cancelled: true};
		}
		// Se cortó (red, etc.): se CONSERVA el .part para poder reanudar.
		const resumable = fs.existsSync(part);
		progress({error: error.message, resumable});
		return {ok: false, error: error.message, resumable};
	} finally {
		activeDownloads.delete(id);
	}
});

let selectedCapture = null;

ipcMain.handle('pelacord:desktop-sources', async () => {
	try {
		const sources = await desktopCapturer.getSources({
			types: ['screen', 'window'],
			thumbnailSize: {width: 320, height: 180},
			fetchWindowIcons: true,
		});
		return sources.map((source) => ({
			id: source.id,
			name: source.name,
			thumbnail: source.thumbnail ? source.thumbnail.toDataURL() : '',
			appIcon: source.appIcon ? source.appIcon.toDataURL() : '',
			kind: source.id.startsWith('screen:') ? 'screen' : 'window',
		}));
	} catch (error) {
		console.error('[pelacord] desktopCapturer error', String(error));
		return [];
	}
});

ipcMain.handle('pelacord:select-source', (event, id) => {
	if (event.sender !== mainWindow?.webContents || !event.senderFrame || typeof id !== 'string' || !/^(screen|window):/.test(id)) return false;
	selectedCapture = {id, frame: event.senderFrame.frameTreeNodeId, expiresAt: Date.now() + 7000};
	return true;
});

// Sólo para probar: dos instancias en la misma PC, cada una con su perfil.
if (process.env.PELACORD_USER_DATA && !app.isPackaged) app.setPath('userData', process.env.PELACORD_USER_DATA);
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.on('second-instance', () => {
		// Si ya está abierta (aunque esté oculta en la bandeja), se trae al frente.
		showWindow();
	});

	app.whenReady().then(() => {
		if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
		// yt-dlp se actualiza solo (canal nightly) al arrancar y cada 6 h: YouTube cambia seguido
		// y un binario viejo deja de funcionar. Es best-effort: nunca bloquea ni molesta.
		if (app.isPackaged) {
			void updateYtDlp();
			setInterval(() => void updateYtDlp(), 6 * 60 * 60 * 1000);
		}
		session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
			const choice = selectedCapture;
			if (!choice || request.frame?.frameTreeNodeId !== choice.frame || choice.expiresAt < Date.now()) {
				callback(null);
				return;
			}
			selectedCapture = null;
			try {
				const type = choice.id.startsWith('screen:') ? 'screen' : 'window';
				const sources = await desktopCapturer.getSources({types: [type], thumbnailSize: {width: 0, height: 0}});
				const chosen = sources.find((source) => source.id === choice.id);
				if (!chosen) {
					callback(null);
					return;
				}
				callback(request.audioRequested && process.platform === 'win32' ? {video: chosen, audio: 'loopback'} : {video: chosen});
			} catch {
				callback(null);
			}
		});
		try {
			manualPeers = parsePeerAddresses(fs.readFileSync(peerSettingsPath(), 'utf8'));
		} catch (error) {
			if (error.code !== 'ENOENT') console.warn('[pelacord] direcciones guardadas:', error.message);
		}
		loadServerConfig();
		migrateLegacyAvatar();
		registerSavedProfileAssets();
		restoreSharedFiles();
		startServer();
		startDiscovery();
		// Los adjuntos publicados antes de compartir el puerto de señalización usaban 7789.
		if (PORT !== 7789) http.createServer(handleFileRequest).on('error', () => {}).listen(7789, '0.0.0.0');
		registerMediaProtocol();
		setupUpdater();
		createWindow();
		createTray();
		app.on('activate', () => {
			if (BrowserWindow.getAllWindows().length === 0) createWindow();
		});
	});
}

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit();
});

// Salir de verdad (bandeja, actualización o apagado) no debe esconderse.
let saidGoodbye = false;
app.on('before-quit', (event) => {
	isQuitting = true;
	// Se avisa a la malla que me voy (así me sacan de la llamada al instante) y se espera un
	// momento a que el mensaje salga por los sockets antes de cerrar de verdad.
	if (saidGoodbye || !myPeerId || peers.size === 0) return;
	saidGoodbye = true;
	event.preventDefault();
	try {
		broadcast({type: 'leave', from: myPeerId, payload: {session: ownPresence?.payload?.session}});
	} catch {
		// se sale igual
	}
	setTimeout(() => app.quit(), 200);
});

// Los atajos globales hay que darlos de baja al salir.
app.on('will-quit', () => {
	windowsHotkeys?.stop();
	try {
		globalShortcut.unregisterAll();
	} catch {
		// se ignora
	}
});
