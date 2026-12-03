import {currentMusicAudio} from '@/lib/musicPlayer';

/**
 * Detecta el ritmo de la música que está sonando, para que el fondo lata con la canción.
 *
 * Se escucha una COPIA del audio (captureStream), así no se toca cómo suena ni por qué parlante
 * sale. De esa copia se mira la energía de los graves (bombo y bajo): cuando sube de golpe por
 * encima de su promedio reciente, es un golpe. Cada cuadro deja dos números en las variables CSS
 * del elemento que se suscribe:
 *   --beat  : 1 en el golpe y se apaga en ~0,3 s (para el "punch").
 *   --level : la energía de los graves suavizada, de 0 a 1 (para que respire con la canción).
 */

type Listener = (beat: number, level: number) => void;

const listeners = new Set<Listener>();
let context: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let tapped: HTMLAudioElement | null = null;
let tappedTrack: MediaStreamTrack | null = null;
let bins: Uint8Array | null = null;
let frame = 0;
let average = 0;
let previous = 0;
let fluxAverage = 0;
let floor = 1;
let ceiling = 0;
let level = 0;
let beat = 0;
let lastBeat = 0;
let lastTime = 0;

function detach(): void {
	source?.disconnect();
	source = null;
	tapped = null;
	tappedTrack = null;
}

/** Conecta el analizador al <audio> que suena ahora (cambia con cada tema). */
function tap(audio: HTMLAudioElement): boolean {
	const capture = (audio as HTMLAudioElement & {captureStream?: () => MediaStream}).captureStream;
	if (!capture) return false;
	if (tapped === audio && tappedTrack?.readyState === 'live') return true;
	let stream: MediaStream;
	try {
		stream = capture.call(audio);
	} catch {
		return false;
	}
	// La pista de audio de la copia aparece recién cuando el tema arranca.
	const track = stream.getAudioTracks()[0];
	if (!track) return false;
	detach();
	context ??= new AudioContext();
	if (context.state === 'suspended') void context.resume().catch(() => {});
	if (!analyser) {
		analyser = context.createAnalyser();
		analyser.fftSize = 1024;
		analyser.smoothingTimeConstant = 0.55;
		bins = new Uint8Array(analyser.frequencyBinCount);
	}
	// Sólo al analizador: no va a los parlantes (el <audio> ya suena por su cuenta).
	source = context.createMediaStreamSource(new MediaStream([track]));
	source.connect(analyser);
	tapped = audio;
	tappedTrack = track;
	return true;
}

/** Sólo para ajustar a mano: window.__pelacordBeatDebug = [] junta [energía, subida, nivel, golpe]. */
let debug: number[][] | null = null;

function publish(): void {
	const holder = window as unknown as {__pelacordBeatDebug?: number[][]};
	debug = Array.isArray(holder.__pelacordBeatDebug) ? holder.__pelacordBeatDebug : null;
	for (const listener of listeners) listener(beat, level);
}

function step(now: number): void {
	frame = requestAnimationFrame(step);
	const dt = lastTime ? Math.min(0.1, (now - lastTime) / 1000) : 0.016;
	lastTime = now;
	const audio = currentMusicAudio();
	const playing = Boolean(audio && !audio.paused && !audio.ended && audio.readyState >= 2);
	if (!playing || !audio || !tap(audio) || !analyser || !bins || !context) {
		// En pausa: todo baja suave a cero (sin cortes).
		beat *= Math.exp(-dt * 6);
		level *= Math.exp(-dt * 3);
		publish();
		return;
	}
	analyser.getByteFrequencyData(bins);
	const hz = context.sampleRate / analyser.fftSize;
	const from = Math.max(1, Math.floor(35 / hz));
	const to = Math.max(from + 1, Math.ceil(160 / hz));
	let sum = 0;
	for (let index = from; index <= to; index++) sum += bins[index];
	const energy = sum / ((to - from + 1) * 255);
	// Cada canción tiene otro volumen de graves: el rango se adapta solo (piso y techo que se
	// acercan de a poco a la energía actual), y "level" es dónde está la energía dentro de ese rango.
	floor = Math.min(energy, floor + (energy - floor) * Math.min(1, dt * 0.4));
	ceiling = Math.max(energy, ceiling + (energy - ceiling) * Math.min(1, dt * 0.4));
	const range = Math.max(0.04, ceiling - floor);
	const target = Math.min(1, Math.max(0, (energy - floor) / range));
	level += (target - level) * Math.min(1, dt * 5);
	// Golpe = subida brusca de los graves (el bombo), mucho mayor que las subidas normales.
	const flux = Math.max(0, energy - previous);
	previous = energy;
	average += (energy - average) * Math.min(1, dt * 1.5);
	fluxAverage += (flux - fluxAverage) * Math.min(1, dt * 2);
	// Umbrales altos a proposito: sólo los golpes fuertes (bombo marcado) disparan, no cada sonido.
	if (flux > fluxAverage * 3.4 + range * 0.12 && energy > floor + range * 0.62 && now - lastBeat > 330) {
		lastBeat = now;
		beat = Math.min(1, 0.5 + (flux / range) * 1.2);
	} else {
		beat *= Math.exp(-dt * 7);
	}
	if (debug) debug.push([Math.round(energy * 1000), Math.round(flux * 1000), Math.round(level * 100), Math.round(beat * 100)]);
	publish();
}

/** Recibe el ritmo en cada cuadro mientras haya alguien suscripto. Devuelve cómo desuscribirse. */
export function subscribeMusicBeat(listener: Listener): () => void {
	listeners.add(listener);
	if (!frame) {
		lastTime = 0;
		frame = requestAnimationFrame(step);
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && frame) {
			cancelAnimationFrame(frame);
			frame = 0;
			detach();
			beat = 0;
			level = 0;
		}
	};
}
