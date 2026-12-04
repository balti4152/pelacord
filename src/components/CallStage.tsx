import {type CSSProperties, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {ChevronDown, ChevronUp, Maximize, Minimize, Square, Users, Volume2, VolumeX} from 'lucide-react';
import {ColorAvatar, Icon, IconButton} from '@/components/primitives';
import {
	useLocalScreen,
	useMeshRemotes,
	useMeshStates,
	useSpeakingIds,
} from '@/components/RemoteMedia';
import {SoundboardButton} from '@/components/Soundboard';
import {ProfilePopover, UserContextMenu, type UserLike, userFromParticipant} from '@/components/UserMenu';
import {openSharePicker} from '@/lib/sharePicker';
import {setStreamVolume, unwatchStream, useStreamVolumes, useWatchedStreams, watchStream} from '@/lib/streamWatch';
import {useStore} from '@/state/store';
import type {VoiceParticipant} from '@/types';

const STATE_TITLE: Record<string, string> = {
	new: 'Conectando',
	connecting: 'Conectando',
	connected: 'Conectado',
	disconnected: 'Sin conexión',
	failed: 'Falló',
	closed: 'Cerrado',
};

interface Quality {
	height: number;
	fps: number;
}

/**
 * Video solo-imagen: el audio va aparte (RemoteAudio). Va con `object-fit: contain` y posición
 * absoluta, así se ACHICA para entrar entero en el recuadro (antes, con la tira de participantes
 * abierta, se cortaba arriba y abajo).
 */
function VideoSurface({stream, onQuality}: {stream: MediaStream; onQuality?: (quality: Quality) => void}): JSX.Element {
	const ref = useRef<HTMLVideoElement>(null);
	useEffect(() => {
		if (!ref.current) return;
		ref.current.srcObject = stream;
		void ref.current.play().catch(() => {});
	}, [stream]);
	// Resolución y cuadros por segundo reales de lo que llega (para la etiqueta "720p 30 FPS").
	useEffect(() => {
		const video = ref.current;
		if (!video || !onQuality) return;
		let frames = 0;
		let handle = 0;
		const withFrames = video as HTMLVideoElement & {
			requestVideoFrameCallback?: (callback: () => void) => number;
			cancelVideoFrameCallback?: (handle: number) => void;
		};
		const count = () => {
			frames += 1;
			handle = withFrames.requestVideoFrameCallback?.(count) ?? 0;
		};
		handle = withFrames.requestVideoFrameCallback?.(count) ?? 0;
		const timer = setInterval(() => {
			onQuality({height: video.videoHeight, fps: frames});
			frames = 0;
		}, 1000);
		return () => {
			clearInterval(timer);
			if (handle) withFrames.cancelVideoFrameCallback?.(handle);
		};
	}, [stream, onQuality]);
	return <video ref={ref} autoPlay playsInline muted />;
}

function ParticipantAvatar({participant, size}: {participant: VoiceParticipant; size: number}): JSX.Element {
	return (
		<ColorAvatar
			name={participant.name}
			color={participant.color}
			url={participant.avatarUrl}
			crop={participant.avatarCrop}
			decoration={participant.decoration}
			decorationColor={participant.decorationColor}
			customDeco={participant.customDeco}
			decoImage={participant.decoImage}
			decoSize={participant.decoSize}
			original={participant.original}
			size={size}
		/>
	);
}

/**
 * Tarjeta de un participante (en la grilla o en la tira de abajo). Si comparte pantalla y no la
 * estás mirando, muestra "Ver transmisión": no se reproduce nada hasta que uno lo pide.
 */
function StageTile({
	participant,
	isMe,
	video,
	speaking,
	state,
	compact,
	onWatch,
	onStopWatch,
	onExpand,
	onMenu,
}: {
	participant: VoiceParticipant;
	isMe: boolean;
	video: MediaStream | null;
	speaking: boolean;
	state: string;
	compact: boolean;
	onWatch: () => void;
	onStopWatch?: () => void;
	onExpand: () => void;
	onMenu: (x: number, y: number) => void;
}): JSX.Element {
	const classes = ['stage-tile'];
	if (speaking) classes.push('is-speaking');
	if (compact) classes.push('is-compact');
	if (video) classes.push('has-video');
	const offerWatch = participant.sharing && !video;
	return (
		<div
			className={classes.join(' ')}
			style={{'--tile-color': participant.color} as CSSProperties}
			onClick={() => {
				if (video) onExpand();
				else if (offerWatch) onWatch();
			}}
			onContextMenu={(event) => {
				event.preventDefault();
				onMenu(event.clientX, event.clientY);
			}}
			role={video || offerWatch ? 'button' : undefined}
			title={video ? 'Click para verla en grande' : offerWatch ? 'Click para ver la transmisión' : 'Click derecho para el volumen'}>
			<div className="stage-tile-media">
				{video ? <VideoSurface stream={video} /> : <ParticipantAvatar participant={participant} size={compact ? 56 : 92} />}
			</div>
			{offerWatch ? (
				<div className="stage-tile-watch">
					<span className="stage-watch-btn">{isMe ? 'Ver mi transmisión' : 'Ver transmisión'}</span>
				</div>
			) : null}
			{participant.sharing ? <span className="stage-live">EN VIVO</span> : null}
			{video && onStopWatch ? (
				<button
					type="button"
					className="stage-tile-stop"
					title="Dejar de ver esta transmisión"
					onClick={(event) => {
						event.stopPropagation();
						onStopWatch();
					}}>
					<Icon name="eyeOff" size={14} />
					<span>Dejar de ver</span>
				</button>
			) : null}
			<div className="stage-tile-name">
				{participant.deafened ? <Icon name="headphonesOff" size={13} /> : participant.muted ? <Icon name="micOff" size={13} /> : null}
				{video ? <Icon name="screenShare" size={12} /> : null}
				<span>{isMe ? `${participant.name} (vos)` : participant.name}</span>
			</div>
			{!isMe ? <span className={`stage-tile-status is-${state}`} title={STATE_TITLE[state] ?? state} /> : null}
		</div>
	);
}

function useElapsed(joinedAt: number | null): string {
	const [, force] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => force((value) => value + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	if (!joinedAt) return '00:00';
	const total = Math.max(0, Math.floor((Date.now() - joinedAt) / 1000));
	const seconds = total % 60;
	const minutes = Math.floor(total / 60) % 60;
	const hours = Math.floor(total / 3600);
	const pad = (value: number) => String(value).padStart(2, '0');
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** El cronómetro va aparte: así sólo él se re-renderiza cada segundo, no toda la llamada. */
function CallTimer({joinedAt}: {joinedAt: number | null}): JSX.Element {
	const elapsed = useElapsed(joinedAt);
	return <span className="call-stage-timer">{elapsed}</span>;
}

function VolumeRow({label, value, onChange}: {label: string; value: number; onChange: (value: number) => void}): JSX.Element {
	return (
		<label className="stage-volume-row">
			<span className="stage-volume-label" title={label}>
				{label}
			</span>
			<input
				type="range"
				min={0}
				max={1}
				step={0.01}
				value={value}
				style={{'--fill': `${Math.round(value * 100)}%`} as CSSProperties}
				onChange={(event) => onChange(Number(event.target.value))}
			/>
			<span className="stage-volume-value">{Math.round(value * 100)}%</span>
		</label>
	);
}

/**
 * Volumen de la TRANSMISIÓN, nada más (cada una que estés mirando). El general está en Ajustes, el
 * soundboard en su panel, y la voz o el soundboard de cada persona con click derecho sobre ella.
 */
function StageVolume({streams}: {streams: {id: string; name: string}[]}): JSX.Element {
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLDivElement>(null);
	const streamVolumes = useStreamVolumes();
	const none = streams.length === 0;
	const silent = !none && streams.every((stream) => (streamVolumes[stream.id] ?? 1) <= 0.001);
	useEffect(() => {
		if (!open) return;
		const onPointer = (event: PointerEvent) => {
			if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener('pointerdown', onPointer, true);
		return () => document.removeEventListener('pointerdown', onPointer, true);
	}, [open]);
	useEffect(() => {
		if (none) setOpen(false);
	}, [none]);
	return (
		<div className="stage-volume" ref={wrapRef}>
			<button
				type="button"
				className={`stage-tool${open ? ' is-active' : ''}`}
				disabled={none}
				title={none ? 'Volumen de la transmisión (no estás mirando ninguna)' : 'Volumen de la transmisión'}
				aria-label="Volumen de la transmisión"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}>
				{silent ? <VolumeX size={22} /> : <Volume2 size={22} />}
			</button>
			{open ? (
				<div className="stage-volume-pop">
					<div className="stage-volume-title">Volumen de la transmisión</div>
					{streams.map((stream) => (
						<VolumeRow
							key={stream.id}
							label={streams.length > 1 ? stream.name : 'Transmisión'}
							value={streamVolumes[stream.id] ?? 1}
							onChange={(value) => setStreamVolume(stream.id, value)}
						/>
					))}
					<p className="stage-volume-hint">Sólo cambia el sonido de la transmisión. La voz y el soundboard de cada uno: click derecho sobre esa persona.</p>
				</div>
			) : null}
		</div>
	);
}

const TILE_GAP = 12;
const TILE_ASPECT = 16 / 9;

/**
 * Tamaño de cada tarjeta de la llamada para que TODAS entren en el espacio, sin pisarse.
 * Prueba cada cantidad de columnas y se queda con la que deja las tarjetas más grandes.
 */
export function fitTiles(width: number, height: number, count: number): {width: number; height: number} {
	if (count <= 0 || width <= 0 || height <= 0) return {width: 0, height: 0};
	let best = 0;
	for (let columns = 1; columns <= count; columns++) {
		const rows = Math.ceil(count / columns);
		const byWidth = (width - (columns - 1) * TILE_GAP) / columns;
		const byHeight = ((height - (rows - 1) * TILE_GAP) / rows) * TILE_ASPECT;
		best = Math.max(best, Math.min(byWidth, byHeight));
	}
	const tileWidth = Math.floor(Math.max(120, best));
	return {width: tileWidth, height: Math.floor(tileWidth / TILE_ASPECT)};
}

function useTileSize(element: HTMLDivElement | null, count: number): {width: number; height: number} {
	const [size, setSize] = useState({width: 0, height: 0});
	useLayoutEffect(() => {
		if (!element) return;
		const measure = () => {
			const next = fitTiles(element.clientWidth, element.clientHeight, count);
			setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [element, count]);
	return size;
}

export function CallStage(): JSX.Element | null {
	const {state, dispatch, sendPeerCommand} = useStore();
	const {voice} = state;
	const remotes = useMeshRemotes();
	const meshStates = useMeshStates();
	const localScreen = useLocalScreen();
	const speakingIds = useSpeakingIds();
	const watched = useWatchedStreams();
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [menu, setMenu] = useState<{id: string; x: number; y: number} | null>(null);
	const [profile, setProfile] = useState<UserLike | null>(null);
	const [hideStrip, setHideStrip] = useState(false);
	const [quality, setQuality] = useState<Quality | null>(null);
	const [fullscreen, setFullscreen] = useState(false);
	const stageRef = useRef<HTMLDivElement>(null);
	const [gridEl, setGridEl] = useState<HTMLDivElement | null>(null);

	useEffect(() => {
		const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
		document.addEventListener('fullscreenchange', onChange);
		return () => document.removeEventListener('fullscreenchange', onChange);
	}, []);

	// Escape cierra el menú o vuelve a la grilla.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || document.fullscreenElement) return;
			if (menu) setMenu(null);
			else if (expandedId) setExpandedId(null);
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [menu, expandedId]);

	const channelId = voice.channelId;
	const connected = channelId ? state.voiceMembers[channelId] ?? [] : [];
	// Si el que estaba en grande deja de compartir y no hay otra cosa para ver, se vuelve a la grilla.
	const expandedSharing = expandedId ? connected.some((p) => p.id === expandedId && p.sharing) || (expandedId === state.me.id && voice.sharing) : false;
	useEffect(() => {
		if (expandedId && !expandedSharing) setExpandedId(null);
	}, [expandedId, expandedSharing]);
	useEffect(() => setQuality(null), [expandedId]);

	const tileCount = connected.some((p) => p.id === state.me.id) ? connected.length : connected.length + 1;
	const tile = useTileSize(gridEl, tileCount);

	if (!channelId) return null;

	const channel = state.channels.find((c) => c.id === channelId);
	const me: VoiceParticipant = {
		id: state.me.id,
		name: state.me.name,
		color: state.me.avatarColor,
		avatarUrl: state.me.avatarUrl,
		avatarCrop: state.me.avatarCrop,
		decoration: state.me.decoration,
		decorationColor: state.me.decorationColor,
		customDeco: state.me.customDeco,
		decoImage: state.me.decoImage,
		decoSize: state.me.decoSize,
		original: state.me.particleOriginal,
		muted: voice.muted,
		deafened: voice.deafened,
		sharing: voice.sharing,
	};
	const roster = connected.some((p) => p.id === state.me.id)
		? connected.map((p) => (p.id === state.me.id ? {...p, sharing: voice.sharing} : p))
		: [...connected, me];
	const remoteCount = roster.length - 1;
	const readyCount = roster.filter((participant) => participant.id !== state.me.id && meshStates[participant.id] === 'connected').length;

	function videoFor(id: string): MediaStream | null {
		// Sólo lo que estás MIRANDO: una transmisión no se reproduce hasta apretar "Ver transmisión".
		if (!watched.includes(id)) return null;
		const participant = roster.find((p) => p.id === id);
		if (id !== state.me.id && participant && !participant.sharing) return null;
		const stream = id === state.me.id ? localScreen : remotes.find((remote) => remote.peerId === id)?.video ?? null;
		if (!stream) return null;
		const track = stream.getVideoTracks()[0];
		return track && track.readyState === 'live' && !(id !== state.me.id && track.muted) ? stream : null;
	}
	function stateFor(id: string): string {
		if (id === state.me.id) return 'connected';
		return meshStates[id] ?? 'new';
	}
	function watch(id: string): void {
		watchStream(id);
		setExpandedId(id);
	}

	const expanded = expandedId ? roster.find((p) => p.id === expandedId) ?? null : null;
	const expandedVideo = expanded ? videoFor(expanded.id) : null;
	const menuParticipant = menu ? roster.find((p) => p.id === menu.id) ?? null : null;
	const watchedStreams = roster
		.filter((participant) => participant.id !== state.me.id && participant.sharing && watched.includes(participant.id))
		.map((participant) => ({id: participant.id, name: participant.name}));

	// Lo que estoy mirando (incluida mi propia vista previa).
	const watchingAny = roster.some((participant) => participant.sharing && watched.includes(participant.id));
	function stopWatching(): void {
		if (expanded && expandedVideo) {
			unwatchStream(expanded.id);
			setExpandedId(null);
			return;
		}
		for (const participant of roster) if (watched.includes(participant.id)) unwatchStream(participant.id);
		setExpandedId(null);
	}

	function toggleFullscreen(): void {
		const element = stageRef.current ?? document.documentElement;
		if (document.fullscreenElement) void document.exitFullscreen();
		else void element.requestFullscreen();
	}

	const renderTile = (participant: VoiceParticipant, compact: boolean) => (
		<StageTile
			key={participant.id}
			participant={participant}
			isMe={participant.id === state.me.id}
			video={videoFor(participant.id)}
			speaking={speakingIds.includes(participant.id)}
			state={stateFor(participant.id)}
			compact={compact}
			onWatch={() => watch(participant.id)}
			onStopWatch={() => {
				unwatchStream(participant.id);
				if (expandedId === participant.id) setExpandedId(null);
			}}
			onExpand={() => setExpandedId(participant.id)}
			onMenu={(x, y) => setMenu({id: participant.id, x, y})}
		/>
	);

	const status = !remoteCount ? 'Estás solo en el canal' : `${readyCount} de ${remoteCount} en llamada`;

	return (
		<main className={`call-stage stage-v2${expanded ? ' is-expanded' : ''}`} data-flx="call-stage" ref={stageRef}>
			<header className="stage-head">
				<div className="stage-head-title">
					<span className="stage-head-line">
						<Icon name="speaker" size={18} />
						<span className="stage-head-name">{channel?.name ?? 'Voz'}</span>
						{expanded ? (
							<>
								<span className="stage-head-dot" aria-hidden="true" />
								<span className="stage-head-avatar">
									<ParticipantAvatar participant={expanded} size={22} />
								</span>
								<span className="stage-head-name">
									{expanded.id === state.me.id ? 'Tu pantalla' : `Pantalla de ${expanded.name}`}
								</span>
							</>
						) : null}
					</span>
					<span className="stage-head-sub">
						{status} · <CallTimer joinedAt={voice.joinedAt} />
					</span>
				</div>
				<div className="stage-head-tools">
					<div className="stage-head-people" title={roster.map((p) => p.name).join(', ')}>
						{roster.slice(0, 4).map((participant) => (
							<span key={participant.id} className="stage-head-person">
								<ParticipantAvatar participant={participant} size={26} />
							</span>
						))}
						{roster.length > 4 ? <span className="stage-head-more">+{roster.length - 4}</span> : null}
					</div>
					{expandedVideo ? (
						<span className="stage-quality">
							{quality && quality.height > 0 ? <span>{`${quality.height}p ${quality.fps} FPS`}</span> : null}
							<span className="stage-quality-live">EN VIVO</span>
						</span>
					) : null}
					{expanded ? <IconButton icon="grid" label="Volver a la grilla" onClick={() => setExpandedId(null)} /> : null}
					<IconButton icon="chat" label="Volver al chat" onClick={() => dispatch({type: 'minimizeVoice'})} />
				</div>
			</header>

			<div className="stage-body">
				{expanded ? (
					<div className="stage-expanded">
						<div className="stage-presentation">
							{expandedVideo ? (
								<VideoSurface stream={expandedVideo} onQuality={setQuality} />
							) : (
								<div className="stage-presentation-off">
									<ParticipantAvatar participant={expanded} size={120} />
									{expanded.sharing ? (
										<button type="button" className="stage-watch-btn is-big" onClick={() => watch(expanded.id)}>
											{expanded.id === state.me.id ? 'Ver mi transmisión' : 'Ver transmisión'}
										</button>
									) : null}
								</div>
							)}
						</div>
						<div className={`stage-strip-wrap${hideStrip ? ' is-hidden' : ''}`}>
							<button
								type="button"
								className="stage-strip-toggle"
								title={hideStrip ? 'Mostrar participantes' : 'Ocultar participantes'}
								aria-label={hideStrip ? 'Mostrar participantes' : 'Ocultar participantes'}
								onClick={() => setHideStrip((value) => !value)}>
								{hideStrip ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
								<Users size={18} />
							</button>
							{hideStrip ? null : <div className="stage-strip">{roster.map((participant) => renderTile(participant, true))}</div>}
						</div>
					</div>
				) : (
					<div className="stage-grid" ref={setGridEl} style={{'--tile-w': `${tile.width}px`, '--tile-h': `${tile.height}px`} as CSSProperties}>
						{roster.map((participant) => renderTile(participant, false))}
					</div>
				)}
			</div>

			<footer className="stage-controls">
				<div className="stage-controls-side" aria-hidden="true" />
				<div className="stage-controls-main">
					<div className="stage-group">
						<button
							type="button"
							className={`stage-btn${voice.muted ? ' is-off' : ''}`}
							title={voice.muted ? (voice.deafened ? 'Activar micrófono y audio' : 'Activar micrófono') : 'Silenciar'}
							onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'muted'})}>
							<Icon name={voice.muted ? 'micOff' : 'mic'} size={22} />
						</button>
						<button
							type="button"
							className={`stage-btn${voice.deafened ? ' is-off' : ''}`}
							title={voice.deafened ? 'Activar audio' : 'Ensordecer y silenciar el micrófono'}
							onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'deafened'})}>
							<Icon name={voice.deafened ? 'headphonesOff' : 'headphones'} size={22} />
						</button>
					</div>
					<div className="stage-group">
						{voice.sharing ? (
							<button
								type="button"
								className="stage-btn is-sharing"
								title="Dejar de compartir la pantalla"
								onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'sharing'})}>
								<Square size={13} fill="currentColor" strokeWidth={0} />
								<span>Dejar de compartir</span>
							</button>
						) : (
							<button type="button" className="stage-btn" title="Compartir pantalla" onClick={() => openSharePicker()}>
								<Icon name="screenShare" size={22} />
							</button>
						)}
						<SoundboardButton className="stage-btn" iconSize={22} />
					</div>
					{watchingAny ? (
						<div className="stage-group">
							<button
								type="button"
								className="stage-btn is-stop-watch"
								title={expandedVideo ? 'Deja de reproducir esta transmisión (imagen y sonido)' : 'Deja de reproducir las transmisiones que estás mirando'}
								onClick={stopWatching}>
								<Icon name="eyeOff" size={20} />
								<span>Dejar de ver</span>
							</button>
						</div>
					) : null}
					<button type="button" className="stage-leave" title="Desconectar" onClick={() => dispatch({type: 'leaveVoice'})}>
						<Icon name="phoneOff" size={24} />
					</button>
				</div>
				<div className="stage-controls-side is-right">
					<StageVolume streams={watchedStreams} />
					<button
						type="button"
						className="stage-tool"
						title={fullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
						aria-label={fullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
						onClick={toggleFullscreen}>
						{fullscreen ? <Minimize size={22} /> : <Maximize size={22} />}
					</button>
				</div>
			</footer>

			{menu && menuParticipant ? (
				<UserContextMenu
					user={userFromParticipant(menuParticipant, state.members)}
					x={menu.x}
					y={menu.y}
					canVolume={menu.id !== state.me.id}
					voice={{muted: menuParticipant.muted, deafened: menuParticipant.deafened}}
					// A otros sólo se les puede APLICAR el silencio; devolverse el micrófono o el audio lo
					// hace esa persona. A uno mismo sí se le permite el interruptor.
					muteLocked={menuParticipant.id !== state.me.id && menuParticipant.muted}
					deafenLocked={menuParticipant.id !== state.me.id && menuParticipant.deafened}
					onClose={() => setMenu(null)}
					onViewProfile={() => setProfile(userFromParticipant(menuParticipant, state.members))}
					onMute={() =>
						sendPeerCommand(menuParticipant.id, {
							kind: 'mute',
							on: menuParticipant.id === state.me.id ? !menuParticipant.muted : true,
						})
					}
					onDeafen={() =>
						sendPeerCommand(menuParticipant.id, {
							kind: 'deafen',
							on: menuParticipant.id === state.me.id ? !menuParticipant.deafened : true,
						})
					}
				/>
			) : null}
			{profile ? <ProfilePopover user={profile} canVolume onClose={() => setProfile(null)} /> : null}
		</main>
	);
}
