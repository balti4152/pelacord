import {getDesktopTransport, type NetworkAddress} from '@/lib/desktop';

export interface MeshRemote {
	peerId: string;
	audio: MediaStream | null;
	video: MediaStream | null;
	/** El sonido de la transmisión (va aparte de la voz: cada uno lo escucha sólo si la mira). */
	screenAudio: MediaStream | null;
}

/**
 * Lo mínimo del transporte que usa la malla.
 *
 * Se pide por función (y no directo al global) para poder probar la negociación con un
 * transporte falso: es la parte más delicada de la llamada y así se verifica sin adivinar.
 */
export interface MeshTransport {
	onSignal(callback: (message: {from: string; payload: unknown}) => void): () => void;
	sendSignal(to: string, payload: unknown): void;
	selectSource?(id: string): Promise<boolean>;
}

type SignalPayload = {
	kind: 'offer' | 'answer' | 'candidate' | 'reset' | 'ready';
	room?: string;
	fromSession?: string;
	toSession?: string;
	sdp?: RTCSessionDescriptionInit;
	candidate?: RTCIceCandidateInit;
};

/** El SDP tiene que ir como objeto plano: RTCSessionDescription no sobrevive al IPC de Electron. */
function plainSdp(description: RTCSessionDescription | null): RTCSessionDescriptionInit | undefined {
	return description ? {type: description.type, sdp: description.sdp} : undefined;
}

/**
 * Le dice a WebRTC con cuánto ancho de banda ARRANCAR a mandar video y cuál es el piso.
 *
 * Sin esto arranca en ~300 kbps y sube de a poco: con la pantalla quieta alcanza, pero apenas hay
 * movimiento (un juego) el H.264 queda en QP 50 (cuadraditos, "como 360p") por muchos segundos, y
 * subir el bitrate en el selector no cambiaba nada porque eso es sólo el techo. Medido en una
 * conexión local: antes 3,6 Mbps con QP 50; con esto 30+ Mbps con QP 18 desde el primer segundo.
 * Se aplica a la descripción del OTRO (la que define cómo mando yo); el techo real lo sigue poniendo
 * el maxBitrate del encoding (lo elegido al compartir).
 */
// OJO con el piso: antes era 2500 kbps (y arrancaba en 8000). Con eso WebRTC NO podía bajar el
// video aunque la subida de quien comparte no diera abasto (y en la malla manda una copia por cada
// persona): los paquetes se encolaban en el router y la VOZ, que va por la misma conexión, llegaba
// con 1-2 s de demora. Ahora el piso es bajo y el control de congestión baja el video a tiempo.
const VIDEO_START_KBPS = 4000;
const VIDEO_MIN_KBPS = 300;
const VIDEO_MAX_KBPS = 50000;
export function boostVideoSdp(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
	if (!description.sdp) return description;
	const lines = description.sdp.split('\r\n');
	const payloads = new Set<string>();
	let video = false;
	for (const line of lines) {
		if (line.startsWith('m=')) video = line.startsWith('m=video');
		const match = video ? /^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//i.exec(line) : null;
		if (match) payloads.add(match[1]);
	}
	const extra = `x-google-start-bitrate=${VIDEO_START_KBPS};x-google-min-bitrate=${VIDEO_MIN_KBPS};x-google-max-bitrate=${VIDEO_MAX_KBPS}`;
	const sdp = lines
		.map((line) => {
			const fmtp = /^a=fmtp:(\d+) /.exec(line);
			if (!fmtp || !payloads.has(fmtp[1]) || line.includes('x-google-start-bitrate')) return line;
			return `${line};${extra}`;
		})
		.join('\r\n');
	return {type: description.type, sdp};
}

const FALLBACK_ICE: RTCIceServer[] = [{urls: 'stun:stun.l.google.com:19302'}];

/**
 * Filtro de caminos de la llamada: NUNCA por redes virtuales (ZeroTier, Hamachi, VPN).
 *
 * ZeroTier arranca solo con Windows. Con su placa activa, WebRTC encontraba un camino "directo"
 * por ahí y lo elegía, pero ZeroTier reenvía el tráfico por sus servidores: 15 s de ping, la voz
 * con 7 s de demora y "Reconectando...". Ahora:
 * - Mis candidatos de una placa virtual no se mandan.
 * - Los candidatos "host" del otro sólo se usan si están en MI red local (misma casa); IPv6
 *   público también (es directo de verdad). Todo lo demás va por STUN (IP pública) o TURN.
 */
type NetworkInfo = {real: NetworkAddress[]; virtual: NetworkAddress[]};
let networkInfo: NetworkInfo | null = null;
let networkInfoAt = 0;

async function refreshNetworks(): Promise<void> {
	if (networkInfo && Date.now() - networkInfoAt < 30000) return;
	try {
		const next = await getDesktopTransport()?.getNetworks?.();
		if (next) {
			networkInfo = next;
			networkInfoAt = Date.now();
		}
	} catch {
		// sin datos: se aplica la regla estricta
	}
}

