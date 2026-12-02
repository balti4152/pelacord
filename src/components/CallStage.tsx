import {type CSSProperties, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {RefreshCw, Square, Volume2, VolumeX} from 'lucide-react';
import {ColorAvatar, Icon, IconButton} from '@/components/primitives';
import {
	useLocalScreen,
	useMeshRemotes,
	useMeshStates,
	useOutputVolume,
	usePeerVolume,
	useSpeakingIds,
} from '@/components/RemoteMedia';
import {ProfilePopover, UserContextMenu, type UserLike, userFromParticipant} from '@/components/UserMenu';
import {voiceMesh} from '@/lib/media';
import {openSharePicker} from '@/lib/sharePicker';
import {setOutputVolume} from '@/lib/sounds';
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

/** Video solo-imagen: el audio va aparte (RemoteAudio), así el volumen por persona afecta a todo. */
function VideoSurface({stream}: {stream: MediaStream}): JSX.Element {
	const ref = useRef<HTMLVideoElement>(null);
	useEffect(() => {
		if (!ref.current) return;
		ref.current.srcObject = stream;
		void ref.current.play().catch(() => {});
	}, [stream]);
	return <video ref={ref} autoPlay playsInline muted />;
}

function ParticipantCard({
	participant,
	isMe,
	video,
	speaking,
	state,
	compact,
	onExpand,
	onMenu,
}: {
	participant: VoiceParticipant;
	isMe: boolean;
	video: MediaStream | null;
	speaking: boolean;
	state: string;
	compact: boolean;
	onExpand: () => void;
	onMenu: (x: number, y: number) => void;
}): JSX.Element {
	const classes = ['pcard'];
	if (speaking) classes.push('is-speaking');
	if (compact) classes.push('is-compact');
	if (video) classes.push('has-video');
	return (
		<div
			className={classes.join(' ')}
			onClick={() => {
				if (video) onExpand();
			}}
			onContextMenu={(event) => {
				event.preventDefault();
				onMenu(event.clientX, event.clientY);
			}}
			role={video ? 'button' : undefined}
			title={video ? 'Click para ampliar · Click derecho para volumen' : 'Click derecho para volumen'}>
			<div className="pcard-media">
				{video ? (
					<VideoSurface stream={video} />
				) : (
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
						size={compact ? 48 : 88}
					/>
				)}
			</div>
			{participant.sharing && !compact ? <span className="pcard-live">EN VIVO</span> : null}
			<div className="pcard-footer">
				<span className="pcard-name">
					{video ? <Icon name="screenShare" size={12} /> : null}
					{isMe ? `${participant.name} (vos)` : participant.name}
				</span>
				{participant.deafened ? <Icon name="headphonesOff" size={14} /> : participant.muted ? <Icon name="micOff" size={14} /> : null}
			</div>
			{!isMe ? (
				<span className={`pcard-status is-${state}`} title={STATE_TITLE[state] ?? state} />
			) : null}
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

/** Un control de volumen compacto para la barra de abajo de la llamada. */
function VolumeSlider({label, value, onChange}: {label: string; value: number; onChange: (value: number) => void}): JSX.Element {
	const [before, setBefore] = useState(1);
	const silent = value <= 0.001;
	return (
		<div className="call-volume-item" title={`${label}: ${Math.round(value * 100)}%`}>
			<button
				type="button"
				className="call-volume-icon"
				aria-label={silent ? `Activar ${label}` : `Silenciar ${label}`}
				onClick={() => {
					if (silent) onChange(before > 0.001 ? before : 1);
					else {
						setBefore(value);
						onChange(0);
					}
				}}>
				{silent ? <VolumeX size={17} /> : <Volume2 size={17} />}
			</button>
			<span className="call-volume-label">{label}</span>
			<input
				type="range"
				min={0}
				max={1}
				step={0.01}
				value={value}
				aria-label={label}
				style={{'--fill': `${Math.round(value * 100)}%`} as CSSProperties}
				onChange={(event) => onChange(Number(event.target.value))}
			/>
		</div>
	);
}

/**
 * El sonido va en la barra de abajo, junto a los botones (antes era un panel flotante arriba con una
 * capa invisible para cerrarlo, que mientras alguien transmitía dejaba los botones sin responder).
 */
function CallVolume({presenter}: {presenter: {id: string; name: string} | null}): JSX.Element {
	const output = useOutputVolume();
	const presenterVolume = usePeerVolume(presenter?.id ?? '');
	return (
		<div className="call-volume">
			<VolumeSlider label="General" value={output} onChange={setOutputVolume} />
			{presenter ? (
				<VolumeSlider
					label={presenter.name}
					value={presenterVolume}
					onChange={(value) => voiceMesh.setPeerVolume(presenter.id, value)}
				/>
			) : null}
		</div>
	);
}

const TILE_GAP = 12;
const TILE_ASPECT = 16 / 9;

/**
 * Tamaño de cada tarjeta de la llamada para que TODAS entren en el espacio, sin pisarse.
 * Prueba cada cantidad de columnas y se queda con la que deja las tarjetas más grandes.
 * (Antes las filas dependían del aspect-ratio de cada tarjeta y, con 4 o más, se encimaban.)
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
		// La grilla aparece y desaparece al ampliar a alguien: `element` cambia y se vuelve a medir.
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
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [menu, setMenu] = useState<{id: string; x: number; y: number} | null>(null);
	const [profile, setProfile] = useState<UserLike | null>(null);
	const [hideStrip, setHideStrip] = useState(false);
	const stageRef = useRef<HTMLDivElement>(null);
	const [gridEl, setGridEl] = useState<HTMLDivElement | null>(null);

	// Cuando alguien EMPIEZA a transmitir y no estás mirando nada en grande, su pantalla pasa al
	// frente sola (antes había que encontrar su cuadrito y hacerle click).
	const sharingKey = (voice.channelId ? (state.voiceMembers[voice.channelId] ?? []) : [])
		.filter((participant) => participant.sharing && participant.id !== state.me.id)
		.map((participant) => participant.id)
		.join(',');
	const previousSharers = useRef<string[]>([]);
	useEffect(() => {
		const now = sharingKey ? sharingKey.split(',') : [];
		const started = now.find((id) => !previousSharers.current.includes(id));
		previousSharers.current = now;
		if (started) setExpandedId((current) => current ?? started);
	}, [sharingKey]);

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

	if (!voice.channelId) return null;

	const channel = state.channels.find((c) => c.id === voice.channelId);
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
	const connected = state.voiceMembers[voice.channelId] ?? [];
	const roster = connected.some((p) => p.id === state.me.id) ? connected : [...connected, me];
	const remoteCount = roster.length - 1;
	const readyCount = roster.filter((participant) => participant.id !== state.me.id && meshStates[participant.id] === 'connected').length;

	function videoFor(id: string): MediaStream | null {
		// Si la persona ya no está compartiendo (según su presencia), no hay video.
		const participant = roster.find((p) => p.id === id);
		if (id !== state.me.id && participant && !participant.sharing) return null;
		const stream = id === state.me.id ? localScreen : remotes.find((remote) => remote.peerId === id)?.video ?? null;
		if (!stream) return null;
		// Solo si la pista sigue viva (evita el recuadro negro cuando deja de compartir).
		const track = stream.getVideoTracks()[0];
		return track && track.readyState === 'live' ? stream : null;
	}
	function stateFor(id: string): string {
		if (id === state.me.id) return 'connected';
		return meshStates[id] ?? 'new';
	}

	const expanded = expandedId ? roster.find((p) => p.id === expandedId) ?? null : null;
	const menuParticipant = menu ? roster.find((p) => p.id === menu.id) ?? null : null;
	// El volumen de quien comparte solo se controla si es otra persona.
	const presenter = expanded && expanded.id !== state.me.id ? {id: expanded.id, name: expanded.name} : null;

	function toggleFullscreen(): void {
		const element = stageRef.current ?? document.documentElement;
		if (document.fullscreenElement) void document.exitFullscreen();
		else void element.requestFullscreen();
	}

	const tile = useTileSize(gridEl, roster.length);

	return (
		<main className="call-stage" data-flx="call-stage" ref={stageRef}>
			<header className="call-stage-header">
				<div className="call-stage-title">
					<Icon name="speaker" size={18} />
					<span className="call-stage-name">{channel?.name ?? 'Voz'}</span>
					{expanded ? (
						<span className="call-stage-sub">
							Compartiendo: {expanded.id === state.me.id ? `${expanded.name} (vos)` : expanded.name}
						</span>
					) : (
						<span className="call-stage-sub">{!remoteCount ? 'Estás solo en el canal' : `${readyCount} de ${remoteCount} en llamada`}</span>
					)}
					<CallTimer joinedAt={voice.joinedAt} />
				</div>
				<div className="call-stage-header-tools">
					{expanded ? <IconButton icon="grid" label="Volver a la grilla" onClick={() => setExpandedId(null)} /> : null}
					{expanded ? (
						<IconButton
							icon={hideStrip ? 'eyeOff' : 'eye'}
							label={hideStrip ? 'Mostrar participantes' : 'Ocultar participantes'}
							active={hideStrip}
							onClick={() => setHideStrip((value) => !value)}
						/>
					) : null}
					<IconButton icon="chat" label="Volver al chat" onClick={() => dispatch({type: 'minimizeVoice'})} />
					<IconButton icon="maximize" label="Pantalla completa" onClick={toggleFullscreen} />
				</div>
			</header>

			<div className="call-stage-body">
				{expanded ? (
					<div className="call-expanded">
						<div className="call-presentation">
							{videoFor(expanded.id) ? (
								<VideoSurface stream={videoFor(expanded.id)!} />
							) : (
								<ColorAvatar
									name={expanded.name}
									color={expanded.color}
									url={expanded.avatarUrl}
									crop={expanded.avatarCrop}
									decoration={expanded.decoration}
									decorationColor={expanded.decorationColor}
									customDeco={expanded.customDeco}
									decoImage={expanded.decoImage}
									decoSize={expanded.decoSize}
									original={expanded.original}
									size={140}
								/>
							)}
						</div>
						{hideStrip ? null : (
							<div className="call-strip">
								{roster.map((participant) => (
									<ParticipantCard
										key={participant.id}
										participant={participant}
										isMe={participant.id === state.me.id}
										video={videoFor(participant.id)}
										speaking={speakingIds.includes(participant.id)}
										state={stateFor(participant.id)}
										compact
										onExpand={() => setExpandedId(participant.id)}
										onMenu={(x, y) => setMenu({id: participant.id, x, y})}
									/>
								))}
							</div>
						)}
					</div>
				) : (
					<div className="call-grid" ref={setGridEl} style={{'--tile-w': `${tile.width}px`, '--tile-h': `${tile.height}px`} as CSSProperties}>
						{roster.map((participant) => (
							<ParticipantCard
								key={participant.id}
								participant={participant}
								isMe={participant.id === state.me.id}
								video={videoFor(participant.id)}
								speaking={speakingIds.includes(participant.id)}
								state={stateFor(participant.id)}
								compact={false}
								onExpand={() => setExpandedId(participant.id)}
								onMenu={(x, y) => setMenu({id: participant.id, x, y})}
							/>
						))}
					</div>
				)}
			</div>

			<footer className="call-stage-controls">
				<CallVolume presenter={presenter} />
				<div className="call-controls-main">
				<button
					type="button"
					className={`call-control${voice.muted ? ' is-active' : ''}`}
					title={voice.muted ? (voice.deafened ? 'Activar micrófono y audio' : 'Activar micrófono') : 'Silenciar'}
					onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'muted'})}>
					<Icon name={voice.muted ? 'micOff' : 'mic'} size={22} />
				</button>
				{voice.sharing ? (
					// Mientras compartís: un botón rojo que DICE lo que hace (antes era el mismo ícono
					// pintado de otro color y no se entendía que servía para cortar).
					<button
						type="button"
						className="call-control is-stop-share"
						title="Dejar de compartir la pantalla"
						onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'sharing'})}>
						<Square size={13} fill="currentColor" strokeWidth={0} />
						<span>Dejar de compartir</span>
					</button>
				) : (
					<button
						type="button"
						className="call-control"
						title="Compartir pantalla"
						// Se abre el selector con pantallas, ventanas y calidad.
						onClick={() => openSharePicker()}>
						<Icon name="screenShare" size={22} />
					</button>
				)}
				<button
					type="button"
					className={`call-control${voice.deafened ? ' is-active' : ''}`}
					title={voice.deafened ? 'Activar audio' : 'Ensordecer y silenciar el micrófono'}
					onClick={() => dispatch({type: 'toggleVoiceFlag', flag: 'deafened'})}>
					<Icon name={voice.deafened ? 'headphonesOff' : 'headphones'} size={22} />
				</button>
				<button
					type="button"
					className="call-control"
					aria-label="Reconectar llamada"
					title="Reconectar llamada"
					disabled={!remoteCount}
					onClick={() => void voiceMesh.reconnect()}>
					<RefreshCw size={20} />
				</button>
				<button
					type="button"
					className="call-control is-danger"
					title="Desconectar"
					onClick={() => dispatch({type: 'leaveVoice'})}>
					<Icon name="phoneOff" size={22} />
				</button>
				</div>
				<div className="call-controls-spacer" aria-hidden="true" />
			</footer>

			{menu && menuParticipant ? (
				<UserContextMenu
					user={userFromParticipant(menuParticipant, state.members)}
					x={menu.x}
					y={menu.y}
					canVolume={menu.id !== state.me.id}
					voice={{muted: menuParticipant.muted, deafened: menuParticipant.deafened}}
					// Igual que en la barra: a otros sólo se les puede APLICAR el silencio; devolverse el
					// micrófono o el audio lo hace esa persona. A uno mismo sí se le permite el interruptor.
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
