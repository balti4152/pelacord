import {type ReactNode, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ChevronLeft, ChevronRight, Clapperboard, Info, Loader2, Play, Search, Star, Users, X} from 'lucide-react';
import {type TmdbMovie, type TmdbRow, getDesktopTransport} from '@/lib/desktop';
import {roomLabel} from '@/lib/movieRooms';
import {ColorAvatar} from '@/components/primitives';
import {MoviePlayer} from '@/components/MoviePlayer';
import {useStore} from '@/state/store';
import '@/styles/movies.css';

/** 128 → "2 h 8 min" */
function formatRuntime(minutes: number): string {
	if (!Number.isFinite(minutes) || minutes <= 0) return '';
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return hours > 0 ? `${hours} h ${rest} min` : `${rest} min`;
}

/** Año · nota · duración (la nota con un ícono, sin emojis). */
function Meta({movie}: {movie: TmdbMovie}): JSX.Element {
	return (
		<p className="pf-meta">
			{movie.rating > 0 ? (
				<span className="pf-meta-score">
					<Star size={13} />
					{movie.rating.toFixed(1)}
				</span>
			) : null}
			{movie.year ? <span>{movie.year}</span> : null}
			{movie.runtime > 0 ? <span>{formatRuntime(movie.runtime)}</span> : null}
			<span className="pf-meta-badge">{movie.mediaType === 'tv' ? 'Serie' : 'Película'}</span>
		</p>
	);
}

/**
 * Fila que se desliza de costado (estilo Spotify): título con las flechas a la derecha.
 * Las tarjetas ya no se agrandan al pasar el mouse (se cortaban arriba y abajo) y la fila sólo
 * scrollea de costado: la rueda del mouse sigue moviendo la página.
 */
function Row({title, children}: {title: string; children: ReactNode}): JSX.Element {
	const trackRef = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState({start: true, end: false});
	const measure = useCallback(() => {
		const track = trackRef.current;
		if (!track) return;
		const start = track.scrollLeft <= 2;
		const end = track.scrollLeft + track.clientWidth >= track.scrollWidth - 2;
		setEdges((prev) => (prev.start === start && prev.end === end ? prev : {start, end}));
	}, []);
	useEffect(() => {
		measure();
		const track = trackRef.current;
		if (!track) return;
		const observer = new ResizeObserver(measure);
		observer.observe(track);
		return () => observer.disconnect();
	}, [measure, children]);
	const scroll = (direction: number) => {
		const track = trackRef.current;
		if (track) track.scrollBy({left: direction * track.clientWidth * 0.85, behavior: 'smooth'});
	};
	return (
		<section className="pf-row">
			<div className="pf-row-head">
				<h2 className="pf-row-title">{title}</h2>
				{edges.start && edges.end ? null : (
					<div className="pf-row-arrows">
						<button type="button" className="pf-row-arrow" aria-label="Anteriores" disabled={edges.start} onClick={() => scroll(-1)}>
							<ChevronLeft size={18} />
						</button>
						<button type="button" className="pf-row-arrow" aria-label="Siguientes" disabled={edges.end} onClick={() => scroll(1)}>
							<ChevronRight size={18} />
						</button>
					</div>
				)}
			</div>
			<div className="pf-row-track" ref={trackRef} onScroll={measure}>
				{children}
			</div>
		</section>
	);
}

/**
 * Pelaflix: el catálogo y las salas del grupo, armado como Netflix.
 *
 * Portada grande que va rotando, el top 10 con los números gigantes, filas de tarjetas anchas que
 * se deslizan y las salas en vivo (quién está mirando qué). Todo sale de TMDB; las salas viajan
 * por la malla.
 */
