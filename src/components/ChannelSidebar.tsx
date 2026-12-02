import {useEffect, useMemo, useState} from 'react';
import {Film, Globe, ListMusic, Music, VolumeX} from 'lucide-react';
import {ColorAvatar, Icon} from '@/components/primitives';
import {useSpeakingIds} from '@/components/RemoteMedia';
import {installUpdate, useUpdater} from '@/lib/updater';
import {VoicePanel} from '@/components/VoicePanel';
import {TEXT_CATEGORY, VOICE_CATEGORY, useStore} from '@/state/store';
import {ProfilePopover, UserContextMenu, type UserLike, userFromParticipant} from '@/components/UserMenu';
import type {Channel, VoiceParticipant} from '@/types';

function UserPanel({onOpenSettings}: {onOpenSettings: () => void}): JSX.Element {
	const {state} = useStore();
	return (
		<div className="user-panel" data-flx="user-panel">
			<button type="button" className="user-panel-main" onClick={onOpenSettings}>
				<ColorAvatar
					name={state.me.name}
					color={state.me.avatarColor}
					url={state.me.avatarUrl}
					crop={state.me.avatarCrop}
					effect={state.me.effect}
					decoration={state.me.decoration}
					decorationColor={state.me.decorationColor}
					customDeco={state.me.customDeco}
					decoImage={state.me.decoImage}
					decoSize={state.me.decoSize}
					original={state.me.particleOriginal}
					size={32}
					status={state.me.presence}
					statusBorderColor="var(--background-secondary-alt)"
				/>
				<span className="user-panel-info">
					<span className="user-panel-name">{state.me.name}</span>
					<span className="user-panel-sub">#{state.me.tag}</span>
				</span>
			</button>
			<div className="user-panel-actions">
				<button type="button" className="icon-btn" title="Ajustes" onClick={onOpenSettings}>
					<Icon name="settings" size={20} />
				</button>
			</div>
		</div>
	);
}

/** The connected people listed under a voice channel: small avatar + name, like Discord. */
function VoiceChannelMembers({channelId}: {channelId: string}): JSX.Element | null {
	const {state, sendPeerCommand} = useStore();
	const speakingIds = useSpeakingIds();
	const [menu, setMenu] = useState<{participant: VoiceParticipant; x: number; y: number} | null>(null);
	const [profile, setProfile] = useState<UserLike | null>(null);
	const participants = state.voiceMembers[channelId] ?? [];
	if (participants.length === 0) return null;

	return (
		<div className="voice-members">
			{participants.map((participant) => {
				const isMe = participant.id === state.me.id;
				const speaking = speakingIds.includes(participant.id);
				return (
					<div
						className={`voice-member${speaking ? ' is-speaking' : ''}`}
						key={participant.id}
						draggable
						title="Arrastralo a otro canal de voz para moverlo"
						onDragStart={(event) => {
							event.dataTransfer.setData('text/plain', participant.id);
							event.dataTransfer.effectAllowed = 'move';
						}}
						onContextMenu={(event) => {
							event.preventDefault();
							setMenu({participant, x: event.clientX, y: event.clientY});
						}}>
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
							size={22}
						/>
						<span className="voice-member-name">{isMe ? 'Tú' : participant.name}</span>
						{participant.sharing ? <span className="live-badge">EN VIVO</span> : null}
						{participant.deafened ? <Icon name="headphonesOff" size={13} /> : null}
						{participant.muted && !participant.deafened ? <Icon name="micOff" size={13} /> : null}
					</div>
				);
			})}
			{menu ? (
				<UserContextMenu
					user={userFromParticipant(menu.participant, state.members)}
					x={menu.x}
					y={menu.y}
					canVolume
					voice={{muted: menu.participant.muted, deafened: menu.participant.deafened}}
					// A OTROS sólo se les puede APLICAR el silencio: devolverle el micrófono o el audio
					// lo hace esa persona (como en Discord). A uno mismo sí se le permite el interruptor.
					muteLocked={menu.participant.id !== state.me.id && menu.participant.muted}
					deafenLocked={menu.participant.id !== state.me.id && menu.participant.deafened}
					onClose={() => setMenu(null)}
					onViewProfile={() => setProfile(userFromParticipant(menu.participant, state.members))}
					onMute={() =>
						sendPeerCommand(menu.participant.id, {
							kind: 'mute',
							on: menu.participant.id === state.me.id ? !menu.participant.muted : true,
						})
					}
					onDeafen={() =>
						sendPeerCommand(menu.participant.id, {
							kind: 'deafen',
							on: menu.participant.id === state.me.id ? !menu.participant.deafened : true,
						})
					}
					onDisconnect={() => sendPeerCommand(menu.participant.id, {kind: 'disconnect'})}
				/>
			) : null}
			{profile ? <ProfilePopover user={profile} canVolume onClose={() => setProfile(null)} /> : null}
		</div>
	);
}

