import {type CSSProperties, type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Clock, Download, Link2, Pencil, Play, Plus, Search, Square, Trash2, Upload, Users, Volume2, X} from 'lucide-react';
import {createPortal} from 'react-dom';
import {EmojiChooser} from '@/components/EmojiChooser';
import {
	type Sound,
	type SoundMeta,
	decodeAudioFile,
	playSoundLocal,
	playedLength,
	resolveSoundUrl,
	setSoundboardVolume,
	stopSoundLocal,
	useRecentSoundIds,
	usePlayingSound,
	useSoundboardVolume,
	waveformPeaks,
} from '@/lib/soundboard';
import {getDesktopTransport} from '@/lib/desktop';
import {getOutputVolume, routeMediaOutput} from '@/lib/sounds';
import {useStore} from '@/state/store';

/** Ícono del soundboard (un parlante con ondas), dibujado acá para que se parezca al de la llamada. */
export function SoundboardIcon({size = 20}: {size?: number}): JSX.Element {
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M4 10v4a1 1 0 0 0 1 1h3l5 4V5L8 9H5a1 1 0 0 0-1 1z" />
			<path d="M17 9a4 4 0 0 1 0 6" />
			<path d="M19.5 6.5a7.5 7.5 0 0 1 0 11" />
			<path d="M20 2.5v2M21 3.5h-2" />
		</svg>
	);
}

