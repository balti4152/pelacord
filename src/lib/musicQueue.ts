/**
 * Estado de la Jam.
 *
 * OJO: esto NO vive en Firestore. La música es tiempo real y va por la MALLA (P2P), igual que la
 * voz y la presencia: el host difunde el estado y los demás lo aplican. Ponerlo en Firestore
 * quemaba la cuota diaria (nos pasó) y dejaba la música sin funcionar cuando Firebase fallaba.
 *
 * Acá quedan sólo el tipo y las cuentas puras (nada de red).
 */
export interface MusicTrack {
	/** Id del video (YouTube) o id propio si vino de otro lado. */
	id: string;
	title: string;
	/** Segundos. 0 si no se sabe. */
	duration: number;
	thumbnail: string;
	author: string;
	/** Link del video, para volver a sacarle el audio cuando haga falta. */
	url: string;
	/** Quién la agregó (para mostrarlo en la cola). */
	addedBy: string;
}

export interface MusicState {
	/** Qué se está reproduciendo (null = nada). */
	track: MusicTrack | null;
	/** Momento en que arrancó la pista actual (para calcular el segundo en que va). */
	startedAt: number;
	/** Si está pausada, momento de la pausa (null = sonando). */
	pausedAt: number | null;
	/** Posición guardada, en milisegundos (se usa al pausar y al retomar). */
	positionMs: number;
	/** Versión de la cola y los controles; los anuncios periódicos conservan esta versión. */
	revision?: number;
	/** Distingue dos reproducciones consecutivas del mismo tema. */
	playbackId?: string;
	/** Quién mantiene el estado (el id más chico del canal). */
	hostId: string | null;
	/** Lo que viene después. */
	queue: MusicTrack[];
}

export const EMPTY_MUSIC_STATE: MusicState = {
	track: null,
	startedAt: 0,
	pausedAt: null,
	positionMs: 0,
	hostId: null,
	queue: [],
};

/** Lo que el host difunde por la malla. */
export interface MusicBroadcast {
	channelId: string;
	state: MusicState;
	voiceSession?: string;
	serial?: number;
}

/** Comandos que cualquiera le manda al host (estilo Jam: todos controlan). */
export type MusicCommand =
	| {kind: 'play'; track: MusicTrack | null; startAtMs?: number}
	| {kind: 'pause'; paused: boolean}
	| {kind: 'skip'}
	/** Mover la barra de progreso: el mismo tema sigue desde otro segundo (para todos). */
	| {kind: 'seek'; positionMs: number}
	| {kind: 'enqueue'; track: MusicTrack}
	/** Una playlist entera de una sola vez: un solo mensaje y el orden queda garantizado. */
	| {kind: 'enqueueMany'; tracks: MusicTrack[]}
	/** Vacía la cola (lo que está sonando sigue sonando). */
	| {kind: 'clearQueue'}
	| {kind: 'remove'; index: number}
	/** Saltar de una a un tema de la cola (sale de la cola y empieza a sonar). */
	| {kind: 'jump'; index: number}
	| {kind: 'move'; from: number; to: number}
	/** Un peer le pasa su Jam al host (cuando el host arrancó sin nada). */
	| {kind: 'adopt'; state: MusicState};

/**
 * Elige quién manda el audio, de forma DETERMINÍSTICA.
 *
 * Todos calculan lo mismo a partir de la lista de gente en el canal (el id más chico), así que
 * nunca puede haber dos hosts al mismo tiempo. Antes la elección era "el primero que escribe en
 * la base", y si dos miraban al mismo tiempo los dos se ponían de host: se escuchaban dos
 * canciones encimadas y la pausa de uno no afectaba al otro.
 */
export function electHost(participantIds: string[]): string | null {
	if (participantIds.length === 0) return null;
	return [...participantIds].sort()[0] ?? null;
}

/** En qué segundo va la pista actual, según el reloj compartido. */
export function currentPositionMs(state: MusicState, now = Date.now()): number {
	if (!state.track) return 0;
	if (state.pausedAt) return state.positionMs;
	const since = state.startedAt ? now - state.startedAt : 0;
	return Math.max(0, since);
}

