import {useEffect, useState} from 'react';
import {attachmentFileUrl} from '@/lib/attachmentUrl';
import {getDesktopTransport} from '@/lib/desktop';
import {getOutputVolume, routeMediaOutput, subscribeOutputVolume} from '@/lib/sounds';
import type {Attachment, Member, Message} from '@/types';

/**
 * Soundboard del grupo.
 *
 * Los sonidos viajan como registros del log de mensajes en un canal oculto: así se sincronizan,
 * se editan y se borran igual que los mensajes (llegan a todos, aunque se conecten después).
 * El archivo de audio vive en la PC del que lo subió y en la de cada uno que ya lo bajó: cada copia
 * se sirve con el mismo id, así que un sonido se puede bajar de cualquiera que lo tenga.
 *
 * Al tocar un sonido NO se manda audio por la llamada: se avisa "reproducí tal sonido" y cada uno
 * lo reproduce en su PC. Por eso cada uno puede bajarle el volumen al soundboard en general o al de
 * una persona en particular. Suena uno solo a la vez: uno nuevo corta el anterior.
 */

export const SOUNDBOARD_CHANNEL = 'pelacord-soundboard';

export interface SoundMeta {
	name: string;
	emoji?: string;
	/** Volumen propio del sonido (0 a 1), el que se elige al subirlo. */
	volume: number;
	/** Recorte: desde y hasta qué segundo suena (end null = hasta el final). */
	start: number;
	end: number | null;
	/** Duración del archivo entero, en segundos. */
	duration: number;
}

export interface Sound extends SoundMeta {
	id: string;
	ownerId: string;
	ownerName?: string;
	createdAt: number;
	attachment: Attachment;
}

export function soundContent(meta: SoundMeta): string {
	return JSON.stringify({type: 'sound', ...meta});
}

export function soundFromMessage(message: Message): Sound | null {
	const attachment = message.attachments?.[0];
	if (!attachment) return null;
	try {
		const data = JSON.parse(message.content) as Partial<SoundMeta> & {type?: string};
		if (data.type !== 'sound' || typeof data.name !== 'string') return null;
		const duration = Number(data.duration) || 0;
		const start = Math.max(0, Number(data.start) || 0);
		const end = typeof data.end === 'number' && data.end > start ? data.end : null;
		return {
			id: message.id,
			ownerId: message.authorId,
			ownerName: message.authorName,
			createdAt: message.createdAt,
			attachment,
			name: data.name.slice(0, 40),
			emoji: typeof data.emoji === 'string' ? data.emoji.slice(0, 16) : undefined,
			volume: Math.min(1, Math.max(0, typeof data.volume === 'number' ? data.volume : 1)),
			start,
			end,
			duration,
		};
	} catch {
		return null;
	}
}

export function soundsFromMessages(messages: Message[] | undefined): Sound[] {
	return (messages ?? []).map(soundFromMessage).filter((sound): sound is Sound => Boolean(sound));
}

/** Cuánto dura lo que suena (con el recorte). */
export function playedLength(sound: SoundMeta): number {
	const end = sound.end ?? sound.duration;
	return Math.max(0, end - sound.start);
}

// ---------------------------------------------------------------- preferencias ---

const MASTER_KEY = 'pelacord.soundboard.volume';
const MEMBERS_KEY = 'pelacord.soundboard.memberVolumes';
const RECENT_KEY = 'pelacord.soundboard.recent';

const listeners = new Set<() => void>();
function emit(): void {
	for (const listener of [...listeners]) listener();
}
export function subscribeSoundboard(callback: () => void): () => void {
	listeners.add(callback);
	return () => {
		listeners.delete(callback);
	};
}

function readJson<T>(key: string, fallback: T): T {
	try {
		const raw = localStorage.getItem(key);
		return raw ? (JSON.parse(raw) as T) : fallback;
	} catch {
		return fallback;
	}
}
function writeJson(key: string, value: unknown): void {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// sin espacio: queda sólo en memoria
	}
}

let master = Math.min(1, Math.max(0, Number(readJson<number>(MASTER_KEY, 0.8)) || 0));
let memberVolumes = readJson<Record<string, number>>(MEMBERS_KEY, {});
let recent = readJson<string[]>(RECENT_KEY, []);

