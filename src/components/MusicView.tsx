import {type PointerEvent, useEffect, useRef, useState} from 'react';
import {GripVertical, ListMusic, Loader2, Pause, Play, Plus, Search, SkipForward, Trash2, TriangleAlert, Volume2, VolumeX, X} from 'lucide-react';
import {SiSpotify} from 'react-icons/si';
import {type SpotifyPlaylist, type TrackResult, getDesktopTransport} from '@/lib/desktop';
import {currentPositionMs, type MusicState, type MusicTrack} from '@/lib/musicQueue';
import {useSpotifyImport} from '@/lib/spotifyImport';
import {SPOTIFY_GREEN, SpotifyView} from '@/components/SpotifyView';
import {SpotifyPlaylistDetail} from '@/components/SpotifyPlaylistDetail';
import {useStore} from '@/state/store';

/** Convierte un resultado de búsqueda en un tema de la cola. */
function toMusicTrack(track: TrackResult, addedBy: string): MusicTrack {
	return {
		id: track.id,
		title: track.title,
		duration: track.duration,
		thumbnail: track.thumbnail,
		author: track.author,
		url: track.url,
		addedBy,
	};
}

/** "3:45" */
function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
	const total = Math.floor(seconds);
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** Las últimas playlists de Explorar: se muestran al toque mientras llegan las nuevas. */
const DISCOVER_CACHE_KEY = 'pelacord.music.discover';
function readDiscoverCache(): SpotifyPlaylist[] {
	try {
		const parsed: unknown = JSON.parse(localStorage.getItem(DISCOVER_CACHE_KEY) ?? '[]');
		return Array.isArray(parsed) ? (parsed as SpotifyPlaylist[]) : [];
	} catch {
		return [];
	}
}

/** La miniatura de YouTube en alta (1280x720) en vez de la chica (320x180) que trae la búsqueda. */
function hiResThumb(url: string): string | null {
	return /i\.ytimg\.com\/vi\//.test(url) ? url.replace(/\/(?:mq|hq|sd)?default\.jpg.*$/, '/maxresdefault.jpg') : null;
}

/** Portada nítida: prueba la de alta y, si ese video no la tiene, vuelve a la normal. */
function SharpArt({src, className}: {src: string; className?: string}): JSX.Element {
	const hi = hiResThumb(src);
	const [fallback, setFallback] = useState(false);
	useEffect(() => setFallback(false), [src]);
	return (
		<img
			className={className}
			src={hi && !fallback ? hi : src}
			alt=""
			onError={() => setFallback(true)}
			// YouTube a veces responde con un gris de 120x90 en lugar de error.
			onLoad={(event) => {
				if (hi && !fallback && event.currentTarget.naturalWidth <= 120) setFallback(true);
			}}
		/>
	);
}

/** Búsquedas de esta sesión: volver a una búsqueda (o borrar una letra y volver) es instantáneo. */
const searchMemory = new Map<string, TrackResult[]>();
function rememberSearch(key: string, results: TrackResult[]): void {
	searchMemory.delete(key);
	searchMemory.set(key, results);
	while (searchMemory.size > 40) searchMemory.delete(searchMemory.keys().next().value as string);
}

/**
 * Barra de progreso del tema que suena. Va aparte (con su propio reloj) para que el avance de la
 * barra no re-renderice toda la vista de Música cada medio segundo.
 */