/** Cuánto se desvía el audio local respecto de la Jam (en milisegundos). */
export function musicDriftMs(state: MusicState, localPositionMs: number, arrivedAt: number, now = Date.now()): number {
	return localPositionMs - expectedJamPositionMs(state, arrivedAt, now);
}

/**
 * Cuánto se tolera antes de corregir el audio local.
 *
 * Si fuera muy chico, cualquier diferencia obligaría a saltar y se escucharía cortado; muy grande y
 * se nota que uno va atrasado respecto del otro.
 */
export const MUSIC_DRIFT_TOLERANCE_MS = 450;

/**
 * La "versión" del estado de la Jam.
 *
 * Cambia sólo cuando la Jam cambia DE VERDAD (tema, arranque, pausa o salto), no en cada
 * reafirmación: sirve para saber si hay que volver a medir el tiempo desde cero.
 */
export function musicStamp(state: MusicState): string {
	return `${state.track?.id ?? ''}|${state.startedAt}|${state.pausedAt ?? ''}|${state.positionMs}`;
}

/**
 * Por dónde va la Jam, medido con MI reloj desde que me llegó esta versión.
 *
 * Se usa el momento de llegada y NO el `startedAt` del host a propósito: mezclar el reloj del host
 * con el mío convierte cualquier desfase de relojes en un error de posición permanente (uno se
 * corregiría para siempre y no escucharía nada bien).
 */
export function expectedJamPositionMs(state: MusicState, arrivedAt: number, now = Date.now()): number {
	if (!state.track) return 0;
	if (state.pausedAt) return Math.max(0, state.positionMs);
	return Math.max(0, state.positionMs + (now - arrivedAt));
}

/**
 * La "foto" del momento actual: es lo que se difunde por la malla.
 *
 * `positionMs` pasa a significar "por dónde va AHORA" y `startedAt` el momento de la foto. Así el
 * que la recibe calcula el segundo con SU reloj desde que le llegó, sin depender del reloj de nadie
 * más. Es el mismo truco que usa Pelaflix con las películas (y por eso los dos se sincronizan igual).
 */
export function musicSnapshot(state: MusicState, now = Date.now()): MusicState {
	return {...state, positionMs: currentPositionMs(state, now), startedAt: now};
}

export function receiveMusicSnapshot(state: MusicState, now = Date.now()): MusicState {
	return {...state, startedAt: state.track ? now - Math.max(0, state.positionMs) : 0};
}

/**
 * Hasta acá se corrige con la VELOCIDAD (sin saltar): más allá, se salta.
 *
 * Un salto en el medio de un tema se escucha como un corte; con la velocidad se llega al mismo
 * lugar sin que se note (el tono no cambia: Chromium mantiene el pitch).
 */
export const MUSIC_NUDGE_LIMIT_MS = 4000;

/** Qué hacer con mi audio según cuánto se desvió de la Jam. */
export type MusicSyncAction = {kind: 'ok'} | {kind: 'nudge'; rate: number} | {kind: 'seek'};

/**
 * Decide si el audio local está bien, si hay que ajustarlo con la velocidad o si hay que saltar.
 *
 * Atrasado (drift negativo) → se acelera un poco; adelantado → se frena un poco.
 */
export function musicSyncAction(
	driftMs: number,
	toleranceMs = MUSIC_DRIFT_TOLERANCE_MS,
	nudgeLimitMs = MUSIC_NUDGE_LIMIT_MS,
): MusicSyncAction {
	const distance = Math.abs(driftMs);
	if (distance <= toleranceMs) return {kind: 'ok'};
	if (distance <= nudgeLimitMs) {
		// Proporcional: un desvío chico se corrige suave (3%, inaudible) y uno grande más rápido
		// (hasta 8%). Con un 5% fijo, 4 s de atraso tardaban más de un minuto en alinearse.
		const amount = Math.min(0.08, Math.max(0.03, distance / 40000));
		const rate = driftMs < 0 ? 1 + amount : 1 - amount;
		return {kind: 'nudge', rate: Math.round(rate * 1000) / 1000};
	}
	return {kind: 'seek'};
}

/**
 * ¿Dos fotos de la Jam son "la misma"? (mismo tema, misma reproducción, misma cola y casi el
 * mismo segundo). El host reafirma cada pocos segundos: si nada cambió de verdad, no hace falta
 * re-renderizar la app entera, alcanza con guardar el reloj nuevo.
 */