function ipv4Int(ip: string): number | null {
	const parts = ip.split('.').map(Number);
	if (parts.length !== 4 || parts.some((part) => !(part >= 0 && part <= 255))) return null;
	return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function candidateParts(candidate: RTCIceCandidateInit | RTCIceCandidate): {address: string; type: string} | null {
	const fields = (candidate.candidate ?? '').replace(/^a=/, '').split(' ');
	const typIndex = fields.indexOf('typ');
	if (fields.length < 8 || typIndex < 0) return null;
	return {address: fields[4], type: fields[typIndex + 1]};
}

/** ¿Mando este candidato propio? No, si sale de una placa virtual. */
export function allowLocalCandidate(candidate: RTCIceCandidateInit | RTCIceCandidate): boolean {
	const parts = candidateParts(candidate);
	if (!parts || parts.type !== 'host') return true;
	return !networkInfo?.virtual.some((entry) => entry.address === parts.address);
}

/** ¿Uso este candidato del otro? Un "host" sólo si es de mi misma red local (o IPv6 público). */
export function allowRemoteCandidate(candidate: RTCIceCandidateInit): boolean {
	const parts = candidateParts(candidate);
	if (!parts || parts.type !== 'host') return true;
	const address = parts.address;
	if (address.endsWith('.local')) return true;
	if (address.includes(':')) {
		// IPv6 global (2xxx/3xxx) es un camino directo real; Hamachi usa 2620:9b::, ZeroTier fc/fd.
		return /^[23]/i.test(address) && !/^2620:9b:/i.test(address);
	}
	const value = ipv4Int(address);
	if (value === null || !networkInfo) return false;
	return networkInfo.real.some((entry) => {
		if (entry.family !== 'IPv4') return false;
		const base = ipv4Int(entry.address);
		const mask = ipv4Int(entry.netmask);
		return base !== null && mask !== null && ((value & mask) >>> 0) === ((base & mask) >>> 0);
	});
}

async function loadIceServers(): Promise<RTCIceServer[]> {
	try {
		const servers = await getDesktopTransport()?.getIceServers?.();
		return Array.isArray(servers) && servers.length > 0 ? servers : FALLBACK_ICE;
	} catch {
		return FALLBACK_ICE;
	}
}

/**
 * Malla de voz/video peer-to-peer con "perfect negotiation": cualquier lado puede renegociar
 * (agregar/quitar la pantalla) y los choques se resuelven solos. STUN/TURN del servidor central.
 */
export class VoiceMesh {
	private pcs = new Map<string, RTCPeerConnection>();
	private remotes = new Map<string, MeshRemote>();
	private states = new Map<string, RTCPeerConnectionState>();
	private pendingCandidates = new Map<string, RTCIceCandidateInit[]>();
	private remoteReady = new Set<string>();
	private signallingReady = new Set<string>();
	private makingOffer = new Set<string>();
	private listeners = new Set<() => void>();
	private unsubSignal: (() => void) | null = null;
	private room: {id: string; session: string | undefined} | null = null;
	private peerSessions = new Map<string, string | undefined>();
	private micRequest: Promise<void> | null = null;
	private micGeneration = 0;
	private micUnavailable = false;
	private screenGeneration = 0;
	/** Peers del canal con los que HAY que estar conectado. El vigilante reconecta solo. */
	private desired = new Set<string>();
	/**
	 * Señales en cola por peer: cada uno las procesa de a UNA.
	 *
	 * Sin esto, dos mensajes se procesaban en paralelo y el estado de la conexión cambiaba entre
	 * el chequeo y la llamada real: ahí salía "Failed to set remote answer sdp: Called in wrong
	 * state: stable" (una respuesta se aplicaba dos veces o tarde) y esa conexión quedaba muda.
	 */
	private signalChains = new Map<string, Promise<void>>();
	/** Cuántas veces se reinició el ICE de cada conexión. */
	private iceRestarts = new Map<string, number>();
	/** Desde cuándo cada conexión está "disconnected" o "connecting" (para no reiniciar por un hipo). */
	private disconnectedAt = new Map<string, number>();
	private connectingAt = new Map<string, number>();
	/**
	 * Rearmes completos por peer (tirar la conexión y hacerla de nuevo) y cuándo se puede volver a
	 * intentar. Sin esta espera creciente, una conexión que no cierra entra en un bucle de rearranques
	 * cada 5 s y, como un ICE nuevo tarda 5-30 s en converger, NUNCA llega a conectar (era el
	 * "amarillo para siempre" que reportó el usuario).
	 */
	private rebuilds = new Map<string, number>();
	private rebuildAt = new Map<string, number>();
	/**
	 * Reinicios de ICE agendados (uno por peer).
	 *
	 * OJO: hay que CANCELARLOS cuando la conexión se arregla sola. Si no, el reinicio agendado cae
	 * sobre una conexión sana, la corta un segundo y la vuelve a levantar: eso era el "me desconecta
	 * de la llamada pasados un segundo" (un corte de ~1 s cada vez, en bucle).
	 */
	private restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private watchdog: ReturnType<typeof setInterval> | null = null;
	private myId = '';
	private muted = false;
	private deafened = false;
	private inputDeviceId = 'default';
	private screenOptions: {width: number; height: number; frameRate: number; audio: boolean; maxBitrate?: number} = {
		width: 1920,
		height: 1080,
		frameRate: 60,
		audio: true,
	};
	private peerVolumes: Record<string, number> = {};
	private local: MediaStream | null = null;
	private screen: MediaStream | null = null;
	/**
	 * Stream "etiqueta" de la transmisión: el video y el sonido de la pantalla se mandan SIEMPRE con
	 * este mismo id. Así el que recibe sabe que ese audio es de la transmisión y no la voz (si cada
	 * vez se usara el stream de la captura, el audio agregado en otra transmisión llegaría con otro
	 * id y se confundiría con la voz).
	 */
	private readonly screenMsid = new MediaStream();
	/** Paquetes de voz recibidos por peer (para detectar una voz que no llega). */
	private audioHealth = new Map<string, {packets: Record<string, number>; silentSince: number | null}>();
	/** Rearmes por "no llega la voz" (no se borra al rearmar: si no, sería un bucle sin fin). */
	private audioHeals = new Map<string, number>();
	private audioContext: AudioContext | null = null;
	private analysers = new Map<string, {source: MediaStreamAudioSourceNode; analyser: AnalyserNode; data: Uint8Array}>();
	private speaking = new Set<string>();
	private speakingTimer: ReturnType<typeof setInterval> | null = null;
	private diagnostics = new Map<string, {sent: number; received: number; ice: RTCIceConnectionState}>();

	/** El transporte se inyecta para poder probar la malla con uno falso. */
	private readonly getTransport: () => MeshTransport | null;

	constructor(getTransport: () => MeshTransport | null = () => getDesktopTransport() as MeshTransport | null) {
		this.getTransport = getTransport;
	}

	getRemotes(): MeshRemote[] {
		return [...this.remotes.values()];
	}

	getStates(): Record<string, RTCPeerConnectionState> {
		return Object.fromEntries(this.states);
	}

	getDiagnostics(): Record<string, {sent: number; received: number; ice: RTCIceConnectionState; signaling?: RTCSignalingState; canales?: string}> {
		const result: Record<string, {sent: number; received: number; ice: RTCIceConnectionState; signaling?: RTCSignalingState; canales?: string}> = {};
		for (const [peerId, entry] of this.diagnostics) {
			const pc = this.pcs.get(peerId);
			result[peerId] = {
				...entry,
				signaling: pc?.signalingState ?? 'closed',
				// Los canales de la conexión, en orden: es lo que permite ver si el otro lado tiene
				// la misma estructura (voz, música, pantalla) o si algo se desalineó.
				canales: pc
					? pc
							.getTransceivers()
							.map((transceiver) => `${transceiver.receiver.track?.kind ?? '?'}/${transceiver.currentDirection ?? '-'}@${transceiver.mid ?? '-'}`)
							.join(' ')
					: '',
			};
		}
		return result;
	}

	getLocal(): MediaStream | null {
		return this.local;
	}

	getScreen(): MediaStream | null {
		return this.screen;
	}

	getSpeaking(): string[] {
		return [...this.speaking];
	}

	isSpeaking(id: string): boolean {
		return this.speaking.has(id);
	}

	subscribe(callback: () => void): () => void {
		this.listeners.add(callback);
		return () => {
			this.listeners.delete(callback);
		};
	}

	private emit(): void {
		for (const listener of this.listeners) listener();
	}

	setRoom(myId: string, channelId: string | null, session: string | undefined, participants: {id: string; voiceSession?: string}[]): void {
		if (!channelId) {
			if (this.room) this.stop();
			return;
		}
		if (this.room?.id !== channelId || this.room.session !== session) {
			for (const id of this.desired) this.disconnect(id);
			this.signalChains.clear();
			this.stopScreen();
			this.room = {id: channelId, session};
			void this.start(myId);
		}
		const next = new Map(participants.filter(({id}) => id !== myId).map(({id, voiceSession}) => [id, voiceSession]));
		for (const id of this.desired) {
			if (!next.has(id) || next.get(id) !== this.peerSessions.get(id)) this.disconnect(id);
		}
		this.peerSessions = next;
		for (const id of next.keys()) {
			if (!this.desired.has(id)) void this.connect(id);
		}
	}

	async start(myId: string): Promise<void> {
		const transport = this.getTransport();
		if (!transport) return;
		this.myId = myId;
		if (!this.unsubSignal) {
			this.unsubSignal = transport.onSignal((message) => this.onSignal(message));
		}
		this.startWatchdog();
		if (this.local) return;
		if (!this.micRequest) this.micRequest = this.captureMic(this.micGeneration);
		const request = this.micRequest;
		await request;
		if (this.micRequest === request) this.micRequest = null;
	}

	stop(): void {
		this.room = null;
		this.peerSessions.clear();
		this.micGeneration += 1;
		this.micRequest = null;
		this.micUnavailable = false;
		this.screenGeneration += 1;
		this.unsubSignal?.();
		this.unsubSignal = null;
		this.stopWatchdog();
		this.desired.clear();
		this.signalChains.clear();
		this.iceRestarts.clear();
		this.disconnectedAt.clear();
		this.connectingAt.clear();
		this.rebuilds.clear();
		this.rebuildAt.clear();
		for (const timer of this.restartTimers.values()) clearTimeout(timer);
		this.restartTimers.clear();
		this.senders.clear();
		for (const pc of this.pcs.values()) pc.close();
		this.pcs.clear();
		this.remotes.clear();
		this.states.clear();
		this.makingOffer.clear();
		this.pendingCandidates.clear();
		this.remoteReady.clear();
		this.signallingReady.clear();
		this.local?.getTracks().forEach((track) => track.stop());
		this.local = null;
		this.rawMic?.getTracks().forEach((track) => track.stop());
		this.rawMic = null;
		this.closeGate();
		this.screen?.getTracks().forEach((track) => track.stop());
		this.screen = null;
		this.audioHealth.clear();
		this.audioHeals.clear();
		this.analysers.clear();
		this.speaking.clear();
		if (this.speakingTimer) {
			clearInterval(this.speakingTimer);
			this.speakingTimer = null;
		}
		void this.audioContext?.close().catch(() => {});
		this.audioContext = null;
		this.emit();
	}

	setMuted(muted: boolean): void {
		this.muted = muted;
		this.local?.getAudioTracks().forEach((track) => {
			track.enabled = !muted;
		});
		this.emit();
	}

	setDeafened(deafened: boolean): void {
		this.deafened = deafened;
		this.emit();
	}

	isDeafened(): boolean {
		return this.deafened;
	}

	setScreenOptions(options: {width?: number; height?: number; frameRate?: number; audio?: boolean; maxBitrate?: number}): void {
		this.screenOptions = {...this.screenOptions, ...options};
	}

	getPeerVolume(peerId: string): number {
		return this.peerVolumes[peerId] ?? 1;
	}

	/** Copia de los volúmenes por persona (para que la interfaz detecte cambios). */
	getPeerVolumes(): Record<string, number> {
		return {...this.peerVolumes};
	}

	setPeerVolume(peerId: string, volume: number): void {
		this.peerVolumes[peerId] = Math.min(1, Math.max(0, volume));
		this.emit();
	}

	private micConstraints(): MediaStreamConstraints {
		const deviceId = this.inputDeviceId && this.inputDeviceId !== 'default' ? {exact: this.inputDeviceId} : undefined;
		// Chromium ofrece cancelación para toda la salida de audio cuando el dispositivo la admite.
		const fullEchoCancellation = {exact: 'all'} as unknown as ConstrainBoolean;
		return {
			audio: {
				...(deviceId ? {deviceId} : {}),
				echoCancellation: true,
				noiseSuppression: this.noise.suppression,
				autoGainControl: true,
				channelCount: {ideal: 1},
				advanced: [{echoCancellation: fullEchoCancellation}],
			},
		};
	}

	/**
	 * Los "senders" de cada conexión, por rol: voz y pantalla.
	 *
	 * Se llenan con `addTrack` la primera vez que hace falta y después sólo se les cambia la pista
	 * con `replaceTrack` (así no se agregan canales de más ni se renegocia al empezar a compartir).
	 *
	 * IMPORTANTE: se usa `addTrack` y NO `addTransceiver`. La diferencia no es cosmética: cuando
	 * los dos lados agregan una pista al mismo tiempo, WebRTC REUTILIZA el canal creado con
	 * `addTrack` pero NO el creado con `addTransceiver`: con `addTransceiver` cada lado terminaba
	 * con los suyos y los del otro (6 canales en vez de 3) y la negociación se rompía con
	 * "The order of m-lines in subsequent offer doesn't match order from previous offer/answer" —
	 * la conexión quedaba MUDA (dos no se escuchaban y el tercero sí). Ese error lo encontramos
	 * midiendo, y antes se perdía en un catch vacío.
	 */
	private senders = new Map<string, {voice?: RTCRtpSender; screen?: RTCRtpSender; screenAudio?: RTCRtpSender}>();

	/** Supresión de ruido: la del navegador y una puerta de ruido propia (umbral en dB o null). */
	private noise: {suppression: boolean; gate: number | null} = {suppression: true, gate: null};
	/** El micrófono tal cual (si hay puerta, lo que se manda es el procesado). */
	private rawMic: MediaStream | null = null;
	private gate: {context: AudioContext; timer: ReturnType<typeof setInterval>} | null = null;

	async setNoiseOptions(options: {suppression: boolean; gate: number | null}): Promise<void> {
		if (options.suppression === this.noise.suppression && options.gate === this.noise.gate) return;
		const recapture = options.suppression !== this.noise.suppression || (options.gate === null) !== (this.noise.gate === null);
		this.noise = {...options};
		if (!this.unsubSignal || !this.local) return;
		// Cambiar sólo la sensibilidad no hace falta volver a abrir el micrófono.
		if (recapture) await this.captureMic(++this.micGeneration);
	}

	/**
	 * Puerta de ruido: cuando el micrófono está por debajo del umbral (teclado, ventilador, ruido
	 * de fondo) se silencia; apenas hablás se abre (en ~5 ms) y queda abierta un ratito después de
	 * la última palabra, para no cortar el final de las frases.
	 */
	private applyGate(stream: MediaStream): MediaStream {
		this.closeGate();
		const context = new AudioContext();
		const source = context.createMediaStreamSource(stream);
		const analyser = context.createAnalyser();
		analyser.fftSize = 1024;
		const gain = context.createGain();
		gain.gain.value = 0;
		const destination = context.createMediaStreamDestination();
		source.connect(analyser);
		source.connect(gain);
		gain.connect(destination);
		const samples = new Float32Array(analyser.fftSize);
		let open = false;
		let lastLoud = 0;
		const timer = setInterval(() => {
			const threshold = this.noise.gate;
			if (threshold === null) return;
			analyser.getFloatTimeDomainData(samples);
			let sum = 0;
			for (const value of samples) sum += value * value;
			const db = 20 * Math.log10(Math.sqrt(sum / samples.length) + 1e-9);
			const now = performance.now();
			if (db > threshold) lastLoud = now;
			const shouldOpen = now - lastLoud < 250;
			if (shouldOpen !== open) {
				open = shouldOpen;
				gain.gain.setTargetAtTime(open ? 1 : 0, context.currentTime, open ? 0.005 : 0.06);
			}
		}, 15);
		this.gate = {context, timer};
		return destination.stream;
	}

	private closeGate(): void {
		if (!this.gate) return;
		clearInterval(this.gate.timer);
		void this.gate.context.close().catch(() => {});
		this.gate = null;
	}

	getInputDeviceId(): string {
		return this.inputDeviceId;
	}

	async setInputDevice(deviceId: string): Promise<void> {
		const nextId = deviceId || 'default';
		if (nextId === this.inputDeviceId) return;
		this.inputDeviceId = nextId;
		if (!this.unsubSignal) return;
		await this.captureMic(++this.micGeneration);
	}

	private async captureMic(generation: number): Promise<void> {
		const constraints = this.micConstraints();
		let stream = await navigator.mediaDevices.getUserMedia(constraints).catch(() => null);
		if (generation !== this.micGeneration) {
			stream?.getTracks().forEach((track) => track.stop());
			return;
		}
		const nextTrack = stream?.getAudioTracks()[0];
		if (!stream || !nextTrack) {
			this.micUnavailable = !this.local;
			if (this.micUnavailable) await this.ensureTracksOnAll();
			return;
		}
		this.micUnavailable = false;
		const previousRaw = this.rawMic;
		const previous = this.local;
		// Con la puerta de ruido se manda el audio procesado; el crudo se guarda para cerrarlo.
		const sent = this.noise.gate !== null ? this.applyGate(stream) : stream;
		if (this.noise.gate === null) this.closeGate();
		sent.getAudioTracks().forEach((track) => {
			track.enabled = !this.muted;
		});
		previous?.getTracks().forEach((track) => track.stop());
		if (previousRaw && previousRaw !== previous) previousRaw.getTracks().forEach((track) => track.stop());
		this.rawMic = stream;
		this.local = sent;
		stream = sent;
		await this.ensureTracksOnAll();
		if (this.local === stream) this.attachAnalyser(this.myId, stream);
		this.emit();
	}

	/** Conecta con un peer del canal. La negociación la maneja onnegotiationneeded. */
	async connect(peerId: string): Promise<void> {
		if (peerId === this.myId) return;
		this.desired.add(peerId);
		await this.openPeer(peerId);
	}

	disconnect(peerId: string): void {
		this.desired.delete(peerId);
		this.signalChains.delete(peerId);
		this.iceRestarts.delete(peerId);
		this.rebuilds.delete(peerId);
		this.rebuildAt.delete(peerId);
		this.audioHeals.delete(peerId);
		this.drop(peerId);
	}

	async startScreen(sourceId?: string): Promise<boolean> {
		const transport = this.getTransport();
		if (!this.screen) {
			const generation = ++this.screenGeneration;
			if (sourceId && !(await transport?.selectSource?.(sourceId))) return false;
			if (generation !== this.screenGeneration) return false;
			const {width, height, frameRate, audio} = this.screenOptions;
			const stream = await navigator.mediaDevices
				.getDisplayMedia({
					video: {
						width: {ideal: width, max: width},
						height: {ideal: height, max: height},
						frameRate: {ideal: frameRate, max: frameRate},
					},
					// restrictOwnAudio: Windows captura todo MENOS PelaCord (deviceId 'loopbackWithoutChrome'),
					// así las voces de la llamada no vuelven por la transmisión. Sin el procesado de micrófono
					// (que venía prendido por defecto y ensuciaba el audio del juego).
					audio: audio
						? ({restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false} as MediaTrackConstraints)
						: false,
				})
				.catch(() => null);
			if (generation !== this.screenGeneration) {
				stream?.getTracks().forEach((track) => track.stop());
				return false;
			}
			if (!stream?.getVideoTracks().some((track) => track.readyState === 'live')) {
				stream?.getTracks().forEach((track) => track.stop());
				return false;
			}
			this.screen = stream;
			for (const track of stream.getAudioTracks()) {
				track.addEventListener('ended', () => {
					if (this.screen === stream) void this.ensureTracksOnAll();
				}, {once: true});
			}
		}
		const screen = this.screen;
		if (!screen) return false;
		for (const track of screen.getVideoTracks()) {
			// Con 30 fps o más se comparte algo que se mueve (un juego, un video): se prioriza la
			// fluidez. Con 'detail', cuando la subida no alcanzaba, Chromium mantenía la resolución y
			// bajaba los cuadros: la transmisión caía a 3-15 fps. Con pocos fps (texto, código) sigue la nitidez.
			track.contentHint = this.screenOptions.frameRate >= 30 ? 'motion' : 'detail';
			track.addEventListener('ended', () => { if (this.screen === screen) this.stopScreen(); }, {once: true});
			// Forzar el tamaño/fps de captura (a veces las constraints de getDisplayMedia se ignoran).
			const {width, height, frameRate} = this.screenOptions;
			await track
				.applyConstraints({
					width: {ideal: width, max: width},
					height: {ideal: height, max: height},
					frameRate: {ideal: frameRate, max: frameRate},
				})
				.catch(() => {});
		}
		await this.ensureTracksOnAll();
		this.emit();
		return this.screen === screen;
	}

	stopScreen(): void {
		this.screenGeneration += 1;
		const stream = this.screen;
		if (!stream) return;
		this.screen = null;
		for (const track of stream.getTracks()) track.stop();
		void this.ensureTracksOnAll();
		this.emit();
	}

	private send(to: string, payload: SignalPayload): void {
		const scope = this.room ? {room: this.room.id, fromSession: this.room.session, toSession: this.peerSessions.get(to)} : {};
		this.getTransport()?.sendSignal(to, {...payload, ...scope});
	}

	private async openPeer(peerId: string): Promise<void> {
		const pc = await this.pcFor(peerId);
		if (this.peerSessions.get(peerId) && this.pcs.get(peerId) === pc) this.send(peerId, {kind: 'ready'});
	}

	private async sendOffer(peerId: string, pc: RTCPeerConnection): Promise<void> {
		if (this.pcs.get(peerId) !== pc || pc.signalingState !== 'stable' || this.makingOffer.has(peerId)) return;
		// En una sesión nueva inicia una sola punta, después de que la otra confirmó el canal.
		if (this.peerSessions.get(peerId) && !pc.remoteDescription && (this.myId > peerId || !this.signallingReady.has(peerId))) return;
		this.makingOffer.add(peerId);
		try {
			await pc.setLocalDescription();
			if (this.pcs.get(peerId) === pc && pc.localDescription?.type === 'offer') {
				this.send(peerId, {kind: 'offer', sdp: plainSdp(pc.localDescription)});
			}
		} catch (error) {
			if (this.pcs.get(peerId) === pc) console.warn(`[pelacord-media] ${peerId}: no pude armar la oferta`, String(error));
		} finally {
			if (this.pcs.get(peerId) === pc) this.makingOffer.delete(peerId);
		}
	}

	private async pcFor(peerId: string): Promise<RTCPeerConnection> {
		if (this.pcs.has(peerId)) return this.pcs.get(peerId)!;
		// TURN del servidor central: sin ZeroTier, es lo que deja conectar la voz entre dos casas
		// cuyos routers no se dejan atravesar. Se revisa de nuevo después del await (otra llamada
		// pudo haber creado la conexión mientras tanto).
		const [iceServers] = await Promise.all([loadIceServers(), refreshNetworks()]);
		const existing = this.pcs.get(peerId);
		if (existing) return existing;
		const pc = new RTCPeerConnection({iceServers});
		this.pcs.set(peerId, pc);
		this.remotes.set(peerId, {peerId, audio: null, video: null, screenAudio: null});
		this.states.set(peerId, 'new');
		this.connectingAt.set(peerId, Date.now());
		this.diagnostics.set(peerId, {sent: 0, received: 0, ice: 'new'});

		// Perfect negotiation: cualquier lado renegocia cuando cambian sus pistas.
		pc.onnegotiationneeded = () => { void this.sendOffer(peerId, pc); };

		pc.onicecandidate = (event) => {
			if (this.pcs.get(peerId) !== pc) return;
			const diagnostics = this.diagnostics.get(peerId);
			if (event.candidate) {
				if (!allowLocalCandidate(event.candidate)) return;
				if (diagnostics) diagnostics.sent += 1;
				this.send(peerId, {kind: 'candidate', candidate: event.candidate.toJSON()});
				this.emit();
			}
		};

		pc.ontrack = (event) => {
			if (this.pcs.get(peerId) !== pc) return;
			const remote = this.remotes.get(peerId);
			if (!remote) return;
			const stream = event.streams[0] ?? new MediaStream([event.track]);
			if (event.track.kind === 'audio') {
				// El audio que viene en el mismo stream que la pantalla es el sonido de la transmisión.
				const fromScreen = stream.getVideoTracks().length > 0 || (remote.video !== null && remote.video.id === stream.id);
				if (fromScreen) this.assignScreenAudio(peerId, pc, remote, event.track);
				else this.assignVoice(peerId, pc, remote, event.track);
			} else {
				// La pantalla se corta con "mute" (se deja de mandar sin renegociar). Acá se guarda el
				// stream igual y la INTERFAZ decide (useRemoteVideo mira `muted`): si acá se pusiera en
				// null mientras la pista arranca muteada, no se vería nunca la pantalla.
				remote.video = stream;
				// Si el sonido de esta transmisión llegó antes y se tomó como voz, se corrige.
				for (const track of stream.getAudioTracks()) {
					if (remote.audio?.getAudioTracks()[0]?.id === track.id) {
						remote.audio = null;
						this.detachAnalyser(peerId);
					}
					this.assignScreenAudio(peerId, pc, remote, track);
				}
				const refrescar = () => this.emit();
				event.track.addEventListener('mute', refrescar);
				event.track.addEventListener('unmute', refrescar);
				event.track.addEventListener('ended', refrescar);
			}
			this.emit();
		};

		pc.onconnectionstatechange = () => {
			if (this.pcs.get(peerId) !== pc) return;
			this.states.set(peerId, pc.connectionState);
			console.log(`[pelacord-media] ${peerId} conexión: ${pc.connectionState} (ice: ${pc.iceConnectionState})`);
			this.emit();
			if (pc.connectionState === 'failed') {
				// OJO: NO se tira la conexión. Antes se cerraba y nadie la volvía a armar, así que
				// dos personas quedaban sin escucharse para siempre (la llamada "a medias").
				// Primero se intenta reiniciar el ICE; si no da, el vigilante la rearma.
				this.tryIceRestart(peerId, pc);
				return;
			}
			if (pc.connectionState === 'closed') {
				this.drop(peerId);
				return;
			}
			if (pc.connectionState === 'disconnected') {
				if (!this.disconnectedAt.has(peerId)) this.disconnectedAt.set(peerId, Date.now());
				this.connectingAt.delete(peerId);
				return;
			}
			if (pc.connectionState === 'connecting') {
				if (!this.connectingAt.has(peerId)) this.connectingAt.set(peerId, Date.now());
				return;
			}
			if (pc.connectionState === 'connected') {
				// Se conectó: se olvida todo lo anterior (reintentos, rearmes y reinicios agendados).
				this.iceRestarts.set(peerId, 0);
				this.disconnectedAt.delete(peerId);
				this.connectingAt.delete(peerId);
				this.rebuilds.delete(peerId);
				this.rebuildAt.delete(peerId);
				this.cancelRestart(peerId);
			}
			// Reaplicar el bitrate cuando la conexión está lista (los encodings ya existen).
			if (pc.connectionState === 'connected') {
				for (const sender of pc.getSenders()) {
					if (sender.track?.kind === 'video') this.tuneVideoSender(sender);
				}
			}
		};
		pc.oniceconnectionstatechange = () => {
			if (this.pcs.get(peerId) !== pc) return;
			const diagnostics = this.diagnostics.get(peerId);
			if (diagnostics) diagnostics.ice = pc.iceConnectionState;
			this.emit();
		};

		await this.syncTracks(peerId, pc);
		if (this.pcs.get(peerId) === pc) this.emit();
		return pc;
	}

	/** La voz de un peer: la pista que se escucha y la que mide si está hablando. */
	private assignVoice(peerId: string, pc: RTCPeerConnection, remote: MeshRemote, track: MediaStreamTrack): void {
		if (remote.audio?.getAudioTracks()[0]?.id === track.id) return;
		const voice = new MediaStream([track]);
		remote.audio = voice;
		this.attachAnalyser(peerId, voice);
		track.addEventListener('ended', () => {
			if (this.pcs.get(peerId) !== pc || remote.audio !== voice) return;
			remote.audio = null;
			this.detachAnalyser(peerId);
			this.emit();
		}, {once: true});
	}

	private assignScreenAudio(peerId: string, pc: RTCPeerConnection, remote: MeshRemote, track: MediaStreamTrack): void {
		if (remote.screenAudio?.getAudioTracks()[0]?.id === track.id) return;
		remote.screenAudio = new MediaStream([track]);
		const refrescar = () => {
			if (this.pcs.get(peerId) === pc) this.emit();
		};
		track.addEventListener('mute', refrescar);
		track.addEventListener('unmute', refrescar);
		track.addEventListener('ended', refrescar);
	}

	/**
	 * Revisa que la voz de cada peer LLEGUE de verdad (paquetes recibidos) y la arregla sola.
	 *
	 * Pasó que en una llamada de tres, uno no escuchaba a otro aunque al revés sí andaba, y se
	 * arreglaba saliendo y volviendo a entrar. Dos causas posibles, y las dos se tapan acá:
	 * - La voz llega por una pista distinta de la que se está reproduciendo (quedó enganchada una
	 *   vieja): se cambia a la que trae paquetes.
	 * - No llega nada de voz con la conexión conectada: se rearma la conexión de las dos puntas
	 *   (como el "desconectar y conectar" que lo arreglaba), a lo sumo dos veces por peer.
	 * Un micrófono silenciado igual manda paquetes (de silencio), así que eso no lo dispara.
	 */
	private async checkAudio(peerId: string, pc: RTCPeerConnection): Promise<void> {
		if (pc.connectionState !== 'connected') return;
		const remote = this.remotes.get(peerId);
		if (!remote) return;
		const stats = await pc.getStats().catch(() => null);
		if (!stats || this.pcs.get(peerId) !== pc || pc.connectionState !== 'connected') return;
		const entry = this.audioHealth.get(peerId) ?? {packets: {}, silentSince: null};
		const screenIds = new Set<string>();
		for (const track of remote.screenAudio?.getAudioTracks() ?? []) screenIds.add(track.id);
		for (const track of remote.video?.getAudioTracks() ?? []) screenIds.add(track.id);
		const packets: Record<string, number> = {};
		let flowing: string | null = null;
		stats.forEach((report: {type?: string; kind?: string; trackIdentifier?: string; packetsReceived?: number}) => {
			if (report.type !== 'inbound-rtp' || report.kind !== 'audio' || !report.trackIdentifier) return;
			if (screenIds.has(report.trackIdentifier)) return;
			const received = report.packetsReceived ?? 0;
			packets[report.trackIdentifier] = received;
			if (received > (entry.packets[report.trackIdentifier] ?? 0)) flowing = report.trackIdentifier;
		});
		entry.packets = packets;
		const now = Date.now();
		if (flowing) {
			entry.silentSince = null;
			if (remote.audio?.getAudioTracks()[0]?.id !== flowing) {
				const track = pc.getReceivers().map((receiver) => receiver.track).find((candidate) => candidate.id === flowing);
				if (track) {
					console.warn(`[pelacord-media] ${peerId}: la voz llegaba por otra pista, se corrige`);
					this.assignVoice(peerId, pc, remote, track);
					this.emit();
				}
			}
		} else {
			entry.silentSince ??= now;
			const heals = this.audioHeals.get(peerId) ?? 0;
			if (now - entry.silentSince > 20000 && heals < 2) {
				this.audioHeals.set(peerId, heals + 1);
				console.warn(`[pelacord-media] ${peerId}: no llega su voz, se rearma la conexión (intento ${heals + 1})`);
				this.audioHealth.delete(peerId);
				void this.rebuild(peerId);
				return;
			}
		}
		this.audioHealth.set(peerId, entry);
	}

	private async ensureTracksOnAll(): Promise<void> {
		for (const [peerId, pc] of this.pcs) await this.syncTracks(peerId, pc);
	}

	/**
	 * Deja en la conexión las pistas locales que haya ahora: micrófono, música y pantalla.
	 *
	 * La primera vez que hace falta un canal se crea con `addTrack`; después sólo se cambia la pista
	 * (replaceTrack). Nunca se agregan canales de más (ver la nota de `senders`).
	 */
	private async syncTracks(peerId: string, pc: RTCPeerConnection): Promise<void> {
		if (this.pcs.get(peerId) !== pc) return;
		const roles = this.senders.get(peerId) ?? {};
		this.senders.set(peerId, roles);
		const audio = this.local;
		const voiceTrack = audio?.getAudioTracks().find((track) => track.readyState === 'live') ?? audio?.getAudioTracks()[0] ?? null;
		if (roles.voice) {
			if (roles.voice.track !== voiceTrack) await roles.voice.replaceTrack(voiceTrack).catch(() => {});
		} else if (voiceTrack && audio) {
			roles.voice = pc.addTrack(voiceTrack, audio);
			this.tuneVoiceSender(roles.voice);
			setTimeout(() => this.tuneVoiceSender(roles.voice as RTCRtpSender), 800);
		} else if (this.micUnavailable && this.peerSessions.get(peerId) && this.myId < peerId &&
			!pc.getTransceivers().some(({receiver}) => receiver.track.kind === 'audio')) {
			// Aun con el micrófono denegado, quien inicia puede ofrecer recibir la voz del otro.
			pc.addTransceiver('audio', {direction: 'recvonly'});
		}
		if (this.pcs.get(peerId) !== pc) return;
		const screenTrack = this.screen?.getVideoTracks()[0] ?? null;
		if (roles.screen) {
			if (roles.screen.track !== screenTrack) await roles.screen.replaceTrack(screenTrack).catch(() => {});
			if (screenTrack && this.pcs.get(peerId) === pc) this.tuneVideoSender(roles.screen);
		} else if (screenTrack && this.screen) {
				roles.screen = pc.addTrack(screenTrack, this.screenMsid);
				const transceiver = pc.getTransceivers().find((candidate) => candidate.sender === roles.screen);
				if (transceiver) this.preferH264(transceiver);
				// El bitrate de la pantalla se aplica cuando el encoding ya existe.
				this.tuneVideoSender(roles.screen);
				setTimeout(() => this.tuneVideoSender(roles.screen as RTCRtpSender), 800);
		}
		if (this.pcs.get(peerId) !== pc) return;
		// El sonido de la pantalla va en su propio canal (antes se mezclaba con el micrófono y no
		// había forma de bajarle el volumen a la transmisión sin bajar la voz).
		const screenAudioTrack = this.screen?.getAudioTracks().find((track) => track.readyState === 'live') ?? null;
		if (roles.screenAudio) {
			if (roles.screenAudio.track !== screenAudioTrack) await roles.screenAudio.replaceTrack(screenAudioTrack).catch(() => {});
		} else if (screenAudioTrack) {
			roles.screenAudio = pc.addTrack(screenAudioTrack, this.screenMsid);
		}
	}

	private preferH264(transceiver: RTCRtpTransceiver): void {
		try {
			const capabilities = RTCRtpSender.getCapabilities('video');
			if (!capabilities) return;
			const preferred = capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() === 'video/h264');
			const rest = capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() !== 'video/h264');
			transceiver.setCodecPreferences([...preferred, ...rest]);
		} catch {
			// algunos navegadores no lo soportan
		}
	}

	/** Bitrate generoso según resolución: priorizamos calidad/movimiento antes que fps. */
	private screenBitrate(): number {
		if (this.screenOptions.maxBitrate) return this.screenOptions.maxBitrate;
		const height = this.screenOptions.height;
		if (height <= 720) return 10_000_000;
		if (height <= 1080) return 18_000_000;
		if (height <= 1440) return 28_000_000;
		return 40_000_000;
	}

	private tuneVideoSender(sender: RTCRtpSender): void {
		try {
			const parameters = sender.getParameters();
			if (!parameters.encodings || parameters.encodings.length === 0) parameters.encodings = [{}];
			parameters.encodings[0].maxBitrate = this.screenBitrate();
			parameters.encodings[0].maxFramerate = this.screenOptions.frameRate;
			parameters.encodings[0].scaleResolutionDownBy = 1;
			// La voz va primero: si no alcanza la subida, se resiente la pantalla y no la conversación.
			parameters.encodings[0].priority = 'low';
			parameters.encodings[0].networkPriority = 'low';
			// 'balanced': si la subida no alcanza baja un poco la resolución Y los fps, en vez de
			// sostener la resolución a costa de caer a 3 fps (lo que pasaba con 'maintain-resolution').
			parameters.degradationPreference = this.screenOptions.frameRate >= 30 ? 'balanced' : 'maintain-resolution';
			void sender.setParameters(parameters).catch(() => {});
		} catch {
			// ignore
		}
	}

	/** La voz con prioridad alta (reparto del ancho de banda y marca de red para el router). */
	private tuneVoiceSender(sender: RTCRtpSender): void {
		try {
			const parameters = sender.getParameters();
			if (!parameters.encodings || parameters.encodings.length === 0) return;
			parameters.encodings[0].priority = 'high';
			parameters.encodings[0].networkPriority = 'high';
			void sender.setParameters(parameters).catch(() => {});
		} catch {
			// ignore
		}
	}

	/**
	 * Cómo está la conexión con alguien: ping (ida y vuelta), si va directo o por el servidor (TURN)
	 * y cuánto audio espera en el buffer antes de sonar. Sirve para ver de dónde sale una demora.
	 */
	async getLinkStats(peerId: string): Promise<{rttMs: number | null; relay: boolean | null; bufferMs: number | null} | null> {
		const pc = this.pcs.get(peerId);
		if (!pc) return null;
		const report = await pc.getStats().catch(() => null);
		if (!report) return null;
		let rttMs: number | null = null;
		let relay: boolean | null = null;
		let bufferMs: number | null = null;
		const byId = new Map<string, Record<string, unknown>>();
		report.forEach((stat: Record<string, unknown>) => byId.set(stat.id as string, stat));
		for (const stat of byId.values()) {
			if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && (stat.nominated || stat.selected)) {
				if (typeof stat.currentRoundTripTime === 'number') rttMs = Math.round(stat.currentRoundTripTime * 1000);
				const local = byId.get(stat.localCandidateId as string);
				const remote = byId.get(stat.remoteCandidateId as string);
				relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
			}
			if (stat.type === 'inbound-rtp' && stat.kind === 'audio' && typeof stat.jitterBufferDelay === 'number' && typeof stat.jitterBufferEmittedCount === 'number') {
				const previous = this.bufferSamples.get(`${peerId}:${stat.id as string}`);
				const delay = stat.jitterBufferDelay as number;
				const count = stat.jitterBufferEmittedCount as number;
				this.bufferSamples.set(`${peerId}:${stat.id as string}`, {delay, count});
				const deltaCount = previous ? count - previous.count : count;
				const deltaDelay = previous ? delay - previous.delay : delay;
				if (deltaCount > 0) {
					const ms = Math.round((deltaDelay / deltaCount) * 1000);
					bufferMs = bufferMs === null ? ms : Math.max(bufferMs, ms);
				}
			}
		}
		return {rttMs, relay, bufferMs};
	}

	private bufferSamples = new Map<string, {delay: number; count: number}>();

	private drop(peerId: string): void {
		this.cancelRestart(peerId);
		const pc = this.pcs.get(peerId);
		this.pcs.delete(peerId);
		pc?.close();
		this.remotes.delete(peerId);
		this.states.delete(peerId);
		this.makingOffer.delete(peerId);
		this.pendingCandidates.delete(peerId);
		this.remoteReady.delete(peerId);
		this.signallingReady.delete(peerId);
		this.diagnostics.delete(peerId);
		this.disconnectedAt.delete(peerId);
		this.connectingAt.delete(peerId);
		this.senders.delete(peerId);
		this.detachAnalyser(peerId);
		this.audioHealth.delete(peerId);
		this.emit();
	}

	/**
	 * Reinicia el ICE de una conexión, con ESPERA CRECIENTE.
	 *
	 * Por qué la espera: un ICE nuevo tarda 5-30 s en converger. Si se reiniciara cada 5 s (como
	 * antes), se tiran abajo los chequeos que estaban por funcionar y la conexión queda en
	 * "connecting" para siempre. Si después de varios intentos no hay caso, se rearma la conexión
	 * entera, también con espera creciente (hasta 1 minuto) para no entrar en un bucle.
	 */
	private tryIceRestart(peerId: string, pc: RTCPeerConnection): void {
		if (this.restartTimers.has(peerId)) return;
		const attempts = (this.iceRestarts.get(peerId) ?? 0) + 1;
		this.iceRestarts.set(peerId, attempts);
		if (attempts > 3) {
			// Se rearma de cero, pero espaciando cada vez más. Y se le avisa al otro para que rearme
			// también: si no, su conexión quedaría con los canales viejos y rechazaría la oferta nueva.
			const rearmes = (this.rebuilds.get(peerId) ?? 0) + 1;
			this.rebuilds.set(peerId, rearmes);
			this.rebuildAt.set(peerId, Date.now() + Math.min(60000, 10000 * rearmes));
			console.warn(`[pelacord-media] ${peerId}: se rearma la conexión (intento ${rearmes})`);
			this.send(peerId, {kind: 'reset'});
			this.drop(peerId);
			return;
		}
		const espera = Math.min(45000, 8000 * attempts);
		// Se cancela cualquier reinicio que ya estuviera agendado para este peer (si no, se acumulan).
		this.cancelRestart(peerId);
		const timer = setTimeout(() => {
			this.restartTimers.delete(peerId);
			// Si ya no es esta conexión (se rearmó), no se toca.
			if (this.pcs.get(peerId) !== pc) return;
			try {
				pc.restartIce();
			} catch {
				this.drop(peerId);
			}
		}, espera);
		this.restartTimers.set(peerId, timer);
	}

	/** Cancela el reinicio de ICE agendado de un peer (cuando la conexión ya se arregló). */
	private cancelRestart(peerId: string): void {
		const timer = this.restartTimers.get(peerId);
		if (!timer) return;
		clearTimeout(timer);
		this.restartTimers.delete(peerId);
	}

	/**
	 * Rearma la conexión de las DOS puntas.
	 *
	 * Por qué avisar al otro: cada conexión tiene sus "m-lines" (canales). Si uno rearma su lado y
	 * el otro no, la oferta nueva trae menos canales que los que el otro ya tiene y WebRTC la
	 * RECHAZA ("The order of m-lines in subsequent offer doesn't match order from previous
	 * offer/answer") → la llamada se cae. Pasaba al compartir pantalla y después rearmar: el canal
	 * de video queda (a propósito, para no renegociar), así que un lado tenía 2 canales y el otro 1.
	 */
	private async rebuild(peerId: string): Promise<void> {
		this.send(peerId, {kind: 'reset'});
		this.drop(peerId);
		if (this.desired.has(peerId)) await this.openPeer(peerId);
	}

	/** Rearma toda la malla: corta y vuelve a empezar (lo usa el botón "Reconectar" de la llamada). */
	async reconnect(): Promise<void> {
		await Promise.all([...this.desired].map((peerId) => {
			this.iceRestarts.delete(peerId);
			this.rebuilds.delete(peerId);
			this.rebuildAt.delete(peerId);
			return this.rebuild(peerId);
		}));
	}

	/**
	 * Vigilante: cada 5 s revisa que todos los peers del canal tengan una conexión viva.
	 *
	 * Recrea las que faltan o se cayeron (respetando la espera del rearme) y corta las que ya no
	 * corresponden. Es lo que hace que la llamada se ARREGLE SOLA: antes, si una conexión se caía,
	 * quedaba muerta hasta salir y volver a entrar al canal.
	 */
	private startWatchdog(): void {
		if (this.watchdog) return;
		this.watchdog = setInterval(() => {
			const now = Date.now();
			for (const peerId of this.desired) {
				const pc = this.pcs.get(peerId);
				if (!pc) {
					// Se espera lo que diga el rearme (si nunca se conectó, no hay espera).
					if ((this.rebuildAt.get(peerId) ?? 0) > now) continue;
					void this.openPeer(peerId);
					continue;
				}
				if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
					this.tryIceRestart(peerId, pc);
					continue;
				}
				if (pc.connectionState === 'connected') {
					void this.checkAudio(peerId, pc);
					continue;
				}
				if (pc.connectionState === 'disconnected') {
					const since = this.disconnectedAt.get(peerId) ?? now;
					// 20 s: se le da tiempo a que se arregle solo (muchas veces vuelve en unos segundos).
					if (now - since > 20000) this.tryIceRestart(peerId, pc);
					continue;
				}
				if (pc.connectionState === 'connecting' || pc.connectionState === 'new') {
					const since = this.connectingAt.get(peerId) ?? now;
					if (pc.connectionState === 'new' && this.peerSessions.get(peerId)) this.send(peerId, {kind: 'ready'});
					if (now - since > 12000) this.tryIceRestart(peerId, pc);
				}
			}
			for (const peerId of [...this.pcs.keys()]) {
				if (!this.desired.has(peerId)) this.drop(peerId);
			}
		}, 5000);
	}

	private stopWatchdog(): void {
		if (!this.watchdog) return;
		clearInterval(this.watchdog);
		this.watchdog = null;
	}

	/**
	 * Encola la señal: cada peer procesa las suyas de a UNA.
	 *
	 * Si se procesan en paralelo, el estado de la conexión cambia entre el chequeo y la llamada
	 * real (dos respuestas aplicadas a la vez) y sale "Called in wrong state: stable": esa
	 * conexión quedaba muda. Con la cola, cada mensaje ve el estado verdadero.
	 */
	private onSignal(message: {from: string; payload: unknown}): void {
		const from = message?.from;
		if (!from) return;
		const previous = this.signalChains.get(from) ?? Promise.resolve();
		const next = previous
			.then(() => this.applySignal(message))
			.catch((error) => console.warn('[pelacord-media] señal descartada:', String(error)));
		this.signalChains.set(from, next);
	}

	private async applySignal(message: {from: string; payload: unknown}): Promise<void> {
		const payload = message.payload as SignalPayload;
		if (!payload || !payload.kind) return;
		const from = message.from;

		// Si el peer no está en el canal (y nunca hablamos con él), se ignora: si no, alguien que
		// ya se fue puede rearmar la conexión y armar una guerra de reconexiones.
		if (!this.desired.has(from) && !this.pcs.has(from)) return;
		if (payload.room !== undefined && (payload.room !== this.room?.id ||
			(payload.toSession && payload.toSession !== this.room?.session) ||
			(this.peerSessions.get(from) && payload.fromSession !== this.peerSessions.get(from)))) return;

		// El otro rearmó su conexión y pide que rearmemos la nuestra: se hace de cero, así los dos
		// quedan con los mismos canales. Si no, su oferta nueva traería menos canales que los que
		// tenemos y WebRTC la rechazaría (la llamada se caía al compartir pantalla y rearmar).
		if (payload.kind === 'reset') {
			console.log(`[pelacord-media] ${from}: pidió rearmar la conexión`);
			this.drop(from);
			if (this.desired.has(from)) await this.openPeer(from);
			return;
		}

		const pc = await this.pcFor(from);
		if (this.pcs.get(from) !== pc) return;
		const polite = this.myId > from;
		if (payload.kind === 'ready') {
			if (!this.peerSessions.get(from)) return;
			const firstReady = !this.signallingReady.has(from);
			this.signallingReady.add(from);
			// El primer aviso pudo salir antes de que el otro recibiera nuestra presencia.
			if (firstReady) this.send(from, {kind: 'ready'});
			if (pc.signalingState === 'have-local-offer') {
				this.send(from, {kind: 'offer', sdp: plainSdp(pc.localDescription)});
			} else if (!pc.remoteDescription && pc.getTransceivers().length) {
				await this.sendOffer(from, pc);
			}
			return;
		}

		if (payload.kind === 'offer' && payload.sdp) {
			const collision = this.makingOffer.has(from) || pc.signalingState !== 'stable';
			if (!polite && collision) return; // el "impolítico" ignora la oferta y gana la suya
			try {
				await pc.setRemoteDescription(boostVideoSdp(payload.sdp));
			} catch (error) {
				// Se muestra QUÉ canales trae el otro y cuáles tengo yo: si se desalinean, WebRTC
				// rechaza la oferta ("The order of m-lines...") y la conexión queda muda. Antes este
				// error se perdía en un catch vacío y parecía que "la llamada no anda y listo".
				const suyos = String(payload.sdp.sdp ?? '')
					.split('\n')
					.filter((line) => line.startsWith('m='))
					.map((line) => line.slice(2).split(' ')[0])
					.join(' ');
				const mios = pc
					.getTransceivers()
					.map((transceiver) => `${transceiver.receiver.track?.kind ?? '?'}@${transceiver.mid ?? '-'}`)
					.join(' ');
				console.warn(
					`[pelacord-media] ${from}: no pude aplicar la oferta (${String(error)}) · su oferta: [${suyos}] · mis canales: [${mios}]`,
				);
				// Si fue porque los canales quedaron desalineados (pasa al compartir pantalla y después
				// rearmar una sola punta), se rearma la conexión de los DOS: si no, esta conexión queda
				// muerta y la llamada se cae.
				if (this.pcs.get(from) === pc && String(error).includes('m-lines')) void this.rebuild(from);
				return;
			}
			if (this.pcs.get(from) !== pc) return;
			this.remoteReady.add(from);
			await this.flushCandidates(from, pc);
			try {
				await pc.setLocalDescription();
			} catch (error) {
				console.warn(`[pelacord-media] ${from}: no pude armar la respuesta`, String(error));
				return;
			}
			if (this.pcs.get(from) === pc) this.send(from, {kind: 'answer', sdp: plainSdp(pc.localDescription)});
			return;
		}

		if (payload.kind === 'answer' && payload.sdp) {
			// Si la respuesta llega cuando ya no la esperábamos (duplicada o tarde) se ignora:
			// antes esto tiraba "Called in wrong state: stable" y ensuciaba la negociación.
			if (pc.signalingState !== 'have-local-offer') return;
			try {
				await pc.setRemoteDescription(boostVideoSdp(payload.sdp));
			} catch (error) {
				console.warn(`[pelacord-media] ${from}: no pude aplicar la respuesta`, String(error));
				return;
			}
			if (this.pcs.get(from) !== pc) return;
			this.remoteReady.add(from);
			await this.flushCandidates(from, pc);
			return;
		}

		if (payload.kind === 'candidate' && payload.candidate) {
			const diagnostics = this.diagnostics.get(from);
			if (diagnostics) diagnostics.received += 1;
			if (!allowRemoteCandidate(payload.candidate)) return;
			if (!this.remoteReady.has(from)) {
				const queue = this.pendingCandidates.get(from) ?? [];
				queue.push(payload.candidate);
				this.pendingCandidates.set(from, queue);
				return;
			}
			try {
				await pc.addIceCandidate(payload.candidate);
			} catch {
				// candidato inválido o duplicado
			}
		}
	}

	private async flushCandidates(peerId: string, pc: RTCPeerConnection): Promise<void> {
		const queue = this.pendingCandidates.get(peerId);
		if (!queue) return;
		this.pendingCandidates.delete(peerId);
		for (const candidate of queue) {
			try {
				await pc.addIceCandidate(candidate);
			} catch {
				// se ignora
			}
		}
	}

	private ensureAudioContext(): AudioContext {
		if (!this.audioContext) this.audioContext = new AudioContext();
		void this.audioContext.resume().catch(() => {});
		return this.audioContext;
	}

	private attachAnalyser(id: string, stream: MediaStream): void {
		this.detachAnalyser(id);
		try {
			const context = this.ensureAudioContext();
			const source = context.createMediaStreamSource(stream);
			const analyser = context.createAnalyser();
			analyser.fftSize = 512;
			source.connect(analyser);
			this.analysers.set(id, {source, analyser, data: new Uint8Array(analyser.frequencyBinCount)});
			this.startSpeakingLoop();
		} catch {
			// sin audio
		}
	}

	private detachAnalyser(id: string): void {
		this.analysers.get(id)?.source.disconnect();
		this.analysers.delete(id);
		this.lastLoud.delete(id);
		if (this.speaking.delete(id)) this.emit();
	}

	/** Última vez que cada uno superó el umbral (para que el anillo no parpadee entre sílabas). */
	private lastLoud = new Map<string, number>();

	private startSpeakingLoop(): void {
		if (this.speakingTimer) return;
		this.speakingTimer = setInterval(() => {
			let changed = false;
			const now = performance.now();
			for (const [id, entry] of this.analysers) {
				entry.analyser.getByteTimeDomainData(entry.data);
				let sum = 0;
				for (let i = 0; i < entry.data.length; i++) {
					const value = (entry.data[i] - 128) / 128;
					sum += value * value;
				}
				const level = Math.sqrt(sum / entry.data.length);
				// Histéresis: para EMPEZAR a marcar hace falta más volumen que para seguir marcando,
				// y se sostiene 300 ms después de la última sílaba. Antes el anillo verde parpadeaba
				// hasta 10 veces por segundo y cada parpadeo re-renderizaba la llamada y la barra.
				const speaking = this.speaking.has(id);
				const loud = level > (speaking ? 0.015 : 0.022);
				if (loud) this.lastLoud.set(id, now);
				if (loud && !speaking) {
					this.speaking.add(id);
					changed = true;
				} else if (!loud && speaking && now - (this.lastLoud.get(id) ?? 0) > 300) {
					this.speaking.delete(id);
					changed = true;
				}
			}
			if (changed) this.emit();
		}, 100);
	}
}

export const voiceMesh = new VoiceMesh();