function MusicProgress({state, onSeek}: {state: MusicState; onSeek: (positionMs: number) => void}): JSX.Element | null {
	const [, tick] = useState(0);
	// Mientras se arrastra, la barra muestra adónde vas; el salto se manda al soltar.
	const [dragging, setDragging] = useState<number | null>(null);
	// El valor real del arrastre va en una ref: soltar puede llegar antes de que React re-renderice.
	const drag = useRef<number | null>(null);
	const setDrag = (value: number | null) => {
		drag.current = value;
		setDragging(value);
	};
	const paused = Boolean(state.pausedAt);
	useEffect(() => {
		if (paused || !state.track) return;
		const timer = setInterval(() => tick((value) => value + 1), 500);
		return () => clearInterval(timer);
	}, [paused, state.track]);
	if (!state.track) return null;
	const duration = state.track.duration;
	const live = Math.min(duration > 0 ? duration : Infinity, currentPositionMs(state) / 1000);
	const position = dragging ?? live;
	const percent = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
	const canSeek = duration > 0;
	const at = (event: PointerEvent<HTMLDivElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		return Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * duration;
	};
	const label = (seconds: number) => (formatDuration(seconds) === '--:--' ? '0:00' : formatDuration(seconds));
	return (
		<div className={`music-progress${canSeek ? ' is-seekable' : ''}${dragging !== null ? ' is-dragging' : ''}`}>
			<span>{label(position)}</span>
			<div
				className="music-progress-track"
				role="slider"
				tabIndex={canSeek ? 0 : -1}
				aria-label="Posición del tema"
				aria-valuemin={0}
				aria-valuemax={Math.round(duration)}
				aria-valuenow={Math.round(position)}
				aria-valuetext={label(position)}
				onPointerDown={(event) => {
					if (!canSeek || event.button !== 0) return;
					try {
						event.currentTarget.setPointerCapture(event.pointerId);
					} catch {
						// sin captura igual funciona mientras el mouse siga sobre la barra
					}
					setDrag(at(event));
				}}
				onPointerMove={(event) => {
					if (drag.current !== null) setDrag(at(event));
				}}
				onPointerUp={(event) => {
					if (drag.current === null) return;
					const target = at(event);
					setDrag(null);
					onSeek(target * 1000);
				}}
				onPointerCancel={() => setDrag(null)}
				onKeyDown={(event) => {
					if (!canSeek) return;
					const jump = event.key === 'ArrowRight' ? 10 : event.key === 'ArrowLeft' ? -10 : event.key === 'Home' ? -Infinity : null;
					if (jump === null) return;
					event.preventDefault();
					onSeek(Math.max(0, Math.min(duration, live + jump)) * 1000);
				}}>
				<div className="music-progress-fill" style={{width: `${percent}%`}} />
				{canSeek ? <div className="music-progress-thumb" style={{left: `${percent}%`}} /> : null}
			</div>
			<span>{label(duration)}</span>
		</div>
	);
}

/** Filas "fantasma" mientras llegan los resultados (en vez de una lista vacía). */
function MusicSkeleton(): JSX.Element {
	return (
		<ul className="music-list" aria-hidden="true">
			{Array.from({length: 6}, (_, index) => (
				<li key={index} className="music-row is-skeleton">
					<span className="skeleton skeleton-art" />
					<span className="music-row-info">
						<span className="skeleton skeleton-line" style={{width: `${55 + ((index * 13) % 30)}%`}} />
						<span className="skeleton skeleton-line is-short" />
					</span>
				</li>
			))}
		</ul>
	);
}

/**
 * Música: la Jam del grupo.
 *
 * El layout sigue a Spotify (lista central + barra de reproducción abajo), pero con los colores y
 * el estilo de Pelacord. Los íconos son de `lucide-react`.
 */