export function sameMusicMoment(a: MusicState | undefined, b: MusicState, toleranceMs = 300): boolean {
	if (!a) return false;
	if (a.track?.id !== b.track?.id || a.playbackId !== b.playbackId || a.revision !== b.revision) return false;
	if (Boolean(a.pausedAt) !== Boolean(b.pausedAt) || a.hostId !== b.hostId) return false;
	if (a.queue.length !== b.queue.length || a.queue.some((track, index) => track.id !== b.queue[index]?.id)) return false;
	if (a.pausedAt) return Math.abs(a.positionMs - b.positionMs) <= toleranceMs;
	return Math.abs(a.startedAt - b.startedAt) <= toleranceMs;
}

/** Agrega un tema al final de la cola. */
export function appendToQueue(state: MusicState, track: MusicTrack): MusicTrack[] {
	return [...state.queue, track];
}

/** Saca un tema de la cola por posición (0 = el primero que viene). */
export function removeFromQueue(state: MusicState, index: number): MusicTrack[] {
	return state.queue.filter((_, i) => i !== index);
}

/** Mueve un tema de lugar en la cola (para reordenar). */
export function moveInQueue(state: MusicState, from: number, to: number): MusicTrack[] {
	const queue = [...state.queue];
	if (from < 0 || from >= queue.length || to < 0 || to >= queue.length) return queue;
	const [item] = queue.splice(from, 1);
	queue.splice(to, 0, item);
	return queue;
}

/** Aplica un comando sobre el estado (lo hace el host cuando recibe una orden). */
export function applyMusicCommand(state: MusicState, command: MusicCommand, now = Date.now()): MusicState {
	if (command.kind === 'adopt') return state;
	const revision = (state.revision ?? 0) + 1;
	const changed = {...state, revision};
	const playbackId = `${now}:${revision}`;
	if (command.kind === 'play') {
		return {
			...changed,
			playbackId,
			track: command.track,
			startedAt: command.track ? now - (command.startAtMs ?? 0) : 0,
			pausedAt: null,
			positionMs: command.startAtMs ?? 0,
		};
	}
	if (command.kind === 'pause') {
		if (!state.track || command.paused === Boolean(state.pausedAt)) return state;
		return command.paused
			? {...changed, pausedAt: now, positionMs: currentPositionMs(state, now)}
			: {...changed, pausedAt: null, startedAt: now - state.positionMs};
	}
	if (command.kind === 'seek') {
		if (!state.track) return state;
		const durationMs = state.track.duration > 0 ? state.track.duration * 1000 : Infinity;
		const position = Math.max(0, Math.min(command.positionMs, durationMs - 500));
		return state.pausedAt
			? {...changed, positionMs: position}
			: {...changed, startedAt: now - position, positionMs: position};
	}
	if (command.kind === 'skip') {
		const [next, ...rest] = state.queue;
		return {...changed, playbackId, track: next ?? null, queue: rest, startedAt: next ? now : 0, positionMs: 0, pausedAt: null};
	}
	// Si no suena nada, lo que se agrega a la cola arranca solo (no queda la cola quieta sin play).
	if (command.kind === 'enqueue' || command.kind === 'enqueueMany') {
		const queue = command.kind === 'enqueue' ? appendToQueue(state, command.track) : [...state.queue, ...command.tracks];
		if (state.track || queue.length === 0) return {...changed, queue};
		const [next, ...rest] = queue;
		return {...changed, playbackId, track: next, queue: rest, startedAt: now, positionMs: 0, pausedAt: null};
	}
	if (command.kind === 'jump') {
		const next = state.queue[command.index];
		if (!next) return state;
		return {...changed, playbackId, track: next, queue: removeFromQueue(state, command.index), startedAt: now, positionMs: 0, pausedAt: null};
	}
	if (command.kind === 'clearQueue') return {...changed, queue: []};
	if (command.kind === 'remove') return {...changed, queue: removeFromQueue(state, command.index)};
	if (command.kind === 'move') return {...changed, queue: moveInQueue(state, command.from, command.to)};
	return state;
}
