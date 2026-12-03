import {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Captions, Loader2, Maximize, Pause, Play, RotateCcw, Users, Volume2, VolumeX, X} from 'lucide-react';
import {getDesktopTransport} from '@/lib/desktop';
import {MOVIE_DRIFT_TOLERANCE_MS, type MovieRoomCommand, expectedPositionMs, positionOf} from '@/lib/movieRooms';
import {useStore} from '@/state/store';

/**
 * El reproductor de Pelaflix: el video lo pone el embed y los controles son nuestros.
 *
 * Dos cosas importantes:
 *  - El video NO recibe clics (el puente le apaga el `pointer-events`). Así nunca se abre
 *    publicidad: los clics los recibe nuestra capa.
 *  - Está SINCRONIZADO por la malla: el host marca el tiempo y los demás siguen. Si alguien se
 *    desvía más de 2 segundos, se lo corrige.
 */

/** Lo mínimo que usamos del <webview> (así no dependemos de los tipos de Electron acá). */
interface MovieView extends HTMLElement {
	send(channel: string, ...args: unknown[]): void;
	getWebContentsId(): number;
}

/** 7753 → "2:09:13" */
function formatTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
	const total = Math.floor(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const rest = total % 60;
	return hours > 0
		? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
		: `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * `tv`: modo "tele del mundo 3D". El video se dibuja dentro de `tv.host` (un recuadro que el mundo
 * pone justo encima de la pantalla), sin controles propios (se manejan desde el panel de la tele) y
 * con el volumen que da la distancia a la pantalla.
 */
export function MoviePlayer({tv}: {tv?: {host: HTMLElement; volume: number; onStream?: (stream: MediaStream | null) => void}} = {}): JSX.Element | null {
	const {state, myJoinedMovieRoom, movieCommand, movieHostSync, movieLeave, movieRoomViewers} = useStore();
	const room = myJoinedMovieRoom;
	const isHost = Boolean(room && room.hostId === state.me.id);
	const media = room?.media ?? null;

	const hostRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<MovieView | null>(null);
	/** El id del reproductor de adentro: lo usa el proceso principal para destrabar los subtítulos. */
	const viewIdRef = useRef(0);
	const playerRef = useRef<HTMLDivElement | null>(null);
	const [loading, setLoading] = useState(true);
	const [ready, setReady] = useState(false);
	const [error, setError] = useState('');
	const [paused, setPaused] = useState(true);
	const [position, setPosition] = useState(0);
	const [duration, setDuration] = useState(0);
	const [volume, setVolume] = useState(1);
	const [muted, setMuted] = useState(false);
	/** Subtítulos: los elige cada uno. El botón destraba la barra del reproductor. */
	const [subsOpen, setSubsOpen] = useState(false);
	/** Los controles se esconden solos si no movés el mouse (como en cualquier reproductor). */
	const [controlesVisibles, setControlesVisibles] = useState(true);
	const hideTimer = useRef<number | null>(null);

	const mostrarControles = useCallback(() => {
		setControlesVisibles(true);
		if (hideTimer.current) window.clearTimeout(hideTimer.current);
		hideTimer.current = window.setTimeout(() => {
			// Sólo se esconden si está reproduciendo: pausado se quedan a la vista.
			if (!pausedRef.current) setControlesVisibles(false);
		}, 3000);
	}, []);
	/** Para que el host pueda leer su posición real sin depender del render. */
	const positionRef = useRef(0);
	const pausedRef = useRef(true);
	pausedRef.current = paused;
	// Cuándo se leyó esa posición: el reproductor la informa cada ~2 s, así que entre lecturas se
	// estima (posición + lo que pasó). Antes se usaba la lectura vieja tal cual: el host mandaba a la
	// sala un tiempo hasta 2 s atrasado y el video se corregía solo, saltando para atrás cada rato.
	const positionAtRef = useRef(Date.now());
	if (positionRef.current !== position) {
		positionRef.current = position;
		positionAtRef.current = Date.now();
	}
	/** Por dónde va MI video ahora (en milisegundos). */
	const livePositionMs = useCallback(() => {
		const base = positionRef.current * 1000;
		return pausedRef.current ? base : base + Math.min(5000, Date.now() - positionAtRef.current);
	}, []);
	/** Cuándo mandó el host su última posición: ese eco no se corrige (es su propio tiempo). */
	const selfSyncAt = useRef(0);
	const hostSyncNow = useCallback(() => {
		selfSyncAt.current = Date.now();
		movieHostSync(livePositionMs(), pausedRef.current);
	}, [livePositionMs, movieHostSync]);
	/** Cuándo me llegó la versión actual de la sala, y con qué `updatedAt` (ver el efecto de seguimiento). */
	const roomArrivedAt = useRef(Date.now());
	const roomStampRef = useRef(0);

	/** Le manda un comando al reproductor de adentro (sólo cuando el <webview> ya está listo). */
	const send = useCallback(
		(command: string, args: unknown[] = []) => {
			const view = viewRef.current;
			if (!ready || !view || typeof view.send !== 'function') return;
			try {
				view.send('pelacord:movie-command', {command, args});
			} catch {
				// Si se adelantó, se ignora: los efectos se vuelven a aplicar solos.
			}
		},
		[ready],
	);

	/** Una acción del usuario: se aplica acá (respuesta inmediata) y se manda a la sala. */
	const act = useCallback(
		(command: MovieRoomCommand) => {
			if (command.kind === 'play') {
				send('play');
				// Optimista: el embed no siempre avisa, así el botón cambia al toque.
				setPaused(false);
			} else if (command.kind === 'pause') {
				send('pause');
				setPaused(true);
			} else if (command.kind === 'seek') {
				send('seek', [Math.round(command.positionMs / 1000)]);
			}
			movieCommand(command);
			// El host, después de mover algo, manda su posición real para que todos queden iguales.
			// OJO: `positionRef` está en SEGUNDOS (viene de `currentTime`), y la sala guarda
			// MILISEGUNDOS: sin el *1000 la sala decía "60 ms" con el video en el segundo 60 y el
			// invitado quedaba clavado al principio.
			if (isHost) {
				setTimeout(hostSyncNow, 400);
			}
		},
		[hostSyncNow, isHost, movieCommand, send],
	);

	// El <webview> se crea una sola vez por película (cambiarle el src lo recargaría).
	useEffect(() => {
		const host = hostRef.current;
		if (!host || !media || !room) return;
		setLoading(true);
		setError('');
		setSubsOpen(false);
		const startSeconds = Math.max(0, Math.floor(positionOf(room) / 1000));
		setPosition(startSeconds);
		const view = document.createElement('webview') as MovieView;
		const url =
			`https://cinesrc.st/embed/${media.mediaType}/${media.tmdbId}` +
			// controls=true es necesario para que exista el botón de subtítulos (el puente esconde su
			// barra con CSS, así que no se ve nada de su interfaz).
			`?controls=true&color=%23e50914&autoplay=false&muted=false&continueprompt=false` +
			`&t=${startSeconds}`;
		view.setAttribute('src', url);
		view.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture');
		view.className = 'movie-webview';
		host.appendChild(view);
		viewRef.current = view;

		const onIpc = (event: Event) => {
			const detail = event as Event & {channel?: string; args?: unknown[]};
			const payload = (detail.args ?? [])[0] as Record<string, unknown> | undefined;
			if (!payload) return;
			const type = String(payload.type ?? '');
			if (typeof payload.paused === 'boolean') setPaused(payload.paused);
			if (typeof payload.currentTime === 'number') setPosition(payload.currentTime);
			if (typeof payload.duration === 'number' && payload.duration > 0) setDuration(payload.duration);
			// La duración y el tiempo también se piden con los getters (el embed no los manda siempre
			// por eventos, y sin la duración la barra para adelantar no sirve).
			if (typeof payload.result === 'number') {
				if (payload.command === 'getDuration' && payload.result > 0) setDuration(payload.result);
				if (payload.command === 'getCurrentTime') setPosition(payload.result);
			}
			// El estado de pausa se pregunta con el getter: el embed no manda los eventos play/pause
			// cuando se lo carga directo en un webview (sólo postea si está dentro de un iframe).
			if (payload.command === 'getPaused' && typeof payload.result === 'boolean') setPaused(payload.result);
			if (type === 'cinesrc:play') setPaused(false);
			if (type === 'cinesrc:pause') setPaused(true);
			if (type === 'cinesrc:ready' || type === 'cinesrc:loadedmetadata') setLoading(false);
			if (type === 'cinesrc:error') {
				setLoading(false);
				setError('El reproductor no pudo cargar la película. Probá más tarde o con otra.');
			}
		};
		const onReady = () => {
			setLoading(false);
			setReady(true);
			viewIdRef.current = typeof view.getWebContentsId === 'function' ? view.getWebContentsId() : 0;
		};
		view.addEventListener('ipc-message', onIpc);
		view.addEventListener('dom-ready', onReady);

		return () => {
			view.removeEventListener('ipc-message', onIpc);
			view.removeEventListener('dom-ready', onReady);
			// Se vuelve a trabar el reproductor (barra escondida y sin clics).
			if (viewIdRef.current) void getDesktopTransport()?.movieSubtitles(viewIdRef.current, false).catch(() => {});
			try {
				view.remove();
			} catch {
				// ya estaba afuera
			}
			viewRef.current = null;
			viewIdRef.current = 0;
			setReady(false);
			setSubsOpen(false);
		};
		// Se rearma sólo si cambia la película.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [media?.tmdbId, media?.mediaType]);

	// Los que NO son host siguen al host: si se desviaron mucho, se corrigen.
	useEffect(() => {
		// El host también sigue a la sala: así las órdenes de los demás (pausa, adelantar desde la
		// tele del mundo) le llegan a SU reproductor, que es el que manda el tiempo.
		if (!room) return;
		// La llegada de esta versión se anota ACÁ, antes de usarla (antes lo hacía otro efecto que
		// corría después: se calculaba con la hora de la versión anterior y el desvío salía mal).
		if (room.updatedAt !== roomStampRef.current) {
			roomStampRef.current = room.updatedAt;
			roomArrivedAt.current = Date.now();
		}
		// Por dónde va la sala, calculado con MI reloj desde que me llegó esta versión (ver
		// expectedPositionMs): así un desfase de relojes entre las máquinas no lo corre para siempre.
		const expected = expectedPositionMs(room, roomArrivedAt.current);
		const drift = livePositionMs() - expected;
		if (room.paused !== pausedRef.current) {
			send(room.paused ? 'pause' : 'play');
			// Optimista: si no, el host podía reafirmar el estado viejo antes de enterarse.
			if (ready) setPaused(room.paused);
			return;
		}
		// El host no se corrige con el eco de su propia posición (sí con lo que ordenan los demás).
		const ownEcho = isHost && Date.now() - selfSyncAt.current < 1500;
		if (!ownEcho && Math.abs(drift) > MOVIE_DRIFT_TOLERANCE_MS) {
			send('seek', [Math.round(expected / 1000)]);
			positionRef.current = expected / 1000;
			positionAtRef.current = Date.now();
		}
		// `ready` va en las dependencias: si el estado de la sala llega antes de que el reproductor
		// esté listo, el comando se perdería y el invitado quedaría pausado para siempre.
	}, [isHost, room, room?.updatedAt, room?.paused, room?.positionMs, send, ready, livePositionMs]);

	// El host reafirma su posición cada 4 s (así el que entra tarde se sincroniza enseguida).
	useEffect(() => {
		if (!isHost) return;
		// `positionRef` en SEGUNDOS → la sala en MILISEGUNDOS (ver la nota en `act`).
		const timer = setInterval(hostSyncNow, 4000);
		return () => clearInterval(timer);
	}, [isHost, hostSyncNow]);

	// El volumen se aplica apenas el reproductor está listo.
	useEffect(() => {
		if (!ready) return;
		send('setVolume', [muted ? 0 : tv ? tv.volume : volume]);
	}, [muted, volume, ready, send, tv?.volume]);

	// La duración, el tiempo y el estado de pausa se piden cada tanto: el embed no siempre los manda
	// por eventos, y sin ellos la barra para adelantar y el botón de play/pausa quedan inutilizables.
	useEffect(() => {
		if (!ready) return;
		const pedir = () => {
			send('getDuration');
			send('getCurrentTime');
			send('getPaused');
		};
		pedir();
		const timer = setInterval(pedir, 2000);
		return () => clearInterval(timer);
	}, [ready, send]);

	useEffect(() => {
		if (tv) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') movieLeave();
			if (event.code === 'Space') {
				event.preventDefault();
				act(paused ? {kind: 'play'} : {kind: 'pause'});
			}
			mostrarControles();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [act, movieLeave, mostrarControles, paused, tv]);

	// Los controles se esconden si no se mueve el mouse; pausado (o con los subtítulos abiertos) se
	// quedan siempre a la vista.
	useEffect(() => {
		if (paused || subsOpen) {
			if (hideTimer.current) window.clearTimeout(hideTimer.current);
			setControlesVisibles(true);
			return;
		}
		mostrarControles();
		return () => {
			if (hideTimer.current) window.clearTimeout(hideTimer.current);
		};
	}, [paused, subsOpen, mostrarControles]);

	/** Subtítulos: los elige cada uno. Destraba la barra del reproductor y abre su panel. */
	const toggleSubtitles = useCallback(() => {
		setSubsOpen((open) => {
			const next = !open;
			if (viewIdRef.current) {
				void getDesktopTransport()
					?.movieSubtitles(viewIdRef.current, next)
					.catch(() => {});
			}
			return next;
		});
	}, []);

	// En la tele del mundo 3D: el video del reproductor se captura como stream y el mundo lo dibuja
	// sobre la pantalla (si la captura falla, queda el recuadro de siempre).
	const onStream = tv?.onStream;
	useEffect(() => {
		if (!onStream || !ready || !viewIdRef.current) return;
		let alive = true;
		let stream: MediaStream | null = null;
		void (async () => {
			try {
				const id = await getDesktopTransport()?.movieMediaSource?.(viewIdRef.current);
				if (!id || !alive) return;
				stream = await navigator.mediaDevices.getUserMedia({
					audio: false,
					video: {mandatory: {chromeMediaSource: 'tab', chromeMediaSourceId: id, maxWidth: 1280, maxHeight: 720, maxFrameRate: 30}} as unknown as MediaTrackConstraints,
				});
				if (!alive) {
					stream.getTracks().forEach((t) => t.stop());
					return;
				}
				onStream(stream);
			} catch (error) {
				console.warn('[pelacord] no se pudo poner la peli en la tele', error);
			}
		})();
		return () => {
			alive = false;
			stream?.getTracks().forEach((t) => t.stop());
			onStream(null);
		};
	}, [onStream, ready, media?.tmdbId]);

	if (!room || !media) return null;

	if (tv) {
		return createPortal(
			<div className="movie-tv">
				<div className="movie-stage" ref={hostRef} />
				{loading ? <span className="movie-tv-loading"><Loader2 size={34} className="music-spin" /></span> : null}
			</div>,
			tv.host,
		);
	}

	const viewers = movieRoomViewers(room.id).length + (isHost ? 1 : 0);

	async function fullscreen(): Promise<void> {
		try {
			await playerRef.current?.requestFullscreen();
		} catch {
			// si el navegador no deja, no pasa nada
		}
	}

	return createPortal(
		<div className={`movie-overlay${controlesVisibles ? '' : ' is-idle'}`} ref={playerRef} onMouseMove={mostrarControles}>
			<header className="movie-top">
				<span className={`movie-live${isHost ? ' is-host' : ''}`} />
				<span className="movie-top-title">{media.title}</span>
				{media.year ? <span className="movie-top-year">{media.year}</span> : null}
				{!isHost ? <span className="movie-top-badge">Siguiendo a {room.hostName}</span> : <span className="movie-top-badge is-host">La estás compartiendo</span>}
				<span className="movie-viewers" title={viewers === 1 ? 'Estás mirando solo' : `${viewers} mirando`}>
					<Users size={14} /> {viewers}
				</span>
				<button type="button" className="movie-icon-button" title="Salir (Esc)" onClick={movieLeave}>
					<X size={18} />
				</button>
			</header>

			<div className="movie-stage" ref={hostRef}>
				{!paused || subsOpen ? null : (
					<button
						type="button"
						className="movie-click-shield"
						title={loading ? 'Cargando…' : 'Reproducir'}
						onClick={() => act({kind: 'play'})}>
						{loading ? <Loader2 size={54} className="music-spin" /> : <Play size={64} />}
					</button>
				)}
			</div>

			{error ? <p className="movie-error">{error}</p> : null}

			<footer className="movie-controls">
				<button
					type="button"
					className="movie-icon-button"
					title={paused ? 'Reproducir' : 'Pausar'}
					disabled={Boolean(error)}
					onClick={() => act(paused ? {kind: 'play'} : {kind: 'pause'})}>
					{paused ? <Play size={20} /> : <Pause size={20} />}
				</button>
				<button
					type="button"
					className="movie-icon-button"
					title="Volver al principio"
					disabled={Boolean(error)}
					onClick={() => act({kind: 'seek', positionMs: 0})}>
					<RotateCcw size={18} />
				</button>
				<span className="movie-time">{formatTime(position)}</span>
				<input
					className="movie-seek"
					type="range"
					min={0}
					max={Math.max(1, Math.floor(duration))}
					value={Math.min(Math.floor(position), Math.max(1, Math.floor(duration)))}
					onChange={(event) => {
						const seconds = Number(event.target.value);
						setPosition(seconds);
						act({kind: 'seek', positionMs: seconds * 1000});
					}}
				/>
				<span className="movie-time">{formatTime(duration)}</span>
				<button
					type="button"
					className="movie-icon-button"
					title={muted ? 'Activar sonido' : 'Silenciar'}
					onClick={() => {
						setMuted((value) => !value);
						send('setMuted', [!muted]);
					}}>
					{muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
				</button>
				<input
					className="movie-volume"
					type="range"
					min={0}
					max={1}
					step={0.05}
					value={volume}
					title="Volumen"
					onChange={(event) => {
						const value = Number(event.target.value);
						setVolume(value);
						send('setVolume', [value]);
					}}
				/>
				<button type="button" className="movie-icon-button" title="Pantalla completa" onClick={() => void fullscreen()}>
					<Maximize size={18} />
				</button>
				<button
					type="button"
					className={`movie-icon-button${subsOpen ? ' is-active' : ''}`}
					title={subsOpen ? 'Listo, ya elegí' : 'Subtítulos, calidad y servidor (controles del reproductor)'}
					onClick={toggleSubtitles}>
					<Captions size={18} />
				</button>
			</footer>

			{subsOpen ? (
				<p className="movie-hint">
					Elegí <strong>subtítulos, calidad o servidor</strong> en la barra del reproductor (abajo). Cuando
					termines, apretá este botón otra vez.
				</p>
			) : null}
		</div>,
		document.body,
	);
}