export function MusicView({onClose}: {onClose: () => void}): JSX.Element {
	const {state, musicState, musicPlayback, musicRetry, musicPlay, musicEnqueue, musicRemove, musicClearQueue, musicMove, musicSkip, musicJump, musicSeek, musicTogglePause, musicSetMuted, musicSetVolume} =
		useStore();
	const [query, setQuery] = useState('');
	/** Lo que se busca de verdad: cambia con Enter o después de una pausa larga. */
	const [searchTerm, setSearchTerm] = useState('');
	const [results, setResults] = useState<TrackResult[]>([]);
	const [loading, setLoading] = useState(false);
	const [tab, setTab] = useState<'search' | 'queue' | 'spotify'>('search');
	/** Para reordenar la cola arrastrando: de dónde sale y sobre cuál está. */
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const [overIndex, setOverIndex] = useState<number | null>(null);
	/** El origen del arrastre, en un ref: el estado de React puede no estar actualizado al soltar. */
	const dragFromRef = useRef<number | null>(null);
	/** Playlists destacadas para el buscador (se ven cuando no hay búsqueda). */
	// Se arranca con las últimas que se vieron (guardadas), así nunca aparece vacío mientras se actualiza.
	const [discover, setDiscover] = useState<SpotifyPlaylist[]>(readDiscoverCache);
	const [discoverLoading, setDiscoverLoading] = useState(() => readDiscoverCache().length === 0);
	/** Playlist abierta desde el buscador (se ve igual que en la pestaña de Spotify). */
	const [openDiscover, setOpenDiscover] = useState<SpotifyPlaylist | null>(null);
	const spotifyImport = useSpotifyImport();
	const muted = state.settings.musicMuted ?? false;
	const volume = state.settings.musicVolume ?? 0.8;
	/** Para controlar la Jam hay que estar en un canal de voz: si no, no hay dónde sonar. */
	const inVoice = Boolean(state.voice.channelId);
	const voiceChannel = state.channels.find(({id}) => id === state.voice.channelId);

	// Pausa corta: si dejás de escribir, busca solo (sin lanzar una búsqueda por tecla). La búsqueda
	// ahora va por la API rápida de YouTube (no por yt-dlp), así que se puede esperar menos.
	useEffect(() => {
		const timer = setTimeout(() => setSearchTerm(query), 450);
		return () => clearTimeout(timer);
	}, [query]);

	// Busca al apretar Enter o después de la pausa. Lo ya buscado se muestra al instante.
	useEffect(() => {
		const clean = searchTerm.trim();
		if (!clean) {
			setResults([]);
			setLoading(false);
			return;
		}
		const key = clean.toLowerCase();
		const cached = searchMemory.get(key);
		if (cached) {
			setResults(cached);
			setLoading(false);
			return;
		}
		let stale = false;
		setLoading(true);
		void getDesktopTransport()
			?.searchYouTube(clean, 15)
			.then((list) => {
				if (stale) return;
				const found = list ?? [];
				if (found.length > 0) rememberSearch(key, found);
				setResults(found);
			})
			.catch(() => {
				if (!stale) setResults([]);
			})
			.finally(() => {
				if (!stale) setLoading(false);
			});
		return () => {
			stale = true;
		};
	}, [searchTerm]);

	const current = musicState.track;

	// Playlists destacadas del buscador: se piden una sola vez (el proceso principal las guarda 30 min).
	useEffect(() => {
		let alive = true;
		void getDesktopTransport()
			?.spotifyDiscover()
			.then((result) => {
				const playlists = result?.playlists ?? [];
				if (!alive || playlists.length === 0) return;
				setDiscover(playlists);
				try {
					localStorage.setItem(DISCOVER_CACHE_KEY, JSON.stringify(playlists));
				} catch {
					// sin espacio: se ignora
				}
			})
			.catch(() => {})
			.finally(() => {
				if (alive) setDiscoverLoading(false);
			});
		return () => {
			alive = false;
		};
	}, []);

	// La playlist del buscador no se agrega de una: se abre para ver sus canciones (ver el detalle).

	return (
		<div className="music-view">
			<header className="music-header">
				<div className="music-brand"><ListMusic size={20} /><h1>Música</h1></div>
				<nav className="music-tabs" aria-label="Música">
					<button type="button" aria-pressed={tab === 'search'} className={tab === 'search' ? 'is-active' : ''} onClick={() => setTab('search')}>
						<Search size={15} /> Buscar
					</button>
					<button type="button" aria-pressed={tab === 'queue'} className={tab === 'queue' ? 'is-active' : ''} onClick={() => setTab('queue')}>
						<ListMusic size={15} /> Cola
						{musicState.queue.length > 0 ? <span className="music-badge">{musicState.queue.length}</span> : null}
					</button>
					<button
						type="button"
						aria-pressed={tab === 'spotify'}
						className={`spotify-tab${tab === 'spotify' ? ' is-active' : ''}`}
						onClick={() => setTab('spotify')}>
						<SiSpotify size={15} /> Spotify
					</button>
				</nav>
				<button type="button" className="music-close" onClick={onClose} aria-label="Cerrar música" title="Cerrar">
					<X size={18} />
				</button>
			</header>
			<div className="music-session" role="status">
				<span>{voiceChannel ? `Jam en ${voiceChannel.name}` : 'Suena sólo para vos · entrá a un canal de voz para escucharla con el grupo'}</span>
				{musicPlayback === 'loading' && <span className="music-session-state"><Loader2 size={15} className="music-spin" /> Cargando audio…</span>}
				{musicPlayback === 'error' && <span className="music-session-state is-error">No se pudo cargar el audio <button type="button" className="button secondary" onClick={musicRetry}>Reintentar</button></span>}
			</div>

			<div className="music-body">
				{/* Una playlist del buscador se abre para ver sus canciones, igual que en la pestaña de Spotify. */}
				{tab === 'search' && openDiscover ? (
					<SpotifyPlaylistDetail
						playlist={openDiscover}
						onBack={() => setOpenDiscover(null)}
						onShowQueue={() => setTab('queue')}
					/>
				) : null}
				{tab === 'search' && !openDiscover ? (
					<>
						<div className="music-search">
							<Search size={16} />
							<input
								className="input"
								placeholder="Buscar una canción, artista o tema… (Enter)"
								value={query}
								autoFocus
								onChange={(event) => setQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === 'Enter') setSearchTerm(event.currentTarget.value);
								}}
							/>
							{loading ? <Loader2 size={16} className="music-spin" /> : null}
						</div>
						{spotifyImport.busy && spotifyImport.progress.total > 0 ? (
							<div className="spotify-progress">
								<span>
									Agregando a la cola… {spotifyImport.progress.done}/{spotifyImport.progress.total}
								</span>
								<button type="button" className="spotify-ghost" title="Cortar" onClick={spotifyImport.cancel}>
									<X size={15} />
								</button>
							</div>
						) : null}
						{spotifyImport.error ? (
							<p className="spotify-error">
								<TriangleAlert size={15} /> {spotifyImport.error}
							</p>
						) : null}
						{spotifyImport.notice ? <p className="spotify-notice">{spotifyImport.notice}</p> : null}
						{!query.trim() ? (
							<>
								{discoverLoading && discover.length === 0 ? (
									<p className="settings-hint">
										<Loader2 size={16} className="music-spin" /> Buscando playlists de Spotify…
									</p>
								) : null}
								{discover.length > 0 ? (
									<>
										<h2 className="music-grid-title">Para escuchar ahora</h2>
										<div className="music-shortcuts">
											{discover.slice(0, 6).map((playlist) => (
												<button
													key={playlist.id}
													type="button"
													className="music-shortcut"
													title={`Ver las canciones de "${playlist.name}"`}
													onClick={() => setOpenDiscover(playlist)}>
													{playlist.image ? (
														<img src={playlist.image} alt="" loading="lazy" />
													) : (
														<span className="music-shortcut-fallback"><SiSpotify size={22} color="#ffffff" /></span>
													)}
													<span className="music-shortcut-name">{playlist.name}</span>
													<span className="music-card-play" aria-hidden="true">
														<Play size={16} fill="currentColor" />
													</span>
												</button>
											))}
										</div>
										{discover.length > 6 ? (
											<>
												<h2 className="music-grid-title">
													<SiSpotify size={16} color={SPOTIFY_GREEN} /> Playlists de Spotify
												</h2>
												<div className="music-grid">
													{discover.slice(6).map((playlist) => (
												<button
													key={playlist.id}
													type="button"
													className="music-card"
													title={`Ver las canciones de "${playlist.name}"`}
													onClick={() => setOpenDiscover(playlist)}>
													<span className="music-card-art">
														{playlist.image ? (
															<img src={playlist.image} alt="" loading="lazy" />
														) : (
															<SiSpotify size={34} color="#ffffff" />
														)}
														<span className="music-card-play" aria-hidden="true">
															<Play size={18} fill="currentColor" />
														</span>
													</span>
													<span className="music-card-name" title={playlist.name}>
														{playlist.name}
													</span>
													<span className="music-card-sub">{playlist.owner || 'Spotify'}</span>
												</button>
													))}
												</div>
											</>
										) : null}
									</>
								) : null}
							</>
						) : null}
						{!loading && searchTerm.trim() && query.trim() && results.length === 0 ? (
							<p className="settings-hint">No encontré nada con eso.</p>
						) : null}
						{loading && results.length === 0 ? <MusicSkeleton /> : null}
						<ul className={`music-list${loading && results.length > 0 ? ' is-refreshing' : ''}`}>
							{results.map((track) => (
								<li
									key={track.id}
									className={`music-row${current?.id === track.id ? ' is-playing' : ''}`}
									title={inVoice ? 'Doble click para reproducir para todos' : 'Doble click para reproducir'}
									onDoubleClick={() => {
										void musicPlay(toMusicTrack(track, state.me.name));
									}}>
									{track.thumbnail ? <img src={track.thumbnail} alt="" loading="lazy" /> : <span className="music-artwork"><ListMusic size={17} /></span>}
									<span className="music-row-info">
										<span className="music-row-title" title={track.title}>
											{current?.id === track.id ? <span className="music-eq" aria-label="Sonando"><i /><i /><i /></span> : null}
											{track.title}
										</span>
										<span className="music-row-sub">
											{track.author} · {formatDuration(track.duration)}
										</span>
									</span>
									<button
										type="button"
										className="music-row-action"
										title={inVoice ? 'Reproducir para todos' : 'Reproducir'}
										onClick={() => void musicPlay(toMusicTrack(track, state.me.name))}>
										<Play size={16} />
									</button>
									<button
										type="button"
										className="music-row-action"
										title="Agregar a la cola"
										onClick={() => void musicEnqueue(toMusicTrack(track, state.me.name))}>
										<Plus size={16} />
									</button>
								</li>
							))}
						</ul>
					</>
				) : null}
				{tab === 'queue' ? (
					<>
						<div className="music-queue-layout">
						<aside className="music-queue-now">
							{current ? (
								<>
									<div className="music-queue-art">
										{current.thumbnail ? <SharpArt src={current.thumbnail} /> : <ListMusic size={48} />}
									</div>
									<span className="music-queue-label">{inVoice ? 'Suena ahora para todos' : 'Suena ahora'}</span>
									<span className="music-queue-title">{current.title}</span>
									<span className="music-queue-sub">{current.author}</span>
									<span className="music-queue-by">La puso {current.addedBy}</span>
								</>
							) : (
								<div className="music-queue-empty">
									<ListMusic size={40} />
									<span>No hay nada sonando</span>
									<button type="button" className="music-clear" onClick={() => setTab('search')}>
										<Search size={15} /> Buscar música
									</button>
								</div>
							)}
						</aside>
						<section className="music-queue-list">
							<div className="music-queue-head">
								<div>
									<h2>A continuación</h2>
									<span>
										{musicState.queue.length > 0
											? `${musicState.queue.length} ${musicState.queue.length === 1 ? 'tema' : 'temas'} · arrastrá para cambiar el orden`
											: 'La cola está vacía: agregá temas con el + desde Buscar'}
									</span>
								</div>
								{musicState.queue.length > 0 ? (
									<button
										type="button"
										className="music-clear"
										title="Vaciar la cola (lo que está sonando sigue)"
										onClick={() => {
											if (window.confirm('¿Vaciar la cola? Lo que está sonando sigue igual.')) void musicClearQueue();
										}}>
										<Trash2 size={15} /> Vaciar
									</button>
								) : null}
							</div>
						<ul className="music-list">
							{musicState.queue.map((track, index) => (
								<li
									key={`${track.id}-${index}`}
									className={`music-row is-draggable${dragIndex === index ? ' is-dragging' : ''}${
										overIndex === index && dragFromRef.current !== null && dragFromRef.current !== index
											? ' is-drop-target'
											: ''
									}`}
									title="Arrastrala para cambiarla de lugar"
									draggable
									onDragStart={(event) => {
										dragFromRef.current = index;
										setDragIndex(index);
										event.dataTransfer.effectAllowed = 'move';
										// Chromium necesita algo en el dataTransfer para que el arrastre arranque.
										event.dataTransfer.setData('text/plain', String(index));
									}}
									onDragOver={(event) => {
										if (dragFromRef.current === null) return;
										event.preventDefault();
										event.dataTransfer.dropEffect = 'move';
										setOverIndex(index);
									}}
									onDragLeave={() => setOverIndex((value) => (value === index ? null : value))}
									onDrop={(event) => {
										event.preventDefault();
										const from = dragFromRef.current;
										if (from !== null && from !== index) void musicMove(from, index);
										dragFromRef.current = null;
										setDragIndex(null);
										setOverIndex(null);
									}}
									onDragEnd={() => {
										dragFromRef.current = null;
										setDragIndex(null);
										setOverIndex(null);
									}}>
									<span className="music-row-index">{index + 1}</span>
									<button
										type="button"
										className="music-row-jump"
										title="Reproducir ahora"
										onClick={() => void musicJump(index)}>
										<Play size={15} fill="currentColor" />
									</button>
									<img src={track.thumbnail} alt="" loading="lazy" />
									<span className="music-row-info">
										<span className="music-row-title" title={track.title}>
											{track.title}
										</span>
										<span className="music-row-sub">
											{track.author} · la puso {track.addedBy}
										</span>
									</span>
									<GripVertical size={16} className="music-row-grip" />
									<button
										type="button"
										className="music-row-action"
										title="Sacar de la cola"
										onClick={() => void musicRemove(index)}>
										<X size={16} />
									</button>
								</li>
							))}
						</ul>
						</section>
						</div>
					</>
				) : tab === 'spotify' ? (
					<SpotifyView onShowQueue={() => setTab('queue')} />
				) : null}
			</div>

			{/* Barra de reproducción, como la de Spotify. */}
			<footer className="music-bar">
				<div className="music-bar-track">
					{current ? (
						<>
							{current.thumbnail ? <img src={current.thumbnail} alt="" /> : <span className="music-artwork"><ListMusic size={17} /></span>}
							<span className="music-bar-info">
								<span className="music-bar-title" title={current.title}>
									{current.title}
								</span>
								<span className="music-bar-sub">{current.author}</span>
							</span>
						</>
					) : (
						<span className="music-bar-sub">Nada sonando</span>
					)}
				</div>
				<div className="music-bar-center">
				<div className="music-bar-controls">
					<button
						type="button"
						className="music-play"
						title={!current ? 'Reproducir la cola' : musicState.pausedAt ? 'Reanudar' : 'Pausar'}
						disabled={!current && musicState.queue.length === 0}
						onClick={() => void (current ? musicTogglePause() : musicSkip())}>
						{!current || musicState.pausedAt ? <Play size={18} /> : <Pause size={18} />}
					</button>
					<button
						type="button"
						className="music-skip"
						title="Siguiente"
						disabled={!current && !musicState.queue.length}
						onClick={() => void musicSkip()}>
						<SkipForward size={18} />
					</button>
				</div>
				<MusicProgress state={musicState} onSeek={musicSeek} />
				</div>
				<div className="music-bar-volume">
					<button
						type="button"
						className={`music-mute${muted ? ' is-active' : ''}`}
						title={muted ? 'Escuchar la música' : 'Silenciar la música'}
						onClick={() => musicSetMuted(!muted)}>
						{muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
					</button>
					<input
						type="range"
						min={0}
						max={1}
						step={0.05}
						value={volume}
						title="Volumen de la música"
						onChange={(event) => musicSetVolume(Number(event.target.value))}
					/>
				</div>
			</footer>
		</div>
	);
}