function UpdateBanner(): JSX.Element | null {
	const status = useUpdater();
	const {state} = useStore();
	// No se reinicia con una llamada en curso: se espera a salir de la llamada.
	const inCall = state.voice.channelId !== null;
	const [countdown, setCountdown] = useState<number | null>(null);

	useEffect(() => {
		if (status.state !== 'downloaded' || inCall) {
			setCountdown(null);
			return;
		}
		setCountdown(5);
		const timer = setInterval(() => {
			setCountdown((value) => {
				if (value === null) return null;
				if (value <= 1) {
					clearInterval(timer);
					installUpdate();
					return 0;
				}
				return value - 1;
			});
		}, 1000);
		return () => clearInterval(timer);
	}, [status.state, inCall]);

	if (status.state === 'downloaded') {
		if (inCall) {
			return (
				<div className="update-banner is-ready">
					<Icon name="download" size={14} /> Actualización lista · se reinicia al salir de la llamada
				</div>
			);
		}
		return (
			<button type="button" className="update-banner is-ready" onClick={installUpdate}>
				<Icon name="download" size={14} /> Reiniciando en {countdown ?? 0}… (click para reiniciar ya)
			</button>
		);
	}
	if (status.state === 'downloading' || status.state === 'available') {
		return (
			<div className="update-banner">
				<Icon name="download" size={14} /> Descargando actualización… {status.percent ?? 0}%
			</div>
		);
	}
	return null;
}