export function getSoundboardVolume(): number {
	return master;
}
export function setSoundboardVolume(value: number): void {
	master = Math.min(1, Math.max(0, value));
	writeJson(MASTER_KEY, master);
	applyVolume();
	emit();
}
export function getMemberSoundVolume(id: string): number {
	return memberVolumes[id] ?? 1;
}
export function setMemberSoundVolume(id: string, value: number): void {
	memberVolumes = {...memberVolumes, [id]: Math.min(1, Math.max(0, value))};
	writeJson(MEMBERS_KEY, memberVolumes);
	applyVolume();
	emit();
}
function rememberRecent(id: string): void {
	recent = [id, ...recent.filter((item) => item !== id)].slice(0, 6);
	writeJson(RECENT_KEY, recent);
	emit();
}

export function useSoundboardVolume(): number {
	const [value, setValue] = useState(master);
	useEffect(() => subscribeSoundboard(() => setValue(master)), []);
	return value;
}
export function useMemberSoundVolume(id: string): number {
	const [value, setValue] = useState(() => getMemberSoundVolume(id));
	useEffect(() => {
		setValue(getMemberSoundVolume(id));
		return subscribeSoundboard(() => setValue(getMemberSoundVolume(id)));
	}, [id]);
	return value;
}
export function useRecentSoundIds(): string[] {
	const [value, setValue] = useState(recent);
	useEffect(() => subscribeSoundboard(() => setValue(recent)), []);
	return value;
}

// ------------------------------------------------------------------- archivos ---

/** URLs listas para reproducir, por id de archivo (blob o el servidor local). */
const ready = new Map<string, string>();
const loading = new Map<string, Promise<string | null>>();

async function localUrl(id: string): Promise<string | null> {
	const transport = getDesktopTransport();
	if (!transport?.hasSharedFile || !(await transport.hasSharedFile(id).catch(() => false))) return null;
	const endpoint = await transport.getFileEndpoint().catch(() => null);
	return endpoint?.port ? `http://127.0.0.1:${endpoint.port}/file/${encodeURIComponent(id)}` : null;
}