function formatSeconds(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return '0.00s';
	if (value < 60) return `${value.toFixed(2)}s`;
	const minutes = Math.floor(value / 60);
	const seconds = Math.floor(value % 60);
	return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// ------------------------------------------------------------------------ botón ---

/**
 * Botón del soundboard (en el panel de voz y en la barra de la llamada). Abre el panel arriba del
 * botón; la ventana para subir sonidos queda abierta aunque se cierre el panel.
 */
export function SoundboardButton({className, iconSize = 20}: {className: string; iconSize?: number}): JSX.Element {
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [anchor, setAnchor] = useState<DOMRect | null>(null);
	const [editing, setEditing] = useState<Sound | 'new' | null>(null);
	const playing = usePlayingSound();
	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				className={`${className}${anchor ? ' is-open' : ''}${playing ? ' is-playing-sound' : ''}`}
				title="Soundboard"
				aria-label="Soundboard"
				aria-expanded={Boolean(anchor)}
				onClick={() => setAnchor((current) => (current ? null : buttonRef.current?.getBoundingClientRect() ?? null))}>
				<SoundboardIcon size={iconSize} />
			</button>
			{/* En un portal: si no, el panel queda atrapado en la capa de la barra lateral y queda abajo de todo. */}
			{anchor ? createPortal(
				<SoundboardPanel
					anchor={anchor}
					ignore={buttonRef}
					onClose={() => setAnchor(null)}
					onUpload={() => {
						setAnchor(null);
						setEditing('new');
					}}
					onEdit={(sound) => {
						setAnchor(null);
						setEditing(sound);
					}}
				/>,
				document.body,
			) : null}
			{editing ? createPortal(<SoundDialog sound={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />, document.body) : null}
		</>
	);
}

// ------------------------------------------------------------------------ panel ---

const PANEL_WIDTH = 660;
const PANEL_HEIGHT = 560;

function SoundboardPanel({
	anchor,
	ignore,
	onClose,
	onUpload,
	onEdit,
}: {
	anchor: DOMRect;
	ignore: React.RefObject<HTMLElement>;
	onClose: () => void;
	onUpload: () => void;
	onEdit: (sound: Sound) => void;
}): JSX.Element {
	const {state, sounds, soundboardPlay, soundboardStop, removeSound} = useStore();
	const panelRef = useRef<HTMLDivElement>(null);
	const groupRef = useRef<HTMLElement>(null);
	const recentRef = useRef<HTMLElement>(null);
	const [query, setQuery] = useState('');
	const [showVolume, setShowVolume] = useState(false);
	const [menu, setMenu] = useState<{sound: Sound; x: number; y: number} | null>(null);
	const volume = useSoundboardVolume();
	const recentIds = useRecentSoundIds();
	const playing = usePlayingSound();
	const inVoice = Boolean(state.voice.channelId);

	// Se cierra con un click afuera o con Escape (sin capa invisible: no tapa los botones de atrás).
	useEffect(() => {
		const onPointer = (event: PointerEvent) => {
			const target = event.target as Node;
			if (panelRef.current?.contains(target) || ignore.current?.contains(target)) return;
			if ((target as HTMLElement).closest?.('.sb-menu')) return;
			onClose();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			if (menu) setMenu(null);
			else onClose();
		};
		document.addEventListener('pointerdown', onPointer, true);
		window.addEventListener('keydown', onKey);
		return () => {
			document.removeEventListener('pointerdown', onPointer, true);
			window.removeEventListener('keydown', onKey);
		};
	}, [ignore, onClose, menu]);

	const position = useMemo<CSSProperties>(() => {
		const width = Math.min(PANEL_WIDTH, window.innerWidth - 16);
		const height = Math.min(PANEL_HEIGHT, window.innerHeight - 16);
		let left = anchor.left + anchor.width / 2 - width / 2;
		left = Math.min(Math.max(8, left), window.innerWidth - width - 8);
		// Arriba del botón si entra; si no, abajo.
		let top = anchor.top - height - 10;
		if (top < 8) top = Math.min(anchor.bottom + 10, window.innerHeight - height - 8);
		return {left, top: Math.max(8, top), width, height};
	}, [anchor]);

	const filter = query.trim().toLowerCase();
	const visible = filter ? sounds.filter((sound) => sound.name.toLowerCase().includes(filter)) : sounds;
	const recent = filter ? [] : recentIds.map((id) => sounds.find((sound) => sound.id === id)).filter((sound): sound is Sound => Boolean(sound));
	const playingSound = playing ? sounds.find((sound) => sound.id === playing.soundId) : null;
	const playingBy = playing ? (playing.by === state.me.id ? 'vos' : state.members.find((member) => member.id === playing.by)?.name ?? 'alguien') : '';

	function play(sound: Sound): void {
		if (inVoice) soundboardPlay(sound.id);
		else
			// Fuera de una llamada, tocar un sonido es escucharlo uno solo.
			void playSoundLocal(sound, {by: state.me.id, members: state.members, sinkId: state.settings.outputDeviceId, muted: false});
	}

	function stop(): void {
		if (inVoice) soundboardStop();
		else stopSoundLocal();
	}

	const renderTile = (sound: Sound) => {
		const isPlaying = playing?.soundId === sound.id;
		return (
			<button
				key={sound.id}
				type="button"
				className={`sb-tile${isPlaying ? ' is-playing' : ''}`}
				style={isPlaying ? ({'--sb-length': `${Math.max(0.2, playing?.length ?? 1)}s`} as CSSProperties) : undefined}
				title={`${sound.name} · ${formatSeconds(playedLength(sound))}${sound.ownerName ? ` · subido por ${sound.ownerName}` : ''}`}
				onClick={() => (isPlaying ? stop() : play(sound))}
				onContextMenu={(event) => {
					event.preventDefault();
					setMenu({sound, x: event.clientX, y: event.clientY});
				}}>
				{sound.emoji ? <span className="sb-tile-emoji">{sound.emoji}</span> : null}
				<span className="sb-tile-name">{sound.name}</span>
				{isPlaying ? <span className="sb-tile-progress" key={playing?.startedAt} /> : null}
			</button>
		);
	};

	return (
		<div className="sb-panel" ref={panelRef} style={position} role="dialog" aria-label="Soundboard">
			<div className="sb-top">
				<label className="sb-search">
					<Search size={18} />
					<input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Encontrá el sonido perfecto" />
					{query ? (
						<button type="button" className="sb-search-clear" aria-label="Borrar búsqueda" onClick={() => setQuery('')}>
							<X size={16} />
						</button>
					) : null}
				</label>
				<button
					type="button"
					className={`sb-icon-btn${showVolume ? ' is-active' : ''}`}
					title="Volumen del soundboard"
					aria-label="Volumen del soundboard"
					onClick={() => setShowVolume((value) => !value)}>
					<Volume2 size={20} />
				</button>
			</div>
			{showVolume ? (
				<div className="sb-volume">
					<span>Volumen del soundboard</span>
					<input
						type="range"
						min={0}
						max={1}
						step={0.01}
						value={volume}
						style={{'--fill': `${Math.round(volume * 100)}%`} as CSSProperties}
						onChange={(event) => setSoundboardVolume(Number(event.target.value))}
					/>
					<span className="sb-volume-value">{Math.round(volume * 100)}%</span>
				</div>
			) : null}
			<div className="sb-body">
				<nav className="sb-rail">
					<button type="button" className="sb-rail-btn" title="Usados recientemente" onClick={() => recentRef.current?.scrollIntoView({behavior: 'smooth'})}>
						<Clock size={20} />
					</button>
					<button type="button" className="sb-rail-btn" title="Sonidos del grupo" onClick={() => groupRef.current?.scrollIntoView({behavior: 'smooth'})}>
						<Users size={20} />
					</button>
					<div className="sb-rail-sep" />
					<button type="button" className="sb-rail-btn is-add" title="Subir un sonido" onClick={onUpload}>
						<Plus size={20} />
					</button>
				</nav>
				<div className="sb-scroll">
					{!inVoice ? <p className="sb-note">No estás en una llamada: los sonidos los escuchás sólo vos.</p> : null}
					{recent.length > 0 ? (
						<section className="sb-section" ref={recentRef}>
							<h3 className="sb-section-title">
								<Clock size={15} /> Usados recientemente
							</h3>
							<div className="sb-grid">{recent.map(renderTile)}</div>
						</section>
					) : null}
					<section className="sb-section" ref={groupRef}>
						<h3 className="sb-section-title">
							<Users size={15} /> Sonidos del grupo <span className="sb-count">{visible.length}</span>
						</h3>
						{visible.length > 0 ? (
							<div className="sb-grid">{visible.map(renderTile)}</div>
						) : filter ? (
							<p className="sb-empty">Ningún sonido se llama así.</p>
						) : (
							<div className="sb-empty">
								<p>Todavía no hay sonidos. Subí el primero y lo van a tener todos.</p>
								<button type="button" className="sb-primary" onClick={onUpload}>
									<Upload size={16} /> Subir sonido
								</button>
							</div>
						)}
					</section>
				</div>
			</div>
			<footer className="sb-footer">
				<div className="sb-now">
					{playingSound ? (
						<>
							<span className="sb-now-dot" />
							<span className="sb-now-text">
								{playingSound.emoji ? `${playingSound.emoji} ` : ''}
								{playingSound.name} <span className="sb-now-by">· lo puso {playingBy}</span>
							</span>
						</>
					) : (
						<span className="sb-now-idle">Suena uno a la vez: uno nuevo corta al anterior.</span>
					)}
				</div>
				<button type="button" className="sb-secondary" onClick={onUpload}>
					<Upload size={16} /> Subir sonido
				</button>
				<button type="button" className="sb-stop" disabled={!playing} onClick={stop} title="Frenar el sonido para todos">
					<Square size={12} fill="currentColor" strokeWidth={0} /> Frenar
				</button>
			</footer>
			{menu ? (
				<SoundMenu
					sound={menu.sound}
					x={menu.x}
					y={menu.y}
					mine={menu.sound.ownerId === state.me.id}
					onClose={() => setMenu(null)}
					onPreview={() =>
						void playSoundLocal(menu.sound, {by: state.me.id, members: state.members, sinkId: state.settings.outputDeviceId, muted: false})
					}
					onEdit={() => onEdit(menu.sound)}
					onDelete={() => removeSound(menu.sound.id)}
				/>
			) : null}
		</div>
	);
}

function SoundMenu({
	sound,
	x,
	y,
	mine,
	onClose,
	onPreview,
	onEdit,
	onDelete,
}: {
	sound: Sound;
	x: number;
	y: number;
	mine: boolean;
	onClose: () => void;
	onPreview: () => void;
	onEdit: () => void;
	onDelete: () => void;
}): JSX.Element {
	const [confirm, setConfirm] = useState(false);
	const style: CSSProperties = {left: Math.min(x, window.innerWidth - 220), top: Math.min(y, window.innerHeight - 180)};
	return (
		<div className="sb-menu" style={style} onPointerDown={(event) => event.stopPropagation()}>
			<div className="sb-menu-title">{sound.name}</div>
			<button
				type="button"
				onClick={() => {
					onPreview();
					onClose();
				}}>
				<Play size={15} /> Escuchar sólo yo
			</button>
			{mine ? (
				<>
					<button
						type="button"
						onClick={() => {
							onEdit();
							onClose();
						}}>
						<Pencil size={15} /> Editar
					</button>
					<button
						type="button"
						className="is-danger"
						onClick={() => {
							if (!confirm) {
								setConfirm(true);
								return;
							}
							onDelete();
							onClose();
						}}>
						<Trash2 size={15} /> {confirm ? 'Click otra vez para borrarlo' : 'Borrar'}
					</button>
				</>
			) : (
				<span className="sb-menu-note">Lo subió {sound.ownerName ?? 'otro'}: sólo esa persona lo edita.</span>
			)}
			<button type="button" className="sb-menu-close" onClick={onClose}>
				Cerrar
			</button>
		</div>
	);
}

// ---------------------------------------------------------------- subir / editar ---

const BARS = 120;
const MAX_FILE_BYTES = 40 * 1024 * 1024;

/**
 * Ventana para subir (o editar) un sonido: archivo, recorte con la forma de onda, nombre, emoji y
 * volumen. No hay límite de duración.
 */
function SoundDialog({sound, onClose}: {sound: Sound | null; onClose: () => void}): JSX.Element {
	const {state, addSound, updateSound} = useStore();
	const [file, setFile] = useState<File | null>(null);
	const [fileName, setFileName] = useState(sound?.attachment.name ?? '');
	const [name, setName] = useState(sound?.name ?? '');
	const [emoji, setEmoji] = useState(sound?.emoji ?? '');
	const [volume, setVolume] = useState(sound?.volume ?? 1);
	const [duration, setDuration] = useState(sound?.duration ?? 0);
	const [start, setStart] = useState(sound?.start ?? 0);
	const [end, setEnd] = useState<number>(sound?.end ?? sound?.duration ?? 0);
	const [peaks, setPeaks] = useState<number[] | null>(null);
	const [audioUrl, setAudioUrl] = useState<string | null>(null);
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(Boolean(sound));
	const [pickingEmoji, setPickingEmoji] = useState(false);
	const [link, setLink] = useState('');
	const [downloading, setDownloading] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	/** Baja el audio de un link de YouTube y lo usa como si fuera un archivo elegido. */
	async function fromYouTube(): Promise<void> {
		const url = link.trim();
		const transport = getDesktopTransport();
		if (!url || downloading) return;
		if (!transport?.youtubeSound) {
			setError('Bajar de YouTube sólo anda en la app de escritorio.');
			return;
		}
		setError('');
		setDownloading(true);
		const result = await transport.youtubeSound(url).catch(() => ({ok: false as const, error: 'No se pudo bajar el audio de ese video.'}));
		setDownloading(false);
		if (!result.ok) {
			setError(result.error);
			return;
		}
		const bytes = result.data instanceof Uint8Array ? result.data : new Uint8Array(result.data as ArrayBufferLike);
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		await choose(new File([copy], result.name, {type: result.mime}));
		setLink('');
	}

	// Al editar: se baja el audio para mostrar la forma de onda y poder escucharlo.
	useEffect(() => {
		if (!sound) return;
		let active = true;
		void (async () => {
			const url = await resolveSoundUrl(sound, state.members);
			if (!active) return;
			if (!url) {
				setLoading(false);
				setError('No se pudo bajar el audio para mostrarlo (igual podés cambiar el nombre y el volumen).');
				return;
			}
			setAudioUrl(url);
			const blob = await fetch(url).then((response) => response.blob()).catch(() => null);
			const buffer = blob ? await decodeAudioFile(blob) : null;
			if (!active) return;
			setLoading(false);
			if (buffer) {
				setPeaks(waveformPeaks(buffer, BARS));
				setDuration(buffer.duration);
				if (!sound.end) setEnd(buffer.duration);
			}
		})();
		return () => {
			active = false;
		};
		// Sólo al abrir.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !pickingEmoji) onClose();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [onClose, pickingEmoji]);

	async function choose(next: File | undefined): Promise<void> {
		if (!next) return;
		setError('');
		if (next.size > MAX_FILE_BYTES) {
			setError('Ese archivo es muy pesado (máximo 40 MB).');
			return;
		}
		setLoading(true);
		const buffer = await decodeAudioFile(next);
		setLoading(false);
		if (!buffer) {
			setError('No pude leer ese archivo de audio. Probá con un MP3, OGG, WAV o M4A.');
			return;
		}
		setFile(next);
		setFileName(next.name);
		setPeaks(waveformPeaks(buffer, BARS));
		setDuration(buffer.duration);
		setStart(0);
		setEnd(buffer.duration);
		setAudioUrl((previous) => {
			if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous);
			return URL.createObjectURL(next);
		});
		if (!name.trim()) setName(next.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 40));
	}

	useEffect(() => () => {
		if (audioUrl?.startsWith('blob:')) URL.revokeObjectURL(audioUrl);
	}, [audioUrl]);

	const canSave = Boolean(name.trim()) && (sound ? true : Boolean(file)) && !busy && !loading && !downloading;

	async function save(): Promise<void> {
		if (!canSave) return;
		const meta: SoundMeta = {
			name: name.trim().slice(0, 40),
			emoji: emoji || undefined,
			volume,
			start: duration > 0 ? Math.max(0, start) : 0,
			end: duration > 0 && end < duration - 0.01 ? end : null,
			duration,
		};
		if (sound) {
			updateSound(sound.id, meta);
			onClose();
			return;
		}
		if (!file) return;
		setBusy(true);
		const ok = await addSound(file, meta);
		setBusy(false);
		if (ok) onClose();
		else setError('No se pudo subir el sonido. Revisá que la app esté conectada y probá de nuevo.');
	}

	return (
		<div className="modal-backdrop sb-dialog-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
			<div className="sb-dialog" role="dialog" aria-label={sound ? 'Editar sonido' : 'Subí un sonido'}>
				<header className="sb-dialog-head">
					<h2>{sound ? 'Editar sonido' : 'Subí un sonido'}</h2>
					<button type="button" className="sb-icon-btn" aria-label="Cerrar" onClick={onClose}>
						<X size={20} />
					</button>
				</header>

				{peaks || loading ? (
					<div className="sb-field">
						<span className="sb-label">Previsualizar</span>
						<TrimEditor
							peaks={peaks}
							loading={loading}
							duration={duration}
							start={start}
							end={end}
							volume={volume}
							audioUrl={audioUrl}
							sinkId={state.settings.outputDeviceId}
							onChange={(nextStart, nextEnd) => {
								setStart(nextStart);
								setEnd(nextEnd);
							}}
						/>
					</div>
				) : null}

				<div className="sb-field">
					<span className="sb-label">
						Archivo <span className="sb-required">*</span>
					</span>
					<div className={`sb-file${sound ? ' is-locked' : ''}`}>
						<Upload size={18} />
						<span className="sb-file-name">{fileName || 'Elegí un archivo de audio'}</span>
						{sound ? null : (
							<button type="button" className="sb-secondary" onClick={() => inputRef.current?.click()}>
								Explorar
							</button>
						)}
						<input
							ref={inputRef}
							type="file"
							accept="audio/*,.mp3,.ogg,.wav,.m4a,.opus,.webm,.flac,.aac"
							hidden
							onChange={(event) => {
								void choose(event.target.files?.[0]);
								event.target.value = '';
							}}
						/>
					</div>
				</div>

				{sound ? null : (
					<div className="sb-field">
						<span className="sb-label">O pegá un link de YouTube</span>
						<div className="sb-file sb-link">
							<Link2 size={18} />
							<input
								className="sb-link-input"
								value={link}
								placeholder="https://www.youtube.com/watch?v=..."
								disabled={downloading}
								onChange={(event) => setLink(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === 'Enter') void fromYouTube();
								}}
							/>
							<button type="button" className="sb-secondary" disabled={!link.trim() || downloading} onClick={() => void fromYouTube()}>
								<Download size={16} /> {downloading ? 'Bajando...' : 'Bajar'}
							</button>
						</div>
						<span className="sb-hint">Se baja el audio del video y después lo recortás como cualquier archivo.</span>
					</div>
				)}

				<div className="sb-row">
					<label className="sb-field">
						<span className="sb-label">
							Nombre del sonido <span className="sb-required">*</span>
						</span>
						<input className="sb-input" value={name} maxLength={40} placeholder="Nombre del sonido" onChange={(event) => setName(event.target.value)} />
					</label>
					<div className="sb-field sb-emoji-field">
						<span className="sb-label">Emoji relacionado</span>
						<div className="sb-emoji-row">
							<button type="button" className="sb-input sb-emoji-btn" onClick={() => setPickingEmoji(true)}>
								{emoji ? <span className="sb-emoji-value">{emoji}</span> : <span className="sb-placeholder">Click para elegir</span>}
							</button>
							{emoji ? (
								<button type="button" className="sb-icon-btn" aria-label="Quitar emoji" onClick={() => setEmoji('')}>
									<X size={16} />
								</button>
							) : null}
						</div>
						{pickingEmoji ? (
							<EmojiChooser
								onSelect={(value) => {
									setEmoji(value);
									setPickingEmoji(false);
								}}
								onClose={() => setPickingEmoji(false)}
							/>
						) : null}
					</div>
				</div>

				<div className="sb-field">
					<span className="sb-label">
						Volumen del sonido <span className="sb-label-value">{Math.round(volume * 100)}%</span>
					</span>
					<input
						className="sb-range"
						type="range"
						min={0.05}
						max={1}
						step={0.01}
						value={volume}
						style={{'--fill': `${Math.round(((volume - 0.05) / 0.95) * 100)}%`} as CSSProperties}
						onChange={(event) => setVolume(Number(event.target.value))}
					/>
				</div>

				{error ? <p className="sb-error">{error}</p> : null}

				<footer className="sb-dialog-actions">
					<button type="button" className="sb-cancel" onClick={onClose}>
						Cancelar
					</button>
					<button type="button" className="sb-primary" disabled={!canSave} onClick={() => void save()}>
						{busy ? 'Subiendo...' : sound ? 'Guardar' : 'Subir'}
					</button>
				</footer>
			</div>
		</div>
	);
}