export function MoviesView({onClose}: {onClose: () => void}): JSX.Element {
	const {movieRoomsList, myMovieRoom, myJoinedMovieRoom, movieOpen, movieJoin, movieRoomViewers, state} = useStore();
	const [rows, setRows] = useState<TmdbRow[]>([]);
	const [hero, setHero] = useState<TmdbMovie | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState('');
	const [query, setQuery] = useState('');
	const [results, setResults] = useState<TmdbMovie[] | null>(null);
	const [searching, setSearching] = useState(false);
	const [selected, setSelected] = useState<TmdbMovie | null>(null);
	const [heroIndex, setHeroIndex] = useState(0);
	const searchRef = useRef(0);

	// El catálogo se pide una sola vez.
	useEffect(() => {
		let alive = true;
		void getDesktopTransport()
			?.tmdbRows()
			.then((data) => {
				if (!alive) return;
				setRows(data?.rows ?? []);
				setHero(data?.hero ?? null);
				if (!data?.ok) setError('No se pudo traer el catálogo.');
			})
			.catch(() => {
				if (alive) setError('No se pudo traer el catálogo.');
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, []);

	// Búsqueda: si dejás de escribir, busca.
	useEffect(() => {
		const clean = query.trim();
		if (!clean) {
			setResults(null);
			setSearching(false);
			return;
		}
		setSearching(true);
		const token = ++searchRef.current;
		const timer = setTimeout(() => {
			void getDesktopTransport()
				?.tmdbSearch(clean)
				.then((data) => {
					if (searchRef.current === token) setResults(data?.movies ?? []);
				})
				.catch(() => {
					if (searchRef.current === token) setResults([]);
				})
				.finally(() => {
					if (searchRef.current === token) setSearching(false);
				});
		}, 400);
		return () => clearTimeout(timer);
	}, [query]);

	// La portada va rotando entre la destacada y las primeras de la primera fila.
	const heroes = useMemo(() => {
		const list = [hero, ...(rows[0]?.movies ?? []).slice(0, 5)].filter((movie): movie is TmdbMovie => Boolean(movie?.backdrop));
		return list.filter((movie, index) => list.findIndex((other) => other.id === movie.id) === index);
	}, [hero, rows]);
	useEffect(() => {
		if (heroes.length < 2 || selected || results) return;
		const timer = setInterval(() => setHeroIndex((index) => (index + 1) % heroes.length), 9000);
		return () => clearInterval(timer);
	}, [heroes.length, selected, results]);
	const featured = heroes[heroIndex % Math.max(1, heroes.length)] ?? null;

	// Top 10: lo mejor votado de todo el catálogo.
	const top10 = useMemo(() => {
		const all = rows.flatMap((row) => row.movies);
		const unique = all.filter((movie, index) => all.findIndex((other) => other.id === movie.id) === index);
		return unique.filter((movie) => movie.poster).sort((a, b) => b.popularity - a.popularity).slice(0, 10);
	}, [rows]);

	/** Ver algo: si ya estoy en una sala como host, cambia ESA; si no, me crea la mía. */
	function ver(movie: TmdbMovie): void {
		setSelected(null);
		movieOpen({tmdbId: movie.id, mediaType: movie.mediaType, title: movie.title, poster: movie.poster, year: movie.year});
	}

	const card = (movie: TmdbMovie) => (
		<button key={movie.id} type="button" className="pf-card" title={movie.title} onClick={() => setSelected(movie)}>
			<span className="pf-card-art">
				{movie.backdrop ? <img src={movie.backdrop} alt="" loading="lazy" /> : movie.poster ? <img src={movie.poster} alt="" loading="lazy" /> : null}
				<span
					className="pf-card-play"
					role="presentation"
					onClick={(event) => {
						event.stopPropagation();
						ver(movie);
					}}>
					<Play size={18} fill="currentColor" />
				</span>
			</span>
			<span className="pf-card-name">{movie.title}</span>
			<span className="pf-card-sub">
				{movie.rating > 0 ? <span className="pf-meta-score"><Star size={11} />{movie.rating.toFixed(1)}</span> : null}
				{movie.year ? <span>{movie.year}</span> : null}
				<span>{movie.mediaType === 'tv' ? 'Serie' : 'Película'}</span>
			</span>
		</button>
	);

	return (
		<div className="movies-view pf">
			<header className="pf-header">
				<span className="pf-brand">
					<Clapperboard size={18} />
					Pelaflix
				</span>
				<nav className="pf-tabs" aria-label="Pelaflix">
					<button type="button" className={!results ? 'is-active' : ''} onClick={() => setQuery('')}>Inicio</button>
					<button type="button" className={results ? 'is-active' : ''} onClick={() => document.getElementById('pf-search-input')?.focus()}>Buscar</button>
				</nav>
				{movieRoomsList.length > 0 ? <span className="pf-live-pill"><span className="pf-live-dot" />{movieRoomsList.length} en vivo</span> : null}
				<label className="pf-search">
					<Search size={16} />
					<input id="pf-search-input" placeholder="Películas y series…" value={query} onChange={(event) => setQuery(event.target.value)} />
					{searching ? <Loader2 size={15} className="music-spin" /> : query ? (
						<button type="button" className="pf-search-clear" aria-label="Borrar búsqueda" onClick={() => setQuery('')}>
							<X size={14} />
						</button>
					) : null}
				</label>
				<button type="button" className="pf-icon" onClick={onClose} title="Cerrar" aria-label="Cerrar Pelaflix">
					<X size={18} />
				</button>
			</header>

			<div className="pf-body">

			{results ? (
				<div className="pf-results">
					<h2 className="pf-row-title">Resultados para “{query.trim()}”</h2>
					{results.length === 0 && !searching ? <p className="pf-hint">No encontré nada con eso.</p> : null}
					<div className="pf-grid">{results.map(card)}</div>
				</div>
			) : (
				<>
					{featured ? (
						<section className="pf-hero" key={featured.id}>
							<div className="pf-hero-art" style={{backgroundImage: `url("${featured.backdrop}")`}} />
							<div className="pf-hero-shade" />
							<div className="pf-hero-info">
								<h1 className="pf-hero-title">{featured.title}</h1>
								<Meta movie={featured} />
								<p className="pf-hero-overview">{featured.overview}</p>
								<div className="pf-actions">
									<button type="button" className="pf-btn is-play" onClick={() => ver(featured)}>
										<Play size={22} fill="currentColor" /> Reproducir
									</button>
									<button type="button" className="pf-btn is-more" onClick={() => setSelected(featured)}>
										<Info size={22} /> Más información
									</button>
								</div>
							</div>
							{heroes.length > 1 ? (
								<div className="pf-hero-dots">
									{heroes.map((movie, index) => (
										<button key={movie.id} type="button" aria-label={movie.title} className={index === heroIndex % heroes.length ? 'is-active' : ''} onClick={() => setHeroIndex(index)} />
									))}
								</div>
							) : null}
						</section>
					) : (
						<div className="pf-hero-empty">
							{loading ? <p className="pf-hint"><Loader2 size={16} className="music-spin" /> Trayendo el catálogo…</p> : null}
							{error ? <p className="pf-hint is-error">{error}</p> : null}
						</div>
					)}

					<div className="pf-rows">
						{movieRoomsList.length > 0 ? (
							<Row title="Mirando ahora">
								{movieRoomsList.map((room, index) => {
									const soyHost = room.hostId === state.me.id;
									const mirando = myJoinedMovieRoom?.id === room.id;
									const viewers = movieRoomViewers(room.id);
									const total = viewers.length + (soyHost ? 1 : 0);
									return (
										<article key={room.id} className={`pf-room${mirando ? ' is-watching' : ''}`}>
											<span className="pf-room-art">
												{room.media.poster ? <img src={room.media.poster} alt="" loading="lazy" /> : null}
												<span className="pf-room-live"><span className="pf-live-dot" />{roomLabel(index)}</span>
											</span>
											<span className="pf-room-body">
												<span className="pf-room-title" title={room.media.title}>{room.media.title}</span>
												<span className="pf-room-host">{soyHost ? 'La estás compartiendo' : `La comparte ${room.hostName}`}</span>
												<span className="pf-room-foot">
													<span className="pf-room-viewers">
														{soyHost ? <ColorAvatar name={state.me.name} color={state.me.avatarColor} url={state.me.avatarUrl} size={20} /> : null}
														{viewers.slice(0, 3).map((peer) => <ColorAvatar key={peer.id} name={peer.name} color={peer.color} url={peer.avatarUrl} size={20} />)}
														<span className="pf-room-count"><Users size={12} /> {total}</span>
													</span>
													<button type="button" className="pf-btn is-small" onClick={() => movieJoin(room.id)}>
														{mirando ? 'Estás mirando' : 'Entrar'}
													</button>
												</span>
											</span>
										</article>
									);
								})}
							</Row>
						) : null}

						{top10.length >= 5 ? (
							<Row title="Top 10 de la semana">
								{top10.map((movie, index) => (
									<button key={movie.id} type="button" className="pf-top" title={movie.title} onClick={() => setSelected(movie)}>
										<span className="pf-top-number" aria-hidden="true">{index + 1}</span>
										<img src={movie.poster} alt={movie.title} loading="lazy" />
									</button>
								))}
							</Row>
						) : null}

						{rows.map((row) => (
							<Row key={row.title} title={row.title}>
								{row.movies.map(card)}
							</Row>
						))}
					</div>
				</>
			)}

			<p className="pf-credit">Datos e imágenes: TMDB</p>
			</div>

			{selected ? (
				<div className="pf-modal" onClick={() => setSelected(null)}>
					<div className="pf-modal-card" onClick={(event) => event.stopPropagation()}>
						<div className="pf-modal-art" style={selected.backdrop ? {backgroundImage: `url("${selected.backdrop}")`} : undefined}>
							<div className="pf-modal-shade" />
							<button type="button" className="pf-modal-close" onClick={() => setSelected(null)} aria-label="Cerrar">
								<X size={20} />
							</button>
							<div className="pf-modal-head">
								<h2>{selected.title}</h2>
								<div className="pf-actions">
									<button type="button" className="pf-btn is-play" onClick={() => ver(selected)}>
										<Play size={20} fill="currentColor" /> {myMovieRoom ? 'Poner en mi sala' : 'Reproducir'}
									</button>
								</div>
							</div>
						</div>
						<div className="pf-modal-body">
							<div>
								<Meta movie={selected} />
								<p className="pf-modal-overview">{selected.overview || 'Sin sinopsis.'}</p>
							</div>
							<aside className="pf-modal-side">
								{selected.genres.length > 0 ? (
									<p>
										<span>Géneros: </span>
										{selected.genres.join(', ')}
									</p>
								) : null}
								{myMovieRoom || myJoinedMovieRoom ? (
									<p>
										{myMovieRoom
											? 'Estás compartiendo una sala: esto se la cambia a todos los que están mirando.'
											: 'Estás en la sala de otro: esto te crea una sala nueva tuya.'}
									</p>
								) : (
									<p>Se abre una sala: tus amigos pueden entrar y mirar sincronizados.</p>
								)}
							</aside>
						</div>
					</div>
				</div>
			) : null}

			<MoviePlayer />
		</div>
	);
}