async function fetchWithTimeout(url: string, ms: number): Promise<ArrayBuffer | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	try {
		const response = await fetch(url, {signal: controller.signal});
		if (!response.ok) return null;
		return await response.arrayBuffer();
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Consigue el audio de un sonido: primero la copia propia; si no, se baja del dueño o de
 * cualquiera que esté conectado y lo tenga, y se guarda una copia (que también se sirve).
 */
export function resolveSoundUrl(sound: Sound, members: Member[]): Promise<string | null> {
	const id = sound.attachment.id;
	const cached = ready.get(id);
	if (cached) return Promise.resolve(cached);
	const pending = loading.get(id);
	if (pending) return pending;
	const job = (async () => {
		const own = await localUrl(id);
		if (own) return own;
		const candidates = new Set<string>();
		const ownerUrl = attachmentFileUrl(sound.attachment, members);
		if (/^https?:/i.test(ownerUrl)) candidates.add(ownerUrl);
		for (const member of members) {
			if (member.id === sound.ownerId || !member.fileHost || !member.filePort || member.filePort <= 0) continue;
			if (member.presence === 'offline') continue;
			candidates.add(`http://${member.fileHost}:${member.filePort}/file/${encodeURIComponent(id)}`);
		}
		for (const url of candidates) {
			const data = await fetchWithTimeout(url, 20000);
			if (!data || data.byteLength === 0) continue;
			const transport = getDesktopTransport();
			const saved = await transport
				?.cacheSharedFile?.({id, name: sound.attachment.name, mime: sound.attachment.mime, data})
				.catch(() => false);
			if (saved) {
				const local = await localUrl(id);
				if (local) return local;
			}
			return URL.createObjectURL(new Blob([data], {type: sound.attachment.mime || 'audio/mpeg'}));
		}
		return null;
	})()
		.then((url) => {
			if (url) ready.set(id, url);
			return url;
		})
		.finally(() => loading.delete(id));
	loading.set(id, job);
	return job;
}

/** Baja de a uno los sonidos que falten, así cada PC tiene todos (y los puede pasar). */
let prefetching = false;
export async function prefetchSounds(sounds: Sound[], members: Member[]): Promise<void> {
	if (prefetching) return;
	prefetching = true;
	try {
		for (const sound of sounds) {
			if (ready.has(sound.attachment.id)) continue;
			await resolveSoundUrl(sound, members);
		}
	} finally {
		prefetching = false;
	}
}

// ------------------------------------------------------------------ reproductor ---

interface Playing {
	soundId: string;
	by: string;
	audio: HTMLAudioElement;
	timer: ReturnType<typeof setInterval>;
	volume: number;
	startedAt: number;
	length: number;
}

let playing: Playing | null = null;
let generation = 0;
// Si cambia el volumen general de la app, el sonido que está sonando se ajusta al instante.
subscribeOutputVolume(() => applyVolume());

function applyVolume(): void {
	if (!playing) return;
	playing.audio.volume = Math.min(1, Math.max(0, playing.volume * master * getMemberSoundVolume(playing.by) * getOutputVolume()));
}

export function stopSoundLocal(): void {
	generation += 1;
	if (!playing) return;
	const current = playing;
	playing = null;
	clearInterval(current.timer);
	current.audio.pause();
	current.audio.removeAttribute('src');
	current.audio.load();
	emit();
}

/** Reproduce un sonido (corta el que estuviera sonando). `by` = quién lo tocó. */
export async function playSoundLocal(
	sound: Sound,
	options: {by: string; members: Member[]; sinkId: string; muted: boolean},
): Promise<void> {
	stopSoundLocal();
	const mine = generation;
	rememberRecent(sound.id);
	if (options.muted) return;
	const url = await resolveSoundUrl(sound, options.members);
	if (!url || mine !== generation) return;
	const audio = new Audio();
	audio.preload = 'auto';
	audio.src = url;
	await routeMediaOutput(audio, options.sinkId).catch(() => {});
	if (mine !== generation) return;
	const end = sound.end ?? Number.POSITIVE_INFINITY;
	const timer = setInterval(() => {
		if (playing?.audio !== audio) return;
		if (audio.currentTime >= end || audio.ended) stopSoundLocal();
	}, 30);
	playing = {soundId: sound.id, by: options.by, audio, timer, volume: sound.volume, startedAt: Date.now(), length: playedLength(sound)};
	applyVolume();
	audio.addEventListener('ended', () => {
		if (playing?.audio === audio) stopSoundLocal();
	});
	audio.addEventListener('error', () => {
		if (playing?.audio === audio) stopSoundLocal();
	});
	try {
		if (sound.start > 0) {
			await new Promise<void>((resolve) => {
				if (audio.readyState >= 1) resolve();
				else audio.addEventListener('loadedmetadata', () => resolve(), {once: true});
				setTimeout(resolve, 3000);
			});
			if (playing?.audio !== audio) return;
			audio.currentTime = sound.start;
		}
		await audio.play();
	} catch {
		if (playing?.audio === audio) stopSoundLocal();
		return;
	}
	emit();
}

export function getPlayingSound(): {soundId: string; by: string; startedAt: number; length: number} | null {
	return playing ? {soundId: playing.soundId, by: playing.by, startedAt: playing.startedAt, length: playing.length} : null;
}

export function usePlayingSound(): {soundId: string; by: string; startedAt: number; length: number} | null {
	const [value, setValue] = useState(getPlayingSound);
	useEffect(() => subscribeSoundboard(() => setValue((previous) => {
		const next = getPlayingSound();
		return previous?.soundId === next?.soundId && previous?.startedAt === next?.startedAt ? previous : next;
	})), []);
	return value;
}

/** Decodifica un archivo de audio (para la forma de onda y la duración al subirlo). */
export async function decodeAudioFile(file: Blob): Promise<AudioBuffer | null> {
	try {
		const context = new AudioContext();
		try {
			return await context.decodeAudioData(await file.arrayBuffer());
		} finally {
			void context.close().catch(() => {});
		}
	} catch {
		return null;
	}
}

/** Picos de la forma de onda (0 a 1) en `bars` columnas. */
export function waveformPeaks(buffer: AudioBuffer, bars: number): number[] {
	const data = buffer.getChannelData(0);
	const size = Math.max(1, Math.floor(data.length / bars));
	const peaks: number[] = [];
	let max = 0;
	for (let bar = 0; bar < bars; bar++) {
		let peak = 0;
		const from = bar * size;
		const to = Math.min(data.length, from + size);
		for (let index = from; index < to; index += 16) peak = Math.max(peak, Math.abs(data[index]));
		peaks.push(peak);
		max = Math.max(max, peak);
	}
	return peaks.map((peak) => (max > 0 ? peak / max : 0));
}