/** Forma de onda con dos manijas para recortar, y un botón para escuchar el recorte. */
function TrimEditor({
	peaks,
	loading,
	duration,
	start,
	end,
	volume,
	audioUrl,
	sinkId,
	onChange,
}: {
	peaks: number[] | null;
	loading: boolean;
	duration: number;
	start: number;
	end: number;
	volume: number;
	audioUrl: string | null;
	sinkId: string;
	onChange: (start: number, end: number) => void;
}): JSX.Element {
	const trackRef = useRef<HTMLDivElement>(null);
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [cursor, setCursor] = useState<number | null>(null);
	const drag = useRef<'start' | 'end' | null>(null);

	useEffect(() => () => {
		audioRef.current?.pause();
	}, []);

	useLayoutEffect(() => {
		if (audioRef.current) audioRef.current.volume = Math.min(1, volume * getOutputVolume());
	}, [volume]);

	// Mientras suena la vista previa: la línea avanza y se frena al llegar al final del recorte.
	useEffect(() => {
		if (!previewing) return;
		let frame = 0;
		const tick = () => {
			const audio = audioRef.current;
			if (!audio) return;
			if (audio.currentTime >= end || audio.ended || audio.paused) {
				audio.pause();
				setPreviewing(false);
				setCursor(null);
				return;
			}
			setCursor(audio.currentTime);
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [previewing, end]);

	async function togglePreview(): Promise<void> {
		if (previewing) {
			audioRef.current?.pause();
			setPreviewing(false);
			setCursor(null);
			return;
		}
		if (!audioUrl) return;
		stopSoundLocal();
		let audio = audioRef.current;
		if (!audio || audio.dataset.src !== audioUrl) {
			audio?.pause();
			audio = new Audio(audioUrl);
			audio.dataset.src = audioUrl;
			audioRef.current = audio;
			await routeMediaOutput(audio, sinkId).catch(() => {});
		}
		audio.volume = Math.min(1, volume * getOutputVolume());
		await new Promise<void>((resolve) => {
			if (audio && audio.readyState >= 1) resolve();
			else audio?.addEventListener('loadedmetadata', () => resolve(), {once: true});
			setTimeout(resolve, 3000);
		});
		audio.currentTime = start;
		try {
			await audio.play();
			setPreviewing(true);
		} catch {
			setPreviewing(false);
		}
	}

	function secondsAt(clientX: number): number {
		const rect = trackRef.current?.getBoundingClientRect();
		if (!rect || duration <= 0) return 0;
		return Math.min(duration, Math.max(0, ((clientX - rect.left) / rect.width) * duration));
	}

	function onPointerDown(event: ReactPointerEvent<HTMLDivElement>, handle: 'start' | 'end'): void {
		event.preventDefault();
		event.stopPropagation();
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		drag.current = handle;
	}

	function onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
		if (!drag.current) return;
		const value = secondsAt(event.clientX);
		const minimum = Math.min(0.1, duration / 2);
		if (drag.current === 'start') onChange(Math.min(value, end - minimum), end);
		else onChange(start, Math.max(value, start + minimum));
	}

	function onPointerUp(): void {
		drag.current = null;
	}

	const startPct = duration > 0 ? (start / duration) * 100 : 0;
	const endPct = duration > 0 ? (end / duration) * 100 : 100;
	const cursorPct = cursor !== null && duration > 0 ? (cursor / duration) * 100 : null;

	return (
		<div className="sb-trim">
			<button
				type="button"
				className="sb-trim-play"
				disabled={!audioUrl || loading}
				aria-label={previewing ? 'Pausar' : 'Escuchar el recorte'}
				onClick={() => void togglePreview()}>
				{previewing ? <Square size={14} fill="currentColor" strokeWidth={0} /> : <Play size={18} fill="currentColor" strokeWidth={0} />}
				<span className="sb-trim-time">{formatSeconds(Math.max(0, end - start))}</span>
			</button>
			<div className="sb-wave" ref={trackRef} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
				{loading || !peaks ? (
					<span className="sb-wave-loading">Cargando el audio...</span>
				) : (
					<>
						<div className="sb-wave-bars">
							{peaks.map((peak, index) => {
								const at = ((index + 0.5) / peaks.length) * 100;
								const inside = at >= startPct && at <= endPct;
								return <span key={index} className={inside ? 'is-in' : ''} style={{height: `${Math.max(6, peak * 100)}%`}} />;
							})}
						</div>
						<div className="sb-wave-shade" style={{left: 0, width: `${startPct}%`}} />
						<div className="sb-wave-shade" style={{left: `${endPct}%`, right: 0}} />
						{cursorPct !== null ? <div className="sb-wave-cursor" style={{left: `${cursorPct}%`}} /> : null}
						<div
							className="sb-wave-handle"
							style={{left: `${startPct}%`}}
							role="slider"
							aria-label="Inicio del recorte"
							aria-valuenow={Math.round(start * 100) / 100}
							onPointerDown={(event) => onPointerDown(event, 'start')}
						/>
						<div
							className="sb-wave-handle"
							style={{left: `${endPct}%`}}
							role="slider"
							aria-label="Fin del recorte"
							aria-valuenow={Math.round(end * 100) / 100}
							onPointerDown={(event) => onPointerDown(event, 'end')}
						/>
					</>
				)}
			</div>
		</div>
	);
}