export function ChannelSidebar({
	view,
	onOpenSettings,
	onOpenVoice,
	onOpenMusic,
	onOpenMovies,
	onOpenWorld,
	onChannelClick,
}: {
	view: 'chat' | 'call' | 'music' | 'movies' | 'world';
	onOpenSettings: () => void;
	onOpenVoice: () => void;
	onOpenMusic: () => void;
	/** Abre el catálogo de películas. */
	onOpenMovies: () => void;
	/** Abre el mundo 3D. */
	onOpenWorld: () => void;
	/** Al abrir cualquier canal: sirve para cerrar la vista de Música, como con la llamada. */
	onChannelClick?: () => void;
}): JSX.Element {
	const {state, dispatch, addChannel, removeChannel, moveMember, musicActive, musicSetMuted} = useStore();
	/** Canal sobre el que se está arrastrando a alguien (para marcarlo). */
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const musicMuted = state.settings.musicMuted ?? false;

	// Los que están en la llamada conmigo, sin repetidos: son los que escuchan la Jam.
	const listeners = useMemo(() => {
		const seen = new Set<string>();
		const list: VoiceParticipant[] = [];
		for (const participant of state.voice.channelId ? (state.voiceMembers[state.voice.channelId] ?? []) : []) {
			if (seen.has(participant.id)) continue;
			seen.add(participant.id);
			list.push(participant);
		}
		return list;
	}, [state.voiceMembers, state.voice.channelId]);
	// Hasta 4 caritas; si hay más, un "+N".
	const shownListeners = listeners.slice(0, 4);
	const extraListeners = Math.max(0, listeners.length - shownListeners.length);
	/** Categoría en la que se está creando un canal (null = no hay diálogo abierto). */
	const [creating, setCreating] = useState<Channel['type'] | null>(null);
	const [newName, setNewName] = useState('');
	/** Menú del clic derecho sobre un canal. */
	const [menu, setMenu] = useState<{channelId: string; name: string; x: number; y: number} | null>(null);
	const [deleting, setDeleting] = useState<{channelId: string; name: string} | null>(null);

	// Las dos categorías se muestran SIEMPRE, aunque estén vacías: si no, al borrar el último canal
	// de texto la categoría desaparecía y ya no quedaba forma de crear otro (nos pasó).
	const categories = Array.from(new Set([TEXT_CATEGORY, VOICE_CATEGORY, ...state.channels.map((c) => c.category)]));

	// El menú del clic derecho se cierra con un clic en cualquier lado o con Escape.
	// Ojo: NO se cierra con `contextmenu`, porque si no, abrir el menú de otro canal no andaría.
	useEffect(() => {
		if (!menu) return;
		const close = () => setMenu(null);
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setMenu(null);
		};
		window.addEventListener('click', close);
		window.addEventListener('keydown', onKey);
		return () => {
			window.removeEventListener('click', close);
			window.removeEventListener('keydown', onKey);
		};
	}, [menu]);

	function openChannel(channel: Channel): void {
		// Abrir cualquier canal cierra la vista de Música (igual que pasa con la llamada).
		onChannelClick?.();
		if (channel.type === 'text') {
			dispatch({type: 'selectChannel', channelId: channel.id});
			return;
		}
		if (state.voice.channelId === channel.id) {
			onOpenVoice();
		} else {
			dispatch({type: 'joinVoice', channelId: channel.id});
		}
	}

	function submitCreate(): void {
		if (!creating || !newName.trim()) return;
		addChannel(creating, newName);
		setCreating(null);
		setNewName('');
	}

	return (
		<div className="sidebar">
			<div className="sidebar-header">
				<span className="sidebar-header-title">Pelacord</span>
			</div>
			<UpdateBanner />
			{/* Las secciones del grupo arriba de todo, como navegación (antes eran botones grandes abajo). */}
			<nav className="sidebar-nav" aria-label="Secciones">
				{/* Música: la Jam del grupo. Las caritas de los que escuchan van DENTRO del botón. */}
				<button type="button" className="music-button" aria-current={view === 'music' ? 'page' : undefined} onClick={onOpenMusic}>
					<ListMusic size={18} />
					<span>Música</span>
					{musicActive && shownListeners.length > 0 ? (
						<span className="music-button-avatars" title="Escuchando con vos">
							{shownListeners.map((participant) => (
								<ColorAvatar
									key={participant.id}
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
									size={20}
								/>
							))}
							{extraListeners > 0 ? <span className="music-button-more">+{extraListeners}</span> : null}
						</span>
					) : null}
				</button>
				{/* Pelaflix: el catálogo del grupo, estilo Netflix. */}
				{/* Mundo 3D: salas, tu casa, la tienda, juegos de mesa y audio espacial. */}
				<button type="button" className="world-button" aria-current={view === 'world' ? 'page' : undefined} onClick={onOpenWorld}>
					<Globe size={18} />
					<span>Mundo 3D</span>
				</button>
				<button type="button" className="movies-button" aria-current={view === 'movies' ? 'page' : undefined} onClick={onOpenMovies}>
					<Film size={18} />
					<span>Pelaflix</span>
				</button>
			</nav>
			<div className="sidebar-scroll">
				{categories.map((category, index) => (
					<div className="channel-category" key={category} style={index === 0 ? {marginTop: 0} : undefined}>
						<div className="channel-category-header">
							<span>{category}</span>
							<button
								type="button"
								className="channel-add"
								title={category === VOICE_CATEGORY ? 'Crear canal de voz' : 'Crear canal de texto'}
								onClick={() => {
									setNewName('');
									setCreating(category === VOICE_CATEGORY ? 'voice' : 'text');
								}}>
								<Icon name="plus" size={14} />
							</button>
						</div>
						{state.channels.filter((c) => c.category === category).length === 0 ? (
							<p className="channel-empty">No hay canales todavía. Usá el + para crear uno.</p>
						) : null}
						{state.channels
							.filter((c) => c.category === category)
							.map((channel) => {
								const isConnected = channel.type === 'voice' && state.voice.channelId === channel.id;
								const isActive = (view === 'chat' && state.activeChannelId === channel.id) || (view === 'call' && isConnected);
								return (
									<div key={channel.id}>
										<button
											type="button"
											aria-current={isActive ? 'page' : undefined}
											className={`channel${isActive ? ' is-active' : ''}${isConnected ? ' is-connected' : ''}${state.unread[channel.id] ? ' is-unread' : ''}${dropTarget === channel.id ? ' is-drop-target' : ''}`}
											onClick={() => openChannel(channel)}
											onDragOver={
												channel.type === 'voice'
													? (event) => {
															// Sólo se marca al arrastrar a una PERSONA (los archivos van al chat).
															if (Array.from(event.dataTransfer.types).includes('Files')) return;
															event.preventDefault();
															setDropTarget(channel.id);
														}
													: undefined
											}
											onDragLeave={channel.type === 'voice' ? () => setDropTarget(null) : undefined}
											onDrop={
												channel.type === 'voice'
													? (event) => {
															event.preventDefault();
															setDropTarget(null);
															const peerId = event.dataTransfer.getData('text/plain');
															if (peerId) moveMember(peerId, channel.id);
														}
													: undefined
											}
											onContextMenu={(event) => {
												event.preventDefault();
												setMenu({channelId: channel.id, name: channel.name, x: event.clientX, y: event.clientY});
											}}>
											<span className="channel-icon">
												<Icon name={channel.type === 'text' ? 'hash' : 'speaker'} size={18} />
											</span>
											<span className="channel-name">{channel.name}</span>
											{channel.type === 'voice' && musicActive && state.voice.channelId === channel.id ? (
												<span
													className={`channel-music${musicMuted ? ' is-muted' : ''}`}
													role="button"
													tabIndex={0}
													title={musicMuted ? 'Escuchar la música de este canal' : 'Silenciar la música de este canal'}
													onClick={(event) => {
														event.stopPropagation();
														musicSetMuted(!musicMuted);
													}}
													onKeyDown={(event) => {
														if (event.key === 'Enter' || event.key === ' ') {
															event.stopPropagation();
															musicSetMuted(!musicMuted);
														}
													}}>
													{musicMuted ? <VolumeX size={12} /> : <Music size={12} />}
												</span>
											) : null}
											{state.unread[channel.id] ? <span className="channel-unread" title="Mensajes sin leer" /> : null}
										</button>
										{channel.type === 'voice' ? <VoiceChannelMembers channelId={channel.id} /> : null}
									</div>
								);
							})}
					</div>
				))}
			</div>
			<VoicePanel onOpenVoice={onOpenVoice} />
			<UserPanel onOpenSettings={onOpenSettings} />
			{menu ? (
				<div
					className="context-menu"
					style={{left: Math.min(menu.x, window.innerWidth - 200), top: Math.min(menu.y, window.innerHeight - 60)}}
					onClick={(event) => event.stopPropagation()}>
					<button
						type="button"
						className="is-danger"
						disabled={state.channels.length <= 1}
						title={state.channels.length <= 1 ? 'No podés quedarte sin canales' : undefined}
						onClick={() => {
							setDeleting({channelId: menu.channelId, name: menu.name});
							setMenu(null);
						}}>
						<Icon name="trash" size={15} />
						Eliminar canal
					</button>
				</div>
			) : null}
			{creating ? (
				<div className="modal-backdrop" onClick={() => setCreating(null)}>
					<div className="dialog" onClick={(event) => event.stopPropagation()}>
						<h2 className="dialog-title">{creating === 'voice' ? 'Crear canal de voz' : 'Crear canal de texto'}</h2>
						<div className="dialog-field">
							<span>Nombre del canal</span>
							<input
								autoFocus
								value={newName}
								maxLength={60}
								placeholder={creating === 'voice' ? 'ej. Charla' : 'ej. anuncios'}
								onChange={(event) => setNewName(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === 'Enter') submitCreate();
									if (event.key === 'Escape') setCreating(null);
								}}
							/>
						</div>
						<div className="dialog-actions">
							<button type="button" className="button secondary" onClick={() => setCreating(null)}>
								Cancelar
							</button>
							<button type="button" className="button primary" disabled={!newName.trim()} onClick={submitCreate}>
								Crear canal
							</button>
						</div>
					</div>
				</div>
			) : null}
			{deleting ? (
				<div className="modal-backdrop" onClick={() => setDeleting(null)}>
					<div className="dialog" onClick={(event) => event.stopPropagation()}>
						<h2 className="dialog-title">Eliminar canal</h2>
						<p className="dialog-text">
							¿Seguro que querés eliminar <strong>{deleting.name}</strong>? Se borra de la lista para todos y no se puede
							deshacer.
						</p>
						<div className="dialog-actions">
							<button type="button" className="button secondary" onClick={() => setDeleting(null)}>
								Cancelar
							</button>
							<button
								type="button"
								className="button danger"
								onClick={() => {
									removeChannel(deleting.channelId);
									setDeleting(null);
								}}>
								Eliminar
							</button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}
