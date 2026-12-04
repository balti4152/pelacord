import {useEffect, useState} from 'react';

/**
 * Qué transmisiones estoy mirando y a qué volumen.
 *
 * Una transmisión no se reproduce (ni imagen ni sonido) hasta que uno aprieta "Ver transmisión":
 * antes, en cuanto alguien compartía, su pantalla y su sonido arrancaban solos para todos, y si
 * compartían dos a la vez se escuchaban los dos encima.
 *
 * El volumen de cada transmisión es aparte del de la voz de esa persona (se guarda por persona).
 */

const VOLUME_KEY = 'pelacord.streamVolumes';

const watched = new Set<string>();
const listeners = new Set<() => void>();
let volumes: Record<string, number> = readVolumes();

function readVolumes(): Record<string, number> {
	try {
		const parsed = JSON.parse(localStorage.getItem(VOLUME_KEY) ?? '{}') as unknown;
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
	} catch {
		return {};
	}
}

function emit(): void {
	for (const listener of [...listeners]) listener();
}

export function subscribeStreams(callback: () => void): () => void {
	listeners.add(callback);
	return () => {
		listeners.delete(callback);
	};
}

export function isWatching(id: string): boolean {
	return watched.has(id);
}

export function watchStream(id: string): void {
	if (watched.has(id)) return;
	watched.add(id);
	emit();
}

export function unwatchStream(id: string): void {
	if (!watched.delete(id)) return;
	emit();
}

/** Deja de mirar las transmisiones de quienes ya no comparten (o todas, al salir de la llamada). */
export function pruneWatched(sharing: string[]): void {
	let changed = false;
	for (const id of [...watched]) {
		if (!sharing.includes(id)) {
			watched.delete(id);
			changed = true;
		}
	}
	if (changed) emit();
}

export function getStreamVolume(id: string): number {
	return volumes[id] ?? 1;
}

export function setStreamVolume(id: string, value: number): void {
	volumes = {...volumes, [id]: Math.min(1, Math.max(0, value))};
	try {
		localStorage.setItem(VOLUME_KEY, JSON.stringify(volumes));
	} catch {
		// sin espacio: queda sólo en memoria
	}
	emit();
}

export function useWatchedStreams(): string[] {
	const [list, setList] = useState(() => [...watched]);
	useEffect(() => subscribeStreams(() => setList((previous) => {
		const next = [...watched];
		return previous.length === next.length && previous.every((id, index) => id === next[index]) ? previous : next;
	})), []);
	return list;
}

export function useStreamVolume(id: string): number {
	const [value, setValue] = useState(() => getStreamVolume(id));
	useEffect(() => {
		setValue(getStreamVolume(id));
		return subscribeStreams(() => setValue(getStreamVolume(id)));
	}, [id]);
	return value;
}

export function useStreamVolumes(): Record<string, number> {
	const [value, setValue] = useState(volumes);
	useEffect(() => subscribeStreams(() => setValue(volumes)), []);
	return value;
}
