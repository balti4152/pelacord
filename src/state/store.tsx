import {createContext, type Dispatch, type ReactNode, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState} from 'react';
import {type PeerPresence, getDesktopTransport, peerToParticipant, presenceSession, voiceSessionId} from '@/lib/desktop';
import {isRemoteEnabled} from '@/lib/firebase';
import {accountOfPeer, isExtraDevice, numberDevices} from '@/lib/devices';
import type {MusicState, MusicTrack} from '@/lib/musicQueue';
import {
	type MovieMedia,
	type MovieRoom,
	type MovieRoomCommand,
	applyMovieCommand,
	hostSync,
	isStale,
	sortRooms,
} from '@/lib/movieRooms';
import {setMusicOutput} from '@/lib/musicPlayer';
import {useMusicJam} from '@/state/useMusicJam';
import {migrateProfileAssets} from '@/lib/profileAssets';
import {getIdentity, saveIdentity} from '@/lib/identity';
import {DEFAULT_THEME, normalizeTheme, themeDef} from '@/lib/themes';
import {DEFAULT_BACKGROUND, normalizeBackground} from '@/lib/backgrounds';
import {DEFAULT_HOTKEYS} from '@/lib/hotkeys';
import {setTaskbarBadge, showNotification, subscribeNotificationClick, avatarIconDataUrl} from '@/lib/notifications';
import {
	type MessageLog,
	type MessageRecord,
	type MessageSyncPayload,
	applyDelete,
	groupMessages,
	mergeRecord,
	recordsSince,
	watermarks,
} from '@/lib/messageLog';
import {putChannel, putRecord, removeRemoteChannel, subscribeChannels, subscribeMessages} from '@/lib/remote';
import {memberFromProfile, profileForDirectory, publishProfile, restorePatch, type StoredProfile, subscribeProfiles} from '@/lib/profileDirectory';
import {playSound} from '@/lib/sounds';
import {
	SOUNDBOARD_CHANNEL,
	type Sound,
	type SoundMeta,
	playSoundLocal,
	prefetchSounds,
	soundContent,
	soundsFromMessages,
	stopSoundLocal,
} from '@/lib/soundboard';
import type {
	AppState,
	Attachment,
	Channel,
	ChannelType,
	Member,
	Message,
	Presence,
	Settings,
	ThemeName,
	VoiceParticipant,
} from '@/types';

const STORAGE_KEY = 'pelacord.state.v4';
const CUSTOM_CSS_ID = 'pelacord-custom-css';

/** Colores de la barra de título de Windows, por tema. */
function titlebarColors(theme: ThemeName): {color: string; symbolColor: string} {
	return {color: themeDef(theme).titlebar, symbolColor: '#c9c3d6'};
}

export function uid(): string {
	if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
	return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** ¿El texto menciona a ese nombre? (@nombre) */
export function mentionsName(content: string, name: string): boolean {
	if (!content || !name) return false;
	return new RegExp(`@${escapeRegExp(name)}(?![\\w-])`, 'i').test(content);
}

/** Partes del texto separando las menciones, para poder resaltarlas. */
export function splitMentions(content: string, names: string[]): Array<{text: string; mention: boolean}> {
	if (!content || names.length === 0) return [{text: content, mention: false}];
	const pattern = new RegExp(`@(?:${names.map(escapeRegExp).join('|')})(?![\\w-])`, 'gi');
	const parts: Array<{text: string; mention: boolean}> = [];
	let index = 0;
	for (const match of content.matchAll(pattern)) {
		const at = match.index ?? 0;
		if (at > index) parts.push({text: content.slice(index, at), mention: false});
		parts.push({text: match[0], mention: true});
		index = at + match[0].length;
	}
	if (index < content.length) parts.push({text: content.slice(index), mention: false});
	return parts;
}

function makeAvatarColor(seed: string): string {
	let hash = 0;
	for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
	return `hsl(${hash % 360}, 62%, 48%)`;
}

function demoMember(id: string, name: string, presence: Presence, extra: Partial<Member> = {}): Member {
	return {id, name, tag: '0001', presence, avatarColor: makeAvatarColor(id + name), accentColor: 'hsl(242, 70%, 55%)', ...extra};
}

function toParticipant(member: Member, flags: Partial<VoiceParticipant> = {}): VoiceParticipant {
	return {
		id: member.id,
		name: member.name,
		color: member.avatarColor,
		avatarUrl: member.avatarUrl,
		avatarCrop: member.avatarCrop,
		decoration: member.decoration,
		decorationColor: member.decorationColor,
		customDeco: member.customDeco,
		decoImage: member.decoImage,
		decoSize: member.decoSize,
		original: member.particleOriginal,
		muted: false,
		deafened: false,
		sharing: false,
		...flags,
	};
}

export const TEXT_CATEGORY = 'Canales de texto';
export const VOICE_CATEGORY = 'Canales de voz';

const CHANNELS: Channel[] = [
	{id: 'ch-general', type: 'text', name: 'general', category: TEXT_CATEGORY, topic: 'Charla general de Pelacord'},
	{id: 'ch-random', type: 'text', name: 'random', category: TEXT_CATEGORY, topic: 'Lo que sea'},
	{id: 'ch-memes', type: 'text', name: 'memes', category: TEXT_CATEGORY},
	{id: 'ch-voice-general', type: 'voice', name: 'General', category: VOICE_CATEGORY},
	{id: 'ch-voice-gaming', type: 'voice', name: 'Gaming', category: VOICE_CATEGORY},
];

function seedState(): AppState {
	const identity = getIdentity();
	const me: Member = {
		id: identity.id,
		name: identity.name,
		tag: '0001',
		presence: 'online',
		avatarColor: identity.color,
		accentColor: 'hsl(242, 70%, 55%)',
		bio: '',
	};
	const remote = isRemoteEnabled();

	const demoMembers: Member[] = [
		me,
		demoMember('u-chubik', 'chubik', 'online', {tag: '0042', status: 'Jugando algo'}),
		demoMember('u-flux', 'flux', 'idle', {tag: '1337'}),
		demoMember('u-nina', 'nina', 'dnd', {tag: '0021', status: 'No molestar'}),
		demoMember('u-tomi', 'tomi', 'online', {tag: '0199'}),
		demoMember('u-bot', 'Pelabot', 'online', {tag: '0000', isBot: true, avatarColor: 'hsl(242, 70%, 55%)'}),
		demoMember('u-viejo', 'viejo', 'offline', {tag: '0008'}),
	];

	const now = Date.now();
	const demoMessages: Record<string, Message[]> = {
		'ch-general': [
			{id: uid(), channelId: 'ch-general', authorId: 'u-chubik', content: 'che, ya está andando el Pelacord?', createdAt: now - 1000 * 60 * 42, attachments: []},
			{id: uid(), channelId: 'ch-general', authorId: me.id, authorName: me.name, authorColor: me.avatarColor, content: 'sí. Los mensajes van a Firestore; la voz va a ir P2P por ZeroTier.', createdAt: now - 1000 * 60 * 40, attachments: []},
		],
	};

	const demoVoiceMembers: Record<string, VoiceParticipant[]> = {
		'ch-voice-general': [toParticipant(demoMembers[1]), toParticipant(demoMembers[4])],
	};

	return {
		me,
		members: remote ? [me] : demoMembers,
		channels: CHANNELS,
		messages: remote ? {} : demoMessages,
		activeChannelId: 'ch-general',
		settings: {
			theme: DEFAULT_THEME,
			animatedBackground: true,
			background: DEFAULT_BACKGROUND,
			messageDisplay: 'cozy',
			fontScale: 1,
			customCss: '',
			cssVariables: {},
			showMembers: true,
			inputDeviceId: 'default',
			outputDeviceId: 'default',
			cosmeticAnimations: true,
			notifications: true,
			hotkeys: {...DEFAULT_HOTKEYS},
		},
		voice: {channelId: null, muted: false, deafened: false, mutedBeforeDeafen: false, video: false, sharing: false, stageOpen: false, joinedAt: null},
		voiceMembers: remote ? {} : demoVoiceMembers,
		unread: {},
		mutedChannels: [],
		knownMembers: {},
	};
}

type Action =
	| {type: 'selectChannel'; channelId: string}
	| {type: 'setChannelMessages'; channelId: string; messages: Message[]}
	| {type: 'setMessagesBulk'; updates: Record<string, Message[]>}
	| {type: 'markRead'; channelId: string}
	| {type: 'bumpUnread'; channelId: string}
	| {type: 'toggleChannelMute'; channelId: string}
	| {type: 'setKnownMembers'; knownMembers: Record<string, Member>}
	| {type: 'setRemoteMembers'; members: Member[]}
	| {type: 'setVoiceMembers'; voiceMembers: Record<string, VoiceParticipant[]>}
	| {type: 'updateProfile'; patch: Partial<Member>}
	| {type: 'updateSettings'; patch: Partial<Settings>}
	| {type: 'setCssVariable'; name: string; value: string}
	| {type: 'joinVoice'; channelId: string}
	| {type: 'leaveVoice'}
	| {type: 'minimizeVoice'}
	| {type: 'openVoiceStage'}
	| {type: 'setSharing'; sharing: boolean}
	| {type: 'toggleVoiceFlag'; flag: 'muted' | 'deafened' | 'video' | 'sharing'}
	| {type: 'addChannel'; channel: Channel}
	| {type: 'deleteChannel'; channelId: string}
	| {type: 'setChannels'; channels: Channel[]};

function reducer(state: AppState, action: Action): AppState {
	switch (action.type) {
		case 'selectChannel': {
			const unread = {...state.unread};
			delete unread[action.channelId];
			return {...state, activeChannelId: action.channelId, unread, voice: {...state.voice, stageOpen: false}};
		}
		case 'markRead': {
			if (!state.unread[action.channelId]) return state;
			const unread = {...state.unread};
			delete unread[action.channelId];
			return {...state, unread};
		}
		case 'bumpUnread':
			return {
				...state,
				unread: {...state.unread, [action.channelId]: (state.unread[action.channelId] ?? 0) + 1},
			};
		case 'toggleChannelMute':
			return {
				...state,
				mutedChannels: state.mutedChannels.includes(action.channelId)
					? state.mutedChannels.filter((id) => id !== action.channelId)
					: [...state.mutedChannels, action.channelId],
			};
		case 'setKnownMembers':
			return {...state, knownMembers: action.knownMembers};
		case 'setChannelMessages':
			return {...state, messages: {...state.messages, [action.channelId]: action.messages}};
		case 'setMessagesBulk':
			return {...state, messages: {...state.messages, ...action.updates}};
		case 'setRemoteMembers':
			return {...state, members: action.members};
		case 'setVoiceMembers':
			return {...state, voiceMembers: action.voiceMembers};
		case 'updateProfile': {
			const me = {...state.me, ...action.patch};
			return {...state, me, members: state.members.map((m) => (m.id === state.me.id ? me : m))};
		}
		case 'updateSettings':
			return {...state, settings: {...state.settings, ...action.patch}};
		case 'setCssVariable': {
			const cssVariables = {...state.settings.cssVariables};
			if (action.value.trim() === '') delete cssVariables[action.name];
			else cssVariables[action.name] = action.value;
			return {...state, settings: {...state.settings, cssVariables}};
		}
		case 'joinVoice': {
			if (!state.channels.some((channel) => channel.id === action.channelId && channel.type === 'voice')) return state;
			if (state.voice.channelId === action.channelId) return {...state, voice: {...state.voice, stageOpen: true}};
			// Local membership. Cross-peer membership will come from the ZeroTier presence transport.
			const voiceMembers: Record<string, VoiceParticipant[]> = {};
			for (const [channelId, list] of Object.entries(state.voiceMembers)) {
				voiceMembers[channelId] = list.filter((p) => p.id !== state.me.id);
			}
			voiceMembers[action.channelId] = [
				...(voiceMembers[action.channelId] ?? []),
				toParticipant(state.me, {muted: state.voice.muted, deafened: state.voice.deafened}),
			];
			return {...state, voiceMembers, voice: {...state.voice, channelId: action.channelId, sharing: false, stageOpen: true, joinedAt: Date.now()}};
		}
		case 'leaveVoice': {
			const voiceMembers: Record<string, VoiceParticipant[]> = {};
			for (const [channelId, list] of Object.entries(state.voiceMembers)) {
				voiceMembers[channelId] = list.filter((p) => p.id !== state.me.id);
			}
			return {...state, voiceMembers, voice: {...state.voice, channelId: null, video: false, sharing: false, stageOpen: false, joinedAt: null}};
		}
		case 'minimizeVoice':
			return {...state, voice: {...state.voice, stageOpen: false}};
		case 'openVoiceStage':
			return {...state, voice: {...state.voice, stageOpen: true}};
		case 'setSharing':
			return state.voice.sharing === action.sharing ? state : {...state, voice: {...state.voice, sharing: action.sharing}};
		case 'toggleVoiceFlag': {
			if (action.flag === 'deafened') {
				const deafened = !state.voice.deafened;
				// Ensordecerte también silencia el micrófono (si no, hablarías sin escuchar).
				// Al reactivar el audio se recupera el estado de micrófono que tenías antes:
				// si estabas muteado seguís muteado, y si no, volvés con micrófono abierto.
				return {
					...state,
					voice: {
						...state.voice,
						deafened,
						muted: deafened ? true : state.voice.mutedBeforeDeafen,
						mutedBeforeDeafen: deafened ? state.voice.muted : state.voice.mutedBeforeDeafen,
					},
				};
			}
			if (action.flag === 'muted') {
				const muted = !state.voice.muted;
				// Si estabas ensordecido y activás el micrófono, también se reactiva el audio:
				// quedarte sordo con el micrófono abierto era el bug (hablás y no escuchás).
				return {
					...state,
					voice: {
						...state.voice,
						muted,
						deafened: muted ? state.voice.deafened : false,
						mutedBeforeDeafen: muted ? state.voice.mutedBeforeDeafen : false,
					},
				};
			}
			return {...state, voice: {...state.voice, [action.flag]: !state.voice[action.flag]}};
		}
		case 'addChannel': {
			// Un canal de texto nuevo se abre solo, como en Discord.
			return {
				...state,
				channels: [...state.channels, action.channel],
				activeChannelId: action.channel.type === 'text' ? action.channel.id : state.activeChannelId,
			};
		}
		case 'deleteChannel': {
			if (state.channels.length <= 1) return state;
			const channels = state.channels.filter((channel) => channel.id !== action.channelId);
			const messages = {...state.messages};
			delete messages[action.channelId];
			const unread = {...state.unread};
			delete unread[action.channelId];
			const voiceMembers = {...state.voiceMembers};
			delete voiceMembers[action.channelId];
			const wasInVoice = state.voice.channelId === action.channelId;
			const nextText = channels.find((channel) => channel.type === 'text');
			return {
				...state,
				channels,
				messages,
				unread,
				voiceMembers,
				mutedChannels: state.mutedChannels.filter((id) => id !== action.channelId),
				activeChannelId:
					state.activeChannelId === action.channelId && nextText ? nextText.id : state.activeChannelId,
				voice: wasInVoice
					? {channelId: null, muted: false, deafened: false, mutedBeforeDeafen: false, video: false, sharing: false, stageOpen: false, joinedAt: null}
					: state.voice,
			};
		}
		case 'setChannels':
			return {...state, channels: action.channels};
		default:
			return state;
	}
}

function loadState(): AppState {
	if (typeof localStorage === 'undefined') return seedState();
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return seedState();
		const parsed = JSON.parse(raw) as AppState;
		if (!parsed || !parsed.channels || !parsed.settings) return seedState();
		// La identidad manda (viene de la cuenta): si entraste con una cuenta en este equipo, el perfil
		// guardado tenía el id viejo y la app se presentaba con ese (el servidor la rechazaba).
		const identity = getIdentity();
		// El nombre también: al crear la cuenta, el usuario elegido reemplaza al "user-1234" del perfil
		// guardado (la identidad siempre refleja el nombre del perfil, así que no pisa uno propio).
		if (parsed.me && parsed.me.id === identity.id && parsed.me.name !== identity.name) parsed.me = {...parsed.me, name: identity.name};
		if (parsed.me && parsed.me.id !== identity.id) {
			const oldId = parsed.me.id;
			parsed.me = {...parsed.me, id: identity.id, name: identity.name, avatarColor: identity.color};
			if (Array.isArray(parsed.members)) parsed.members = parsed.members.filter((member) => member.id !== oldId && member.id !== identity.id);
			parsed.members = [parsed.me, ...(parsed.members ?? [])];
		}
		if (!Array.isArray(parsed.members) || parsed.members.length === 0) parsed.members = [parsed.me];
		// Una app recién abierta no está en ninguna llamada.
		parsed.voice = {channelId: null, muted: false, deafened: false, mutedBeforeDeafen: false, video: false, sharing: false, stageOpen: false, joinedAt: null};
		parsed.voiceMembers = {};
		parsed.settings.theme = normalizeTheme(parsed.settings.theme);
		if (typeof parsed.settings.animatedBackground !== 'boolean') parsed.settings.animatedBackground = true;
		parsed.settings.background = normalizeBackground(parsed.settings.background, themeDef(parsed.settings.theme).bgColor);
		if (typeof parsed.settings.inputDeviceId !== 'string') parsed.settings.inputDeviceId = 'default';
		if (typeof parsed.settings.outputDeviceId !== 'string') parsed.settings.outputDeviceId = 'default';
		if (typeof parsed.settings.cosmeticAnimations !== 'boolean') parsed.settings.cosmeticAnimations = true;
		if (typeof parsed.settings.notifications !== 'boolean') parsed.settings.notifications = true;
		if (!parsed.settings.hotkeys || typeof parsed.settings.hotkeys !== 'object') {
			parsed.settings.hotkeys = {...DEFAULT_HOTKEYS};
		}
		if (!parsed.unread || typeof parsed.unread !== 'object') parsed.unread = {};
		if (!Array.isArray(parsed.mutedChannels)) parsed.mutedChannels = [];
		if (!parsed.knownMembers || typeof parsed.knownMembers !== 'object') parsed.knownMembers = {};
		return parsed;
	} catch {
		return seedState();
	}
}

function persist(state: AppState): void {
	if (typeof localStorage === 'undefined') return;
	try {
		const remote = isRemoteEnabled();
		const messages: Record<string, Message[]> = {};
		if (!remote) {
			for (const [channelId, list] of Object.entries(state.messages)) {
				messages[channelId] = list.map((m) => ({
					...m,
					attachments: m.attachments.map((a) => ({...a, url: a.url.startsWith('blob:') ? '' : a.url})),
				}));
			}
		}
		const payload = remote ? {...state, messages: {}} : {...state, messages};
		localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
	} catch {
		// best effort
	}
}

const MESSAGE_LOG_KEY = 'pelacord.messagelog.v1';

/**
 * Cuánto tiempo se considera "noticia" un mensaje que llega por sincronización.
 *
 * Al reconciliar puede venir historial viejo de golpe (una instalación nueva, o un peer que
 * estuvo mucho tiempo desconectado). Eso tiene que APARECER en el chat, pero no sonar ni marcar
 * el globito: si no, la primera sincronización haría explotar todo de avisos.
 */
const ANNOUNCE_WINDOW_MS = 15 * 60 * 1000;
/** Para el globito se es más generoso: un mensaje de las últimas horas sí cuenta como no leído. */
const UNREAD_WINDOW_MS = 12 * 60 * 60 * 1000;

function loadMessageLog(): MessageLog {
	if (typeof localStorage === 'undefined') return {};
	try {
		const raw = localStorage.getItem(MESSAGE_LOG_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as MessageLog;
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

/** Guarda el log en disco. Los `blob:` locales no se guardan: no sobreviven un reinicio. */
function persistMessageLog(log: MessageLog): void {
	if (typeof localStorage === 'undefined') return;
	try {
		const clean: MessageLog = {};
		for (const [id, record] of Object.entries(log)) {
			clean[id] = {
				...record,
				message: {
					...record.message,
					attachments: record.message.attachments.map((a) => ((a.url ?? '').startsWith('blob:') ? {...a, url: ''} : a)),
				},
			};
		}
		localStorage.setItem(MESSAGE_LOG_KEY, JSON.stringify(clean));
	} catch (error) {
		// El chat sigue andando (el log vive en memoria), pero conviene que quede dicho: si se llenó
		// el almacenamiento, al reabrir la app no van a estar los mensajes más viejos.
		console.warn('[pelacord] no se pudo guardar el historial de mensajes en disco:', error);
	}
}

/** Lo último que se aplicó al documento (para no tocar el DOM si no cambió nada). */
const appliedEffects: {theme?: ThemeName; cssVariables: string[]; customCss?: string} = {cssVariables: []};

/**
 * Aplica tema, escala, variables y CSS propio.
 *
 * Antes corría en CADA cambio del estado (cada presencia, cada mensaje): reescribía el <style> del
 * CSS propio (el navegador recalcula los estilos de toda la página) y mandaba un IPC por la barra
 * de título. Eso trababa la interfaz unos milisegundos cada pocos segundos. Ahora sólo se toca lo
 * que cambió de verdad.
 */
function applyEffects(settings: Settings): void {
	if (typeof document === 'undefined') return;
	const body = document.body;
	// El tema elige los tokens de color (styles/redesign.css) y el fondo animado (AppBackground).
	document.documentElement.dataset.theme = settings.theme;
	body.style.fontSize = `${16 * settings.fontScale}px`;
	// Accesibilidad/rendimiento: apaga las animaciones de los cosméticos.
	body.classList.toggle('no-cosmetic-anim', !settings.cosmeticAnimations);

	const root = document.documentElement;
	for (const name of appliedEffects.cssVariables) {
		if (!(name in settings.cssVariables)) root.style.removeProperty(name);
	}
	for (const [name, value] of Object.entries(settings.cssVariables)) {
		if (name.startsWith('--')) root.style.setProperty(name, value);
	}
	appliedEffects.cssVariables = Object.keys(settings.cssVariables);

	// La barra de título (botones de la ventana) sigue el tema elegido.
	if (appliedEffects.theme !== settings.theme) {
		appliedEffects.theme = settings.theme;
		getDesktopTransport()?.setTitleBar(titlebarColors(settings.theme));
	}

	if (appliedEffects.customCss !== settings.customCss) {
		appliedEffects.customCss = settings.customCss;
		let styleEl = document.getElementById(CUSTOM_CSS_ID) as HTMLStyleElement | null;
		if (!styleEl) {
			styleEl = document.createElement('style');
			styleEl.id = CUSTOM_CSS_ID;
			document.head.appendChild(styleEl);
		}
		styleEl.textContent = settings.customCss;
	}
}

/** ¿Dos listas de mensajes son la misma (mismos objetos, en el mismo orden)? */
function sameMessages(a: Message[] | undefined, b: Message[]): boolean {
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

const NO_MESSAGES: Message[] = [];

interface StoreContextValue {
	state: AppState;
	dispatch: Dispatch<Action>;
	sendMessage: (content: string, attachments: Attachment[]) => void;
	editMessage: (messageId: string, content: string) => void;
	removeMessage: (messageId: string) => void;
	updateProfile: (patch: Partial<Member>) => void;
	updateSettings: (patch: Partial<Settings>) => void;
	setCssVariable: (name: string, value: string) => void;
	/** Crea un canal (de texto o de voz) y lo comparte con los demás. */
	addChannel: (type: ChannelType, name: string) => void;
	/** Borra un canal y lo saca de la lista compartida. */
	removeChannel: (channelId: string) => void;
	/** Mueve a alguien (o a vos) a otro canal de voz. */
	moveMember: (peerId: string, channelId: string) => void;
	/** Silenciar / ensordecer / desconectar a alguien (o a vos). */
	sendPeerCommand: (peerId: string, payload: {kind: 'mute' | 'deafen' | 'disconnect'; on?: boolean}) => void;
	/** Soundboard: los sonidos del grupo. */
	sounds: Sound[];
	/** Sube un sonido nuevo (el archivo queda en esta PC y se comparte). */
	addSound: (file: File, meta: SoundMeta) => Promise<boolean>;
	/** Cambia nombre, emoji, volumen o recorte de un sonido. */
	updateSound: (soundId: string, meta: SoundMeta) => void;
	removeSound: (soundId: string) => void;
	/** Toca un sonido para toda la llamada (corta el que estuviera sonando). */
	soundboardPlay: (soundId: string) => void;
	/** Frena el sonido que esté sonando, para todos. */
	soundboardStop: () => void;
	/** Atajos globales que Windows rechazó, para avisar en Ajustes. */
	hotkeyFailures: Array<{action: string; accelerator: string}>;
	/** Música: estado compartido de la Jam. */
	musicState: MusicState;
	/** Hay una Jam con algo en la cola: es lo que hace que aparezca todo lo de m�sica. */
	musicActive: boolean;
	musicPlayback: 'idle' | 'loading' | 'ready' | 'error';
	musicRetry: () => void;
	/** La Jam de cada canal de voz (para saber qué canal tiene música). */
	/** Pone un tema en la Jam (null = cortar). Cualquiera puede, es estilo Jam. */
	musicPlay: (track: MusicTrack | null, startAtMs?: number) => void;
	musicEnqueue: (track: MusicTrack) => void;
	/** Agrega una lista entera (una playlist de Spotify, por ejemplo). */
	musicEnqueueMany: (tracks: MusicTrack[]) => void;
	musicRemove: (index: number) => void;
	/** Vacía la cola (lo que está sonando sigue sonando). */
	musicClearQueue: () => void;
	musicMove: (from: number, to: number) => void;
	musicSkip: () => void;
	musicJump: (index: number) => void;
	musicSeek: (positionMs: number) => void;
	musicTogglePause: () => void;
	/** Silenciar la música de la Jam (sólo para vos) o volver a escucharla. */
	musicSetMuted: (muted: boolean) => void;
	musicSetVolume: (value: number) => void;
	/** Pelaflix: las salas activas, ya ordenadas (así el número es el mismo para todos). */
	movieRoomsList: MovieRoom[];
	/** Mi sala, si estoy compartiendo algo. */
	myMovieRoom: MovieRoom | null;
	/** La sala que estoy mirando (puede ser la mía o la de otro). */
	myJoinedMovieRoom: MovieRoom | null;
	/** Abrir una película o serie: crea mi sala, o cambia la que ya tengo. */
	movieOpen: (media: MovieMedia) => void;
	/** Entrar a una sala: me sincronizo con quien la está compartiendo. */
	movieJoin: (roomId: string) => void;
	/** Salir: si soy el host, la sala se cierra para todos. */
	movieLeave: () => void;
	/** Una orden para la sala (play, pausa, saltar). */
	movieCommand: (command: MovieRoomCommand) => void;
	/** El host avisa por dónde va su video (los demás corrigen el desvío). */
	movieHostSync: (positionMs: number, paused: boolean) => void;
	/** Quiénes están mirando una sala. */
	movieRoomViewers: (roomId: string) => PeerPresence[];
}

const StoreContext = createContext<StoreContextValue | null>(null);

export function StoreProvider({children}: {children: ReactNode}): JSX.Element {
	const [state, dispatch] = useReducer(reducer, undefined, loadState);
	/** Atajos que Windows no dejó registrar (otro programa los usa o la tecla no se puede). */
	const [hotkeyFailures, setHotkeyFailures] = useState<Array<{action: string; accelerator: string}>>([]);
	const meRef = useRef(state.me);
	meRef.current = state.me;
	const voiceRef = useRef(state.voice);
	voiceRef.current = state.voice;
	const peersRef = useRef<Record<string, PeerPresence>>({});
	const lastSeenRef = useRef<Record<string, number>>({});
	/** Número de orden de MI presencia: sube en cada una (los demás ignoran las atrasadas). */
	const presenceSeq = useRef(0);
	const sharingRef = useRef<Record<string, boolean>>({});
	const activeChannelRef = useRef(state.activeChannelId);
	activeChannelRef.current = state.activeChannelId;
	const notificationsRef = useRef(state.settings.notifications);
	notificationsRef.current = state.settings.notifications;
	const knownMembersRef = useRef<Record<string, Member>>(state.knownMembers);
	knownMembersRef.current = state.knownMembers;
	const mutedChannelsRef = useRef<string[]>(state.mutedChannels);
	mutedChannelsRef.current = state.mutedChannels;
	const channelsRef = useRef<Channel[]>(state.channels);
	channelsRef.current = state.channels;
	const fileEndpointRef = useRef<{host: string; port: number} | null>(null);
	/** Firma de lo último que publicó la presencia (para no re-renderizar si no cambió nada). */
	const presenceSigRef = useRef<{known?: string; voice?: string; members?: string}>({});

	/**
	 * El log local de mensajes: es la FUENTE DE VERDAD de lo que se ve en el chat.
	 *
	 * Firestore y la malla son réplicas que entran por el mismo merge. Por eso "Firebase primero
	 * y P2P si falla" no se pelean: da igual por dónde llegue un mensaje, el resultado es el mismo.
	 */
	const messageLogRef = useRef<MessageLog>({});
	const logReadyRef = useRef(false);
	if (!logReadyRef.current) {
		logReadyRef.current = true;
		messageLogRef.current = loadMessageLog();
		// Migración: si todavía no había log guardado, se arma con lo que ya estaba en el estado
		// local (los mensajes que se guardaban en el estado antes de este cambio).
		if (Object.keys(messageLogRef.current).length === 0) {
			for (const list of Object.values(state.messages)) {
				for (const message of list) {
					messageLogRef.current = mergeRecord(messageLogRef.current, {message, updatedAt: message.createdAt});
				}
			}
		}
	}
	/** Mensajes propios que Firestore no llegó a recibir (se reintenta subirlos cuando vuelve). */
	const pendingCloudRef = useRef<Set<string>>(new Set());
	/** Con qué peers ya se reconcilió el historial (se olvida cuando se van, para re-sincronizar). */
	const syncedPeersRef = useRef<Set<string>>(new Set());

	/** Lo que la vista muestra ahora por canal (para mandar sólo los canales que cambiaron). */
	const messagesRef = useRef(state.messages);
	messagesRef.current = state.messages;

	/**
	 * Guarda el log en disco, pero agrupado: con la sincronización llegan ráfagas de registros y
	 * serializar TODO el historial a localStorage por cada uno trababa la interfaz.
	 */
	const logPersistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const scheduleLogPersist = useCallback((): void => {
		if (logPersistTimer.current) return;
		logPersistTimer.current = setTimeout(() => {
			logPersistTimer.current = null;
			persistMessageLog(messageLogRef.current);
		}, 600);
	}, []);

	/** Publica en la vista lo que dice el log, en UN solo cambio y sólo con los canales que cambiaron. */
	const publishLog = useCallback((log: MessageLog): void => {
		const grouped = groupMessages(log);
		const updates: Record<string, Message[]> = {};
		for (const channel of channelsRef.current) {
			if (channel.type !== 'text') continue;
			const next = grouped[channel.id] ?? NO_MESSAGES;
			if (!sameMessages(messagesRef.current[channel.id], next)) updates[channel.id] = next;
		}
		// El soundboard viaja en un canal oculto del mismo log.
		const sounds = grouped[SOUNDBOARD_CHANNEL] ?? NO_MESSAGES;
		if (!sameMessages(messagesRef.current[SOUNDBOARD_CHANNEL], sounds)) updates[SOUNDBOARD_CHANNEL] = sounds;
		if (Object.keys(updates).length === 0) return;
		messagesRef.current = {...messagesRef.current, ...updates};
		dispatch({type: 'setMessagesBulk', updates});
	}, []);

	/** Avisa (sonido, globito, notificación) de un mensaje que acaba de llegar. */
	const announceMessage = useCallback((message: Message): void => {
		const channel = channelsRef.current.find((item) => item.id === message.channelId);
		if (!channel || channel.type !== 'text') return;
		const watching = channel.id === activeChannelRef.current && document.hasFocus();
		const muted = mutedChannelsRef.current.includes(channel.id);
		const mentioned = mentionsName(message.content ?? '', meRef.current.name);
		// Silenciado: ni suena ni avisa, SALVO que te mencionen.
		const audible = !muted || mentioned;
		if (audible) playSound('message');
		if (watching) return;
		dispatch({type: 'bumpUnread', channelId: channel.id});
		if (!notificationsRef.current || !audible) return;
		const attachment = message.attachments?.[0];
		const body = message.content?.trim() || (attachment ? `Archivo adjunto: ${attachment.name}` : 'Nuevo mensaje');
		// La foto de quien escribe: la del peer si está online, o la que quedó guardada en el perfil
		// cacheado. Se convierte a PNG acá (ver avatarIconDataUrl) porque el proceso principal no lee GIF.
		const peer = peersRef.current[message.authorId];
		const known = knownMembersRef.current[message.authorId];
		const photo = peer?.avatarUrl ?? known?.cachedAvatar ?? known?.avatarUrl ?? undefined;
		void avatarIconDataUrl(photo).then((iconDataUrl) => {
			showNotification({
				title: mentioned
					? `Te mencionaron en #${channel.name}`
					: `${message.authorName ?? 'Alguien'} en #${channel.name}`,
				body: body.slice(0, 180),
				channelId: channel.id,
				iconUrl: photo,
				iconDataUrl: iconDataUrl ?? undefined,
			});
		});
	}, []);

	/**
	 * ÚNICO camino de entrada de mensajes: fusiona registros (vengan de Firestore o de la malla),
	 * actualiza la vista y avisa de lo que es realmente nuevo.
	 */
	const ingestRecords = useCallback(
		(incoming: MessageRecord[]): void => {
			if (incoming.length === 0) return;
			let next = messageLogRef.current;
			const fresh: Message[] = [];
			for (const record of incoming) {
				// "Nuevo" = nunca visto y no lo escribí yo: eso es lo que suena y avisa.
				if (!next[record.message.id] && !record.deleted && record.message.authorId !== meRef.current.id) {
					fresh.push(record.message);
				}
				next = mergeRecord(next, record);
			}
			// Si no cambió nada (el mismo mensaje recibido dos veces), no hay nada que republicar.
			if (next === messageLogRef.current) return;
			messageLogRef.current = next;
			scheduleLogPersist();
			publishLog(next);
			const now = Date.now();
			for (const message of fresh) {
				// Los sonidos nuevos del soundboard no son mensajes: ni suenan ni marcan nada.
				if (message.channelId === SOUNDBOARD_CHANNEL) continue;
				if (now - message.createdAt > UNREAD_WINDOW_MS) continue;
				// Con más atraso que la ventana de aviso: aparece en el chat y marca el globito, pero
				// no suena (es historial que recién se sincroniza, no algo que acaba de pasar).
				if (now - message.createdAt > ANNOUNCE_WINDOW_MS) {
					if (message.channelId !== activeChannelRef.current) dispatch({type: 'bumpUnread', channelId: message.channelId});
					continue;
				}
				announceMessage(message);
			}
		},
		[announceMessage, publishLog, scheduleLogPersist],
	);

	/** Sube un registro a Firestore; si falla, queda anotado para reintentar. */
	const pushRecordToCloud = useCallback((record: MessageRecord): void => {
		void putRecord(record.message.channelId, record)
			.then(() => {
				pendingCloudRef.current.delete(record.message.id);
			})
			.catch(() => {
				pendingCloudRef.current.add(record.message.id);
			});
	}, []);

	/** Manda un registro a los demás: por la malla (tiempo real) y, si se puede, a Firestore. */
	const broadcastRecord = useCallback(
		(record: MessageRecord): void => {
			getDesktopTransport()?.sendMessages({kind: 'records', records: [record]});
			if (!isRemoteEnabled()) return;
			// "Firebase primero": si está disponible, el mensaje también queda en la nube. Si falla no
			// se pierde nada: ya está en el log local y viajó por la malla, y queda pendiente de subir.
			pendingCloudRef.current.add(record.message.id);
			pushRecordToCloud(record);
		},
		[pushRecordToCloud],
	);

	/** Reintenta subir a Firestore lo que no llegó a entrar (por ejemplo, escrito sin conexión). */
	const pushPendingToCloud = useCallback((): void => {
		if (!isRemoteEnabled() || pendingCloudRef.current.size === 0) return;
		for (const id of [...pendingCloudRef.current]) {
			const record = messageLogRef.current[id];
			if (!record) {
				pendingCloudRef.current.delete(id);
				continue;
			}
			pushRecordToCloud(record);
		}
	}, [pushRecordToCloud]);

	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		let activo = true;
		const revisar = () => {
			void transport
				.getFileEndpoint()
				.then((endpoint) => {
					if (!activo || !endpoint.host || !endpoint.port) return;
					fileEndpointRef.current = endpoint;
					// Los assets del perfil (avatar, banner, marco, partículas) se sirven por P2P: acá se
					// reconstruyen con el host:puerto de AHORA y, de paso, se migran los que quedaron como
					// data:/blob: (perfiles viejos). Eso último era el "a un amigo no le aparece mi foto":
					// un blob: sólo existe en esta máquina y un data: gigante no viaja bien en la presencia.
					const patch = migrateProfileAssets(meRef.current, `http://127.0.0.1:${endpoint.port}`);
					if (meRef.current.fileHost !== '127.0.0.1' || meRef.current.filePort !== endpoint.port) {
						patch.fileHost = '127.0.0.1';
						patch.filePort = endpoint.port;
					}
					if (Object.keys(patch).length > 0) dispatch({type: 'updateProfile', patch});
				})
				.catch(() => {});
		};
		revisar();
		// Una vez por sesión: las imágenes del perfil que estaban sólo en esta PC (perfiles de antes)
		// se suben al servidor y el perfil pasa a usar esas URLs (se ven aunque la PC esté apagada).
		const sincronizar = setTimeout(() => {
			void transport.syncProfileAssets?.().then((urls) => {
				const me = meRef.current;
				const patch: Partial<Member> = {};
				if (urls.avatar && (me.avatarP2P || /^(data|blob):/i.test(me.avatarUrl ?? ''))) Object.assign(patch, {avatarUrl: urls.avatar, avatarP2P: false});
				if (urls.banner && (me.bannerP2P || /^(data|blob):/i.test(me.bannerUrl ?? ''))) Object.assign(patch, {bannerUrl: urls.banner, bannerP2P: false});
				if (urls.particle && me.customParticleP2P) Object.assign(patch, {customParticle: urls.particle, customParticleP2P: false});
				if (urls.deco && me.customDecoP2P) Object.assign(patch, {customDeco: urls.deco, customDecoP2P: false});
				if (Object.keys(patch).length > 0) dispatch({type: 'updateProfile', patch: {...patch, profileSavedAt: Date.now()}});
			}).catch(() => {});
		}, 6000);
		// Se vuelve a preguntar cada tanto: la IP propia puede cambiar de red. Si estás en más de una
		// red ZeroTier, la app elige la que COMPARTÍS con tus amigos recién cuando los descubre; esto
		// lo propaga (la presencia se publica cada 10 s, así que los demás lo toman enseguida).
		const timer = setInterval(revisar, 20000);
		return () => {
			activo = false;
			clearInterval(timer);
			clearTimeout(sincronizar);
		};
	}, []);

	const presencePayload = useCallback(() => {
		const me = meRef.current;
		const voice = voiceRef.current;
		const endpoint = fileEndpointRef.current;
		return {
			id: me.id,
			name: me.name,
			// Número de orden: cada presencia que mando sube. Los demás ignoran una que llegue
			// atrasada (por el camino reenviado de la malla), así no "desaparezco" por un instante.
			seq: (presenceSeq.current += 1),
			session: presenceSession,
			voiceSession: voiceSessionId(voice.joinedAt),
			color: me.avatarColor,
			avatarUrl: me.avatarUrl,
			avatarCrop: me.avatarCrop,
			bannerUrl: me.bannerUrl,
			bannerColor: me.bannerColor,
			effect: me.effect,
			decoration: me.decoration,
			decorationColor: me.decorationColor,
			profileEffect: me.profileEffect,
			profileEffectColor: me.profileEffectColor,
			customParticle: me.customParticle,
			customDeco: me.customDeco,
			particleSize: me.particleSize,
			particleCount: me.particleCount,
			decoSize: me.decoSize,
			decoImage: me.decoImage,
			particleImage: me.particleImage,
			particleDirection: me.particleDirection,
			particleOriginal: me.particleOriginal,
			particleSpeed: me.particleSpeed,
			particleLife: me.particleLife,
			profileVersion: me.profileVersion,
			channelId: voice.channelId,
			muted: voice.muted,
			deafened: voice.deafened,
			sharing: voice.sharing,
			bio: me.bio,
			status: me.status,
			fileHost: endpoint?.host,
			filePort: endpoint?.port,
			// En qué sala de Pelaflix estoy mirando (los demás lo usan para mostrar quién está).
			movieRoomId: joinedMovieRoomRef.current,
		};
	}, []);

	// El estado se guarda en disco agrupado (no en cada cambio: con la presencia llegando cada pocos
	// segundos, serializar todo a localStorage cada vez se sentía como tirones en la interfaz).
	const latestStateRef = useRef(state);
	latestStateRef.current = state;
	useEffect(() => {
		const timer = setTimeout(() => persist(latestStateRef.current), 500);
		return () => clearTimeout(timer);
	}, [state]);

	// Al cerrar o recargar, lo pendiente se guarda YA (estado y log de mensajes).
	useEffect(() => {
		const flush = () => {
			persist(latestStateRef.current);
			if (logPersistTimer.current) {
				clearTimeout(logPersistTimer.current);
				logPersistTimer.current = null;
				persistMessageLog(messageLogRef.current);
			}
		};
		window.addEventListener('beforeunload', flush);
		return () => {
			window.removeEventListener('beforeunload', flush);
			flush();
		};
	}, []);

	useEffect(() => {
		applyEffects(state.settings);
	}, [state.settings]);

	// Persist the identity used as the author id for messages.
	useEffect(() => {
		saveIdentity({id: state.me.id, name: state.me.name, color: state.me.avatarColor});
	}, [state.me.id, state.me.name, state.me.avatarColor]);

	// --- Desktop transport: presence over the ZeroTier peer mesh (no cloud) ---

	/** Guarda en disco una imagen del perfil de un peer (avatar, banner, marco o partículas). */
	function cachePeerAsset(
		peerId: string,
		kind: 'avatar' | 'banner' | 'deco' | 'particle',
		url?: string,
		version?: number,
	): void {
		const transport = getDesktopTransport();
		if (!transport || !url || !/^https?:/i.test(url)) return;
		const key = `${url}|${version ?? 0}`;
		const member = knownMembersRef.current[peerId];
		// Si ya está guardada esa versión, no se vuelve a bajar.
		if (!member || member.cachedUrls?.[kind] === key) return;
		void transport
			.cacheAvatar({peerId, url, kind})
			.then((local) => {
				if (!local) return;
				const current = knownMembersRef.current[peerId];
				if (!current) return;
				const updated: Member = {
					...current,
					cachedUrls: {...(current.cachedUrls ?? {}), [kind]: key},
				};
				if (kind === 'avatar') {
					updated.cachedAvatar = local;
					updated.avatarPoster = local;
				} else if (kind === 'banner') {
					updated.cachedBanner = local;
				} else if (kind === 'deco') {
					updated.cachedDeco = local;
				} else {
					updated.cachedParticle = local;
				}
				const next = {...knownMembersRef.current, [peerId]: updated};
				knownMembersRef.current = next;
				dispatch({type: 'setKnownMembers', knownMembers: next});
			})
			.catch(() => {});
	}

	// Limpia "Desconectados": se olvida de quien ya no tiene cuenta (pruebas viejas, ids de antes
	// de las cuentas). Se pregunta al abrir y cada 10 minutos.
	useEffect(() => {
		let alive = true;
		const prune = () => {
			void getDesktopTransport()
				?.accountIds?.()
				.then((ids) => {
					if (!alive) return;
					// Sin respuesta del servidor igual se sacan las cuentas de prueba obvias.
					const valid = ids && ids.length > 0 ? new Set(ids) : null;
						validAccountIdsRef.current = valid;
					const junk = /^(prueba|user-\d+$)/i;
					const known = knownMembersRef.current;
					const kept = Object.fromEntries(
						Object.entries(known).filter(([id, member]) =>
							id === meRef.current.id || (valid ? valid.has(id) : !junk.test(member.name ?? '')),
						),
					);
					if (Object.keys(kept).length === Object.keys(known).length) return;
					knownMembersRef.current = kept;
					dispatch({type: 'setKnownMembers', knownMembers: kept});
					applyPresenceRef.current?.();
				})
				.catch(() => {});
		};
		prune();
		const timer = setInterval(prune, 10 * 60 * 1000);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, []);
	const applyPresenceRef = useRef<(() => void) | null>(null);
	const validAccountIdsRef = useRef<Set<string> | null>(null);

	// Directorio de perfiles (Firestore): desde otra PC se ve la foto propia y la lista de
	// "Desconectados" sin esperar a que los demás se conecten. Lo propio se sube recién después de
	// leer lo guardado: si no, una compu nueva pisaría el perfil con uno vacío.
	const storedMineRef = useRef<StoredProfile | null>(null);
	const [directoryLoaded, setDirectoryLoaded] = useState(false);
	useEffect(() => {
		return subscribeProfiles((profiles) => {
			const me = meRef.current;
			const known = {...knownMembersRef.current};
			let changed = false;
			const junk = /^(prueba|user-\d+$)/i;
			for (const profile of profiles) {
				if (profile.id === me.id) {
					storedMineRef.current = profile;
					// Lo guardado es más nuevo que lo último cambiado en esta PC: se trae.
					if ((profile.updatedAt ?? 0) > (me.profileSavedAt ?? 0)) {
						const patch = restorePatch(me, profile);
						dispatch({type: 'updateProfile', patch: {...patch, profileSavedAt: profile.updatedAt}});
					}
					continue;
				}
				const valid = validAccountIdsRef.current;
				if (valid ? !valid.has(profile.id) : junk.test(profile.name ?? '')) continue;
				// Los conectados ya traen su perfil fresco por la malla.
				if (peersRef.current[profile.id]) continue;
				const previous = known[profile.id];
				if (previous && (previous.profileVersion ?? 0) > (profile.profileVersion ?? 0)) continue;
				const next = memberFromProfile(profile, previous);
				if (JSON.stringify(next) === JSON.stringify(previous)) continue;
				known[profile.id] = next;
				changed = true;
			}
			if (changed) {
				knownMembersRef.current = known;
				dispatch({type: 'setKnownMembers', knownMembers: known});
				for (const profile of profiles) {
					if (profile.id === me.id || !known[profile.id]) continue;
					cachePeerAsset(profile.id, 'avatar', profile.avatarUrl, profile.profileVersion);
					cachePeerAsset(profile.id, 'banner', profile.bannerUrl, profile.profileVersion);
					cachePeerAsset(profile.id, 'deco', profile.customDeco, profile.profileVersion);
					cachePeerAsset(profile.id, 'particle', profile.customParticle, profile.profileVersion);
				}
				applyPresenceRef.current?.();
			}
			setDirectoryLoaded(true);
		});
	}, []);

	// Lo propio se sube cuando cambia (agrupado), sólo si es más nuevo que lo guardado.
	const directorySig = JSON.stringify(profileForDirectory(state.me));
	useEffect(() => {
		if (!directoryLoaded) return;
		const timer = setTimeout(() => {
			const me = meRef.current;
			const stored = storedMineRef.current;
			if (stored) {
				// Lo guardado es más nuevo (se está trayendo) o ya está igual: no se sube nada.
				if ((me.profileSavedAt ?? 0) < (stored.updatedAt ?? 0)) return;
				const {updatedAt: _updatedAt, ...storedFields} = stored;
				if (JSON.stringify(profileForDirectory(me)) === JSON.stringify(storedFields)) return;
			}
			const savedAt = me.profileSavedAt ?? Date.now();
			if (!me.profileSavedAt) dispatch({type: 'updateProfile', patch: {profileSavedAt: savedAt}});
			void publishProfile({...me, profileSavedAt: savedAt}).catch((error) => console.warn('[pelacord] no se pudo guardar el perfil', error?.message ?? error));
		}, 3000);
		return () => clearTimeout(timer);
	}, [directoryLoaded, directorySig]);

	const applyPresence = useCallback(() => {
		const me = meRef.current;
		const voice = voiceRef.current;
		const voiceMembers: Record<string, VoiceParticipant[]> = {};
		const online: Member[] = [];
		const onlineIds = new Set<string>();
		const known = {...knownMembersRef.current};
		// Dispositivos extra de una cuenta (`<cuenta>~<dispositivo>`, por ejemplo el celular): no son
		// otra persona en la lista, pero en la llamada aparecen como una entrada más ("balti 2").
		const devices: PeerPresence[] = [];

		for (const peer of Object.values(peersRef.current)) {
			if (peer.id === me.id) continue;
			if (isExtraDevice(peer.id)) {
				devices.push(peer);
				continue;
			}
			onlineIds.add(peer.id);
			const previous = known[peer.id];
			/**
			 * Reescribe el host:puerto de una URL de archivo con el que ese peer informa AHORA.
			 *
			 * Las URLs viajan con el host:puerto de cuando se publicaron. Si el otro cambió de puerto
			 * (cae a uno libre si el fijo está ocupado) o de adaptador de red, la foto/el archivo NO
			 * cargaba para nadie (404 / conexión rechazada) — era la foto de perfil que "no se veía".
			 */
			const loopback = /^(127\.|localhost$|::1$|0\.0\.0\.0$)/i;
			const rebase = (url?: string): string | undefined => {
				if (!url) return url;
				const hostOk = peer.fileHost && peer.filePort && !loopback.test(peer.fileHost);
				if (hostOk) return url.replace(/^https?:\/\/[^/]+(\/file\/)/i, `http://${peer.fileHost}:${peer.filePort}$1`);
				// Sin una dirección real del otro, una URL "127.0.0.1" apuntaría a MI propio servidor: se
				// veía MI foto en lugar de la suya. Mejor no mostrar nada (queda su foto guardada o la inicial).
				if (/^https?:\/\/(127\.|localhost[:/]|\[::1\])/i.test(url)) return undefined;
				return url;
			};
			const avatarUrl = rebase(peer.avatarUrl);
			const bannerUrl = rebase(peer.bannerUrl);
			const customDeco = rebase(peer.customDeco);
			const customParticle = rebase(peer.customParticle);
			// La foto guardada en disco se usa como respaldo (y para los tamaños chicos).
			const member: Member = {
				id: peer.id,
				name: peer.name,
				tag: previous?.tag ?? '0000',
				presence: 'online',
				avatarColor: peer.color,
				avatarUrl,
				avatarCrop: peer.avatarCrop,
				avatarPoster: previous?.cachedAvatar,
				cachedAvatar: previous?.cachedAvatar,
				lastAvatarUrl: previous?.lastAvatarUrl,
				cachedUrls: previous?.cachedUrls,
				profileVersion: peer.profileVersion,
				bannerUrl: previous?.cachedBanner ?? bannerUrl,
				cachedBanner: previous?.cachedBanner,
				bannerColor: peer.bannerColor,
				effect: peer.effect as Member['effect'],
				decoration: peer.decoration as Member['decoration'],
				decorationColor: peer.decorationColor,
				profileEffect: peer.profileEffect,
				profileEffectColor: peer.profileEffectColor,
				customParticle: previous?.cachedParticle ?? customParticle,
				cachedParticle: previous?.cachedParticle,
				customDeco: previous?.cachedDeco ?? customDeco,
				cachedDeco: previous?.cachedDeco,
				particleSize: peer.particleSize,
				particleCount: peer.particleCount,
				decoSize: peer.decoSize,
				decoImage: peer.decoImage,
				particleImage: peer.particleImage,
				particleDirection: peer.particleDirection as Member['particleDirection'],
				particleOriginal: peer.particleOriginal,
				particleSpeed: peer.particleSpeed,
				particleLife: peer.particleLife,
				accentColor: 'hsl(242, 70%, 55%)',
				bio: peer.bio,
				status: peer.status,
				fileHost: peer.fileHost,
				filePort: peer.filePort,
			};
			known[peer.id] = member;
			knownMembersRef.current = known;
			online.push(member);

			// Se guardan las imágenes del perfil en disco: así se siguen viendo cuando se desconecte
			// y se refrescan solas cuando el otro cambia algo (sube profileVersion).
			cachePeerAsset(peer.id, 'avatar', avatarUrl, peer.profileVersion);
			cachePeerAsset(peer.id, 'banner', bannerUrl, peer.profileVersion);
			cachePeerAsset(peer.id, 'deco', customDeco, peer.profileVersion);
			cachePeerAsset(peer.id, 'particle', customParticle, peer.profileVersion);

			if (peer.channelId) {
				voiceMembers[peer.channelId] = [...(voiceMembers[peer.channelId] ?? []), peerToParticipant(peer)];
				// Sonido cuando alguien empieza o deja de compartir pantalla.
				const previousSharing = sharingRef.current[peer.id];
				if (previousSharing !== undefined && previousSharing !== peer.sharing) {
					playSound(peer.sharing ? 'streamStart' : 'streamStop');
				}
			}
			sharingRef.current[peer.id] = peer.sharing;
		}
		for (const peer of devices) {
			const account = accountOfPeer(peer.id);
			const base = account === me.id ? me : (online.find((member) => member.id === account) ?? known[account]);
			// Si la cuenta sólo está conectada desde el celular, igual figura como conectada.
			if (base && account !== me.id && !onlineIds.has(account)) {
				onlineIds.add(account);
				online.push({...base, presence: 'online', avatarUrl: base.cachedAvatar ?? base.avatarUrl});
			}
			if (peer.channelId) {
				const flags = {id: peer.id, voiceSession: peer.voiceSession, muted: peer.muted, deafened: peer.deafened, sharing: peer.sharing};
				// El celular no trae el perfil completo: se toman la foto y el color de la cuenta.
				const participant = base
					? toParticipant(base, {...flags, avatarUrl: base.cachedAvatar ?? base.avatarUrl})
					: peerToParticipant(peer);
				voiceMembers[peer.channelId] = [...(voiceMembers[peer.channelId] ?? []), participant];
			}
		}
		if (voice.channelId) {
			voiceMembers[voice.channelId] = [
				...(voiceMembers[voice.channelId] ?? []),
				toParticipant(me, {muted: voice.muted, deafened: voice.deafened, sharing: voice.sharing, voiceSession: voiceSessionId(voice.joinedAt)}),
			];
		}
		for (const channelId of Object.keys(voiceMembers)) voiceMembers[channelId] = numberDevices(voiceMembers[channelId]);
		// Los que ya no están online siguen apareciendo, pero en gris y con su foto guardada.
		const offline = Object.values(known)
			.filter((member) => member.id !== me.id && !onlineIds.has(member.id))
			.map((member) => ({
				...member,
				presence: 'offline' as const,
				avatarUrl: member.cachedAvatar ?? member.avatarUrl,
				avatarPoster: member.cachedAvatar,
				bannerUrl: member.cachedBanner ?? member.bannerUrl,
				customDeco: member.cachedDeco ?? member.customDeco,
				customParticle: member.cachedParticle ?? member.customParticle,
			}));
		// La presencia de cada peer llega cada 3 s. Si no cambió nada visible, NO se toca el estado:
		// antes cada anuncio re-renderizaba la app entera (chat, llamada, lista) varias veces por
		// segundo con 3-4 personas, y eso era parte de que "se pusiera raro" al cambiar de canal.
		const members = [me, ...online, ...offline];
		const knownSig = JSON.stringify(known);
		const voiceSig = JSON.stringify(voiceMembers);
		const membersSig = JSON.stringify(members);
		const last = presenceSigRef.current;
		if (knownSig !== last.known) dispatch({type: 'setKnownMembers', knownMembers: known});
		if (voiceSig !== last.voice) dispatch({type: 'setVoiceMembers', voiceMembers});
		if (membersSig !== last.members) dispatch({type: 'setRemoteMembers', members});
		presenceSigRef.current = {known: knownSig, voice: voiceSig, members: membersSig};
	}, []);

	applyPresenceRef.current = applyPresence;

	// Al abrir la app ya se muestran los perfiles guardados (aunque estén desconectados).
	useEffect(() => {
		applyPresence();
	}, [applyPresence]);

	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		transport.hello({id: state.me.id, name: state.me.name});
	}, [state.me.id, state.me.name]);

	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onPresence(({from, payload}) => {
			// Nunca contarse a uno mismo (evita el duplicado por el eco de la malla).
			if (from === meRef.current.id || payload.id === meRef.current.id) return;
			// Una presencia VIEJA que llegó tarde se ignora: si no, el peer "vuelve" un instante a
			// otro canal (o a desconectado) y la llamada entra en un bucle de desconectar/conectar.
			const previous = peersRef.current[from];
			const seq = typeof payload.seq === 'number' ? payload.seq : 0;
			if (previous && (payload.session ?? 0) < (previous.session ?? 0)) return;
			if (previous?.session === payload.session && previous && seq > 0) {
				if (seq < (previous.seq ?? 0)) return;
				if (seq === previous.seq && payload.fileHost === previous.fileHost && payload.filePort === previous.filePort) return;
			}
			peersRef.current = {...peersRef.current, [from]: payload};
			lastSeenRef.current[from] = Date.now();
			applyPresence();
			// Peer nuevo: se le pide el historial que me falta. Él, por su lado, me pide el suyo
			// (el pedido lo dispara VER a alguien, nunca recibir un pedido: si no, sería un bucle).
			if (!syncedPeersRef.current.has(from)) {
				syncedPeersRef.current.add(from);
				transport.sendMessages({kind: 'sync', since: watermarks(messageLogRef.current)}, from);
			}
		});
	}, [applyPresence]);

	// Cuando un peer se desconecta, se lo saca de la llamada y de la lista.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onPeerLeft(({id}) => {
			if (!peersRef.current[id]) return;
			delete peersRef.current[id];
			delete lastSeenRef.current[id];
			delete sharingRef.current[id];
			// Se olvida la reconciliación: si vuelve, se le pide de nuevo lo que me falte.
			syncedPeersRef.current.delete(id);
			applyPresence();
		});
	}, [applyPresence]);

	// Comandos que mandan otros peers. Hoy: moverme a otro canal de voz (arrastrar un usuario en
	// la barra lateral). El que lo pide no mueve a nadie a la fuerza: el que lo recibe obedece.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onCommand(({payload}) => {
			const command = payload as {
				kind?: string;
				channelId?: string;
				on?: boolean;
				movieCommand?: MovieRoomCommand;
			} | null;
			if (!command?.kind) return;
			// Órdenes de Pelaflix: las aplica sólo el host de esa sala y las difunde.
			if (command.kind === 'movie' && command.movieCommand) {
				const mine = myMovieRoomRef.current;
				if (!mine) return;
				const next = applyMovieCommand(mine, command.movieCommand);
				setMyMovieRoom(next);
				broadcastMovieRoom(next);
				return;
			}
			// Mover de canal: se entra sin preguntar (arrastrar a alguien lo mueve de verdad).
			if (command.kind === 'move' && command.channelId) {
				dispatch({type: 'joinVoice', channelId: command.channelId});
				return;
			}
			// Silenciar y audio: los aplica el que los recibe (no se puede tocar el micrófono de
			// otra máquina desde afuera).
			//
			// OJO: SOLO se APLICA el silencio/ensordecido, nunca se saca. Devolverse el micrófono o
			// el audio lo hace la propia persona (como en Discord): si acá se aceptara "on: false",
			// cualquiera podría des-silenciar a otro, incluso desde un cliente viejo.
			if (command.kind === 'mute' && command.on && !voiceRef.current.muted) {
				dispatch({type: 'toggleVoiceFlag', flag: 'muted'});
				return;
			}
			if (command.kind === 'deafen' && command.on && !voiceRef.current.deafened) {
				dispatch({type: 'toggleVoiceFlag', flag: 'deafened'});
				return;
			}
			if (command.kind === 'disconnect') dispatch({type: 'leaveVoice'});
		});
	}, []);

	// La presencia vence si se pierden varios anuncios, incluso para los peers alcanzados por relevo.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		const timer = setInterval(() => {
			const now = Date.now();
			let changed = false;
			for (const id of Object.keys(peersRef.current)) {
				if (now - (lastSeenRef.current[id] ?? 0) > 15000) {
					delete peersRef.current[id];
					delete lastSeenRef.current[id];
					delete sharingRef.current[id];
					// Si vuelve, se le pide otra vez el historial que me falte.
					syncedPeersRef.current.delete(id);
					changed = true;
				}
			}
			if (changed) applyPresence();
		}, 3000);
		return () => clearInterval(timer);
	}, [applyPresence]);

	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		transport.publishPresence(presencePayload());
		applyPresence();
	}, [
		state.me.id,
		state.me.name,
		state.me.avatarColor,
		state.me.avatarUrl,
		state.voice.channelId,
		state.voice.muted,
		state.voice.deafened,
		state.voice.sharing,
		applyPresence,
		presencePayload,
	]);

	// Reafirma la presencia para que una ruta nueva recupere pronto la lista de voz.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		const timer = setInterval(() => {
			transport.publishPresence(presencePayload());
		}, 3000);
		return () => clearInterval(timer);
	}, [presencePayload]);

	// La lista de canales también se comparte: si alguien crea o borra uno, lo ven todos.
	// La primera vez el proyecto está vacío, así que se suben los canales iniciales.
	useEffect(() => {
		if (!isRemoteEnabled()) return;
		return subscribeChannels((channels, isEmpty, fromCache) => {
			// Los datos que sólo están en la caché local no se usan: Firestore los muestra antes
			// de confirmarlos y, si el servidor los rechaza, volvería atrás y borraría la lista.
			if (fromCache) return;
			if (isEmpty) {
				for (const channel of channelsRef.current) void putChannel(channel).catch(() => {});
				return;
			}
			dispatch({type: 'setChannels', channels});
		});
	}, []);

	// El chat ya no depende de Firestore: lo que se ve sale del LOG LOCAL (que se guarda en disco).
	//
	// Firestore y la malla son dos réplicas que alimentan ese log por el mismo merge. Por eso el
	// chat anda aunque la nube no esté, y cuando la nube vuelve no hay que "elegir" una verdad:
	// gana el cambio más nuevo, venga de donde venga.
	const textChannelIds = state.channels
		.filter((channel) => channel.type === 'text')
		.map((channel) => channel.id)
		.join(',');

	// Primero la vista: se arma con el log (así, al abrir, ya se ven los mensajes guardados).
	useEffect(() => {
		publishLog(messageLogRef.current);
	}, [textChannelIds, publishLog]);

	// Firestore como réplica ("Firebase primero"): lo que llega entra al log por el mismo merge.
	useEffect(() => {
		if (!isRemoteEnabled()) return;
		const textChannels = channelsRef.current.filter((channel) => channel.type === 'text');
		// También la lista del soundboard (viaja en su canal oculto): así aparece aunque no haya nadie conectado.
		const unsubscribe = [...textChannels.map((channel) => channel.id), SOUNDBOARD_CHANNEL].map((channelId) =>
			subscribeMessages(channelId, (records) => {
				ingestRecords(records);
				// Con la nube disponible, se sube lo que no llegó a entrar (lo escrito sin conexión).
				pushPendingToCloud();
			}),
		);
		return () => {
			for (const off of unsubscribe) off();
		};
		// textChannelIds resume los ids: la suscripción se rehace sólo cuando cambia la lista.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [textChannelIds]);

	// La malla como réplica: al ver un peer se pide lo que falta, y los mensajes nuevos llegan al
	// instante. Esto es lo que hace que el chat funcione sin Firebase.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onMessages(({from, payload}) => {
			const incoming = payload as MessageSyncPayload | null;
			if (!incoming || typeof incoming !== 'object') return;
			if (incoming.kind === 'records') {
				ingestRecords(incoming.records ?? []);
				return;
			}
			if (incoming.kind === 'sync') {
				// Me pide lo que cambió después de lo que ya sabe. Le contesto SÓLO a él, y no
				// le devuelvo otro pedido: si no, se los pedirían mutuamente para siempre.
				const records = recordsSince(messageLogRef.current, incoming.since ?? {});
				if (records.length > 0) transport.sendMessages({kind: 'records', records}, from);
			}
		});
	}, [ingestRecords]);

	// Reintento periódico: si Firestore volvió pero no llegó ningún aviso, igual se sube lo pendiente.
	useEffect(() => {
		if (!isRemoteEnabled()) return;
		const timer = setInterval(() => pushPendingToCloud(), 30000);
		return () => clearInterval(timer);
	}, [pushPendingToCloud]);

	// El globito de la barra de tareas sigue el total de mensajes sin leer.
	useEffect(() => {
		const total = Object.values(state.unread).reduce((sum, value) => sum + value, 0);
		setTaskbarBadge(total);
	}, [state.unread]);

	// Al volver a la ventana, el canal que estás mirando queda como leído.
	useEffect(() => {
		const onFocus = () => dispatch({type: 'markRead', channelId: activeChannelRef.current});
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	}, []);

	// Click en una notificación de Windows: trae la app al frente en ese canal.
	useEffect(() => subscribeNotificationClick((channelId) => {
		if (channelId) dispatch({type: 'selectChannel', channelId});
	}), []);

	// Los botones de la ventana (minimizar/maximizar/cerrar) los dibuja Windows ENCIMA del
	// contenido, arriba a la derecha. Su ancho depende de la escala de la pantalla, así que se
	// reserva ese espacio en las cabeceras: si no, tapan el botón de pantalla completa y compañía.
	useEffect(() => {
		const update = () => {
			// Cada botón mide 46px a 100%; son tres, y escalan con la resolución de Windows.
			const width = Math.round(46 * 3 * (window.devicePixelRatio || 1));
			document.documentElement.style.setProperty('--window-controls-width', `${width}px`);
		};
		update();
		window.addEventListener('resize', update);
		return () => window.removeEventListener('resize', update);
	}, []);

	// Atajos globales: se registran (y se vuelven a registrar) cuando cambian.
	// Lo que Windows no acepta se guarda en `hotkeyFailures` para avisarlo en Ajustes: si no,
	// el usuario aprieta la tecla, no pasa nada y parece que la app está rota.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		const bindings = Object.entries(state.settings.hotkeys ?? {}).map(([action, accelerator]) => ({action, accelerator}));
		void transport
			.setHotkeys(bindings)
			.then((failed) => {
				setHotkeyFailures(Array.isArray(failed) ? failed : []);
				if (Array.isArray(failed) && failed.length > 0) {
					console.warn('[pelacord] atajos que no se pudieron registrar (¿los usa otro programa?):', failed);
				}
			})
			.catch(() => setHotkeyFailures([]));
	}, [state.settings.hotkeys]);

	const sendMessage = useCallback(
		(content: string, attachments: Attachment[]) => {
			if (!content.trim() && attachments.length === 0) return;
			const channelId = state.activeChannelId;
			const message: Message = {
				id: uid(),
				channelId,
				authorId: state.me.id,
				authorName: state.me.name,
				authorColor: state.me.avatarColor,
				content,
				createdAt: Date.now(),
				attachments,
			};
			const record: MessageRecord = {message, updatedAt: message.createdAt};
			// Primero el log local (así el mensaje aparece al instante, aunque no haya red) y después
			// se reparte: malla (tiempo real) + Firestore (si está).
			ingestRecords([record]);
			broadcastRecord(record);
		},
		[state.activeChannelId, state.me.id, state.me.name, state.me.avatarColor, ingestRecords, broadcastRecord],
	);

	const updateProfile = useCallback((patch: Partial<Member>) => {
		// Si cambia alguna imagen del perfil, sube la versión: así los demás la vuelven a guardar
		// en disco (si no, seguirían mostrando la vieja cuando el otro esté desconectado).
		const assetKeys = ['avatarUrl', 'bannerUrl', 'customDeco', 'customParticle', 'decoImage', 'particleImage'];
		const touchesAssets = Object.keys(patch).some((key) => assetKeys.includes(key));
		const savedAt = Date.now();
		dispatch({type: 'updateProfile', patch: touchesAssets ? {...patch, profileVersion: savedAt, profileSavedAt: savedAt} : {...patch, profileSavedAt: savedAt}});
	}, []);
	const updateSettings = useCallback((patch: Partial<Settings>) => dispatch({type: 'updateSettings', patch}), []);
	const setCssVariable = useCallback((name: string, value: string) => dispatch({type: 'setCssVariable', name, value}), []);

	const editMessage = useCallback(
		(messageId: string, content: string) => {
			const current = messageLogRef.current[messageId];
			if (!current) return;
			const record: MessageRecord = {
				message: {...current.message, content, edited: true},
				updatedAt: Date.now(),
			};
			ingestRecords([record]);
			broadcastRecord(record);
		},
		[ingestRecords, broadcastRecord],
	);

	const removeMessage = useCallback(
		(messageId: string) => {
			// El borrado es una LÁPIDA (no se saca la fila): si no, un peer que todavía tuviera el
			// mensaje lo "reviviría" en la próxima reconciliación.
			const deleted = applyDelete(messageLogRef.current, messageId);
			if (deleted === messageLogRef.current) return;
			const record = deleted[messageId];
			ingestRecords([record]);
			broadcastRecord(record);
		},
		[ingestRecords, broadcastRecord],
	);

	const addChannel = useCallback((type: ChannelType, name: string) => {
		const clean = name.trim().slice(0, 60);
		if (!clean) return;
		const channel: Channel = {
			id: `ch-${Date.now().toString(36)}-${Math.floor(Math.random() * 46656).toString(36)}`,
			type,
			name: clean,
			category: type === 'text' ? TEXT_CATEGORY : VOICE_CATEGORY,
		};
		dispatch({type: 'addChannel', channel});
		if (isRemoteEnabled()) {
			void putChannel(channel).catch((error) => console.warn('[pelacord] no se pudo guardar el canal', error));
		}
	}, []);

	const removeChannel = useCallback((channelId: string) => {
		dispatch({type: 'deleteChannel', channelId});
		if (isRemoteEnabled()) {
			void removeRemoteChannel(channelId).catch((error) => console.warn('[pelacord] no se pudo borrar el canal', error));
		}
	}, []);

	/**
	 * Mueve a alguien a otro canal de voz (se usa al arrastrarlo en la barra lateral).
	 * Si soy yo, entro directo; si es otro, se le manda el comando y él decide entrar.
	 */
	const moveMember = useCallback((peerId: string, channelId: string) => {
		if (peerId === meRef.current.id) {
			dispatch({type: 'joinVoice', channelId});
			return;
		}
		getDesktopTransport()?.sendCommand(peerId, {kind: 'move', channelId});
	}, []);

	/** Comandos a otro peer: silenciar, ensordecer, desconectar. Los aplica el que los recibe. */
	const sendPeerCommand = useCallback(
		(peerId: string, payload: {kind: 'mute' | 'deafen' | 'disconnect'; on?: boolean}) => {
			if (peerId === meRef.current.id) {
				// A uno mismo se le aplica local, sin dar la vuelta por la malla (acá SÍ vale el
				// interruptor: uno puede activarse su propio micrófono).
				if (payload.kind === 'mute' && voiceRef.current.muted !== Boolean(payload.on)) {
					dispatch({type: 'toggleVoiceFlag', flag: 'muted'});
				} else if (payload.kind === 'deafen' && voiceRef.current.deafened !== Boolean(payload.on)) {
					dispatch({type: 'toggleVoiceFlag', flag: 'deafened'});
				} else if (payload.kind === 'disconnect') {
					dispatch({type: 'leaveVoice'});
				}
				return;
			}
			getDesktopTransport()?.sendCommand(peerId, payload);
		},
		[],
	);

	// ------------------------------------------------------------- soundboard ---
	const soundMessages = state.messages[SOUNDBOARD_CHANNEL];
	const sounds = useMemo(() => soundsFromMessages(soundMessages), [soundMessages]);
	const soundsRef = useRef(sounds);
	soundsRef.current = sounds;
	const membersRef = useRef(state.members);
	membersRef.current = state.members;
	const outputDeviceRef = useRef(state.settings.outputDeviceId);
	outputDeviceRef.current = state.settings.outputDeviceId;
	const voiceMembersRef = useRef(state.voiceMembers);
	voiceMembersRef.current = state.voiceMembers;

	// Cada PC baja los sonidos que le falten: así todos los tienen y se los pueden pasar entre sí.
	const onlineSig = state.members.filter((member) => member.presence !== 'offline').map((member) => member.id).join(',');
	useEffect(() => {
		if (sounds.length === 0) return;
		const timer = setTimeout(() => void prefetchSounds(soundsRef.current, membersRef.current), 3000);
		return () => clearTimeout(timer);
	}, [sounds, onlineSig]);

	const playSoundFor = useCallback((soundId: string, by: string) => {
		const sound = soundsRef.current.find((item) => item.id === soundId);
		if (!sound) return;
		void playSoundLocal(sound, {
			by,
			members: membersRef.current,
			sinkId: outputDeviceRef.current,
			muted: voiceRef.current.deafened,
		});
	}, []);

	/** A quién avisarle: los que están en mi canal de voz. */
	const soundboardTargets = useCallback((): string[] => {
		const channelId = voiceRef.current.channelId;
		if (!channelId) return [];
		return (voiceMembersRef.current[channelId] ?? []).map(({id}) => id).filter((id) => id !== meRef.current.id);
	}, []);

	const soundboardPlay = useCallback((soundId: string) => {
		const transport = getDesktopTransport();
		for (const peerId of soundboardTargets()) transport?.sendCommand(peerId, {kind: 'soundboard', action: 'play', soundId});
		playSoundFor(soundId, meRef.current.id);
	}, [playSoundFor, soundboardTargets]);

	const soundboardStop = useCallback(() => {
		const transport = getDesktopTransport();
		for (const peerId of soundboardTargets()) transport?.sendCommand(peerId, {kind: 'soundboard', action: 'stop'});
		stopSoundLocal();
	}, [soundboardTargets]);

	// Al salir de la llamada o ensordecerse, se corta lo que esté sonando.
	useEffect(() => {
		if (!state.voice.channelId || state.voice.deafened) stopSoundLocal();
	}, [state.voice.channelId, state.voice.deafened]);

	// Lo que tocan los demás.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onCommand(({from, payload}) => {
			const command = payload as {kind?: string; action?: string; soundId?: string} | null;
			if (command?.kind !== 'soundboard') return;
			const channelId = voiceRef.current.channelId;
			// Sólo cuenta lo que toca alguien de MI llamada.
			if (!channelId || !(voiceMembersRef.current[channelId] ?? []).some(({id}) => id === from)) return;
			if (command.action === 'stop') stopSoundLocal();
			else if (command.action === 'play' && command.soundId) playSoundFor(command.soundId, from);
		});
	}, [playSoundFor]);

	const addSound = useCallback(async (file: File, meta: SoundMeta): Promise<boolean> => {
		const transport = getDesktopTransport();
		if (!transport) return false;
		try {
			const endpoint = await transport.getFileEndpoint();
			if (!endpoint.port) return false;
			const name = file.name || 'sonido';
			const mime = file.type || 'audio/mpeg';
			// Se copia a la carpeta de la app (si se borra el original, el sonido sigue andando).
			const fileId = await transport.shareBuffer({name, mime, data: await file.arrayBuffer()});
			if (!fileId) return false;
			const attachment: Attachment = {
				id: fileId,
				name,
				size: file.size,
				mime,
				kind: 'file',
				url: `http://127.0.0.1:${endpoint.port}/file/${fileId}`,
				ownerId: meRef.current.id,
				ownerHost: endpoint.host,
				ownerPort: endpoint.port,
			};
			const message: Message = {
				id: uid(),
				channelId: SOUNDBOARD_CHANNEL,
				authorId: meRef.current.id,
				authorName: meRef.current.name,
				authorColor: meRef.current.avatarColor,
				content: soundContent(meta),
				createdAt: Date.now(),
				attachments: [attachment],
			};
			const record: MessageRecord = {message, updatedAt: message.createdAt};
			ingestRecords([record]);
			broadcastRecord(record);
			return true;
		} catch {
			return false;
		}
	}, [ingestRecords, broadcastRecord]);

	const updateSound = useCallback((soundId: string, meta: SoundMeta) => {
		const current = messageLogRef.current[soundId];
		if (!current || current.message.channelId !== SOUNDBOARD_CHANNEL) return;
		const record: MessageRecord = {message: {...current.message, content: soundContent(meta), edited: true}, updatedAt: Date.now()};
		ingestRecords([record]);
		broadcastRecord(record);
	}, [ingestRecords, broadcastRecord]);

	const removeSound = useCallback((soundId: string) => {
		const current = messageLogRef.current[soundId];
		if (!current || current.message.channelId !== SOUNDBOARD_CHANNEL) return;
		removeMessage(soundId);
	}, [removeMessage]);

	const jamParticipants = state.voice.channelId ? (state.voiceMembers[state.voice.channelId] ?? []) : [];
	const {
		musicState, musicPlayback, musicRetry, musicPlay, musicEnqueue, musicEnqueueMany, musicRemove, musicClearQueue,
		musicMove, musicSkip, musicJump, musicSeek, musicTogglePause,
	} = useMusicJam(state.me.id, state.voice, jamParticipants.map(({id}) => id), peersRef, voiceRef);
	const musicSetMuted = useCallback((musicMuted: boolean) => {
		dispatch({type: 'updateSettings', patch: {musicMuted}});
	}, []);
	const musicSetVolume = useCallback((musicVolume: number) => {
		dispatch({type: 'updateSettings', patch: {musicVolume}});
	}, []);

	// ---------- Pelaflix: salas (por la malla, nada de Firebase) ----------

	const [movieRooms, setMovieRooms] = useState<Record<string, MovieRoom>>({});
	const [myMovieRoom, setMyMovieRoom] = useState<MovieRoom | null>(null);
	const [joinedMovieRoomId, setJoinedMovieRoomId] = useState<string | null>(null);
	const myMovieRoomRef = useRef<MovieRoom | null>(null);
	myMovieRoomRef.current = myMovieRoom;
	const joinedMovieRoomRef = useRef<string | null>(null);
	joinedMovieRoomRef.current = joinedMovieRoomId;
	const movieRoomsRef = useRef<Record<string, MovieRoom>>({});
	movieRoomsRef.current = movieRooms;

	/** Manda mi sala a la malla (o avisa que ya no tengo). */
	const broadcastMovieRoom = useCallback((room: MovieRoom | null) => {
		getDesktopTransport()?.sendMovieRoom({room});
	}, []);

	/** Guarda una sala que llegó de la malla (o la borra si el host avisó que cerró). */
	const saveMovieRoom = useCallback((room: MovieRoom | null, from: string) => {
		setMovieRooms((rooms) => {
			if (!room) {
				if (!rooms[from]) return rooms;
				const next = {...rooms};
				delete next[from];
				return next;
			}
			const previous = rooms[room.id];
			// Si llega una versión más vieja, se ignora.
			if (previous && previous.updatedAt > room.updatedAt) return rooms;
			return {...rooms, [room.id]: room};
		});
	}, []);

	// Mi propia sala también vive en el mapa: la interfaz la trata igual que las demás. Al dejar de
	// compartir se saca, si no quedaba una "sala fantasma" en la lista conmigo adentro.
	useEffect(() => {
		setMovieRooms((rooms) => {
			if (myMovieRoom) return {...rooms, [myMovieRoom.id]: myMovieRoom};
			const mine = meRef.current.id;
			if (!rooms[mine]) return rooms;
			const next = {...rooms};
			delete next[mine];
			return next;
		});
	}, [myMovieRoom]);

	// Se escucha lo que difunden los hosts.
	useEffect(() => {
		const transport = getDesktopTransport();
		if (!transport) return;
		return transport.onMovieRoom(({from, payload}) => {
			const incoming = payload as {room?: MovieRoom | null} | null;
			const room = incoming?.room ?? null;
			// La sala tiene que ser de quien la manda: si no, se ignora.
			if (room && room.hostId !== from) return;
			saveMovieRoom(room, from);
		});
	}, [saveMovieRoom]);

	// El host reafirma su sala cada 4 s: así el que entra tarde la ve sin pedir nada.
	useEffect(() => {
		if (!myMovieRoom) return;
		const timer = setInterval(() => {
			const room = myMovieRoomRef.current;
			if (room) broadcastMovieRoom(room);
		}, 4000);
		return () => clearInterval(timer);
	}, [myMovieRoom, broadcastMovieRoom]);

	// Las salas de gente que se fue se limpian solas.
	useEffect(() => {
		const timer = setInterval(() => {
			const now = Date.now();
			setMovieRooms((rooms) => {
				let changed = false;
				const next: Record<string, MovieRoom> = {};
				for (const [id, room] of Object.entries(rooms)) {
					if (id !== meRef.current.id && isStale(room, now)) {
						changed = true;
						continue;
					}
					next[id] = room;
				}
				return changed ? next : rooms;
			});
		}, 8000);
		return () => clearInterval(timer);
	}, []);

	/**
	 * Abrir una película o serie.
	 *
	 * Si ya estoy compartiendo una sala, cambia la película de ESA sala (mis invitados siguen).
	 * Si no, me crea mi propia sala (la "Sala N" que van a ver los demás).
	 */
	const movieOpen = useCallback(
		(media: MovieMedia) => {
			const now = Date.now();
			const mine = myMovieRoomRef.current;
			const room: MovieRoom = mine
				? applyMovieCommand(mine, {kind: 'open', media}, now)
				: {
						id: meRef.current.id,
						hostId: meRef.current.id,
						hostName: meRef.current.name,
						media,
						positionMs: 0,
						paused: true,
						startedAt: now,
						createdAt: now,
						updatedAt: now,
					};
			setMyMovieRoom(room);
			setJoinedMovieRoomId(room.id);
			broadcastMovieRoom(room);
		},
		[broadcastMovieRoom],
	);

	/** Entrar a una sala (la mía o la de otro). Dejo de compartir si tenía otra. */
	const movieJoin = useCallback(
		(roomId: string) => {
			const mine = myMovieRoomRef.current;
			if (mine && mine.id !== roomId) {
				broadcastMovieRoom(null);
				setMyMovieRoom(null);
			}
			setJoinedMovieRoomId(roomId);
		},
		[broadcastMovieRoom],
	);

	/** Salir: si soy el host, se cierra la sala para todos. */
	const movieLeave = useCallback(() => {
		if (myMovieRoomRef.current) {
			broadcastMovieRoom(null);
			setMyMovieRoom(null);
		}
		setJoinedMovieRoomId(null);
	}, [broadcastMovieRoom]);

	/** Una orden a mi sala: la aplico yo si soy el host; si no, se la mando al host. */
	const movieCommand = useCallback(
		(command: MovieRoomCommand) => {
			const roomId = joinedMovieRoomRef.current;
			if (!roomId) return;
			const room = movieRoomsRef.current[roomId];
			if (!room) return;
			if (room.hostId === meRef.current.id) {
				const next = applyMovieCommand(room, command);
				setMyMovieRoom(next);
				broadcastMovieRoom(next);
				return;
			}
			getDesktopTransport()?.sendCommand(room.hostId, {kind: 'movie', movieCommand: command});
		},
		[broadcastMovieRoom],
	);

	/** El host informa por dónde va su video para que los demás corrijan el desvío. */
	const movieHostSync = useCallback(
		(positionMs: number, paused: boolean) => {
			const mine = myMovieRoomRef.current;
			if (!mine) return;
			const next = hostSync(mine, positionMs, paused);
			setMyMovieRoom(next);
			broadcastMovieRoom(next);
		},
		[broadcastMovieRoom],
	);

	/** Las salas ordenadas (así a todos les toca el mismo número). */
	const movieRoomsList = useMemo(() => sortRooms(Object.values(movieRooms)), [movieRooms]);
	/** En qué sala estoy mirando (la mía o la de otro). */
	const myJoinedMovieRoom = joinedMovieRoomId ? (movieRooms[joinedMovieRoomId] ?? null) : null;
	/** Quiénes están mirando esa sala (sale de la presencia, que ya se comparte). */
	const movieRoomViewers = useCallback(
		(roomId: string) => Object.values(peersRef.current).filter((peer) => peer.movieRoomId === roomId),
		[],
	);

	// Volumen guardado de la música: se aplica a MI reproductor (cada uno escucha localmente).
	useEffect(() => {
		const volume = state.settings.musicVolume ?? 0.8;
		// Curva cuadrada: al oído el slider queda parejo en todo el recorrido. Con la lineal se
		// siente que abajo sigue fuerte y que arriba no termina de subir.
		const curva = volume * volume;
		setMusicOutput(curva, Boolean(state.settings.musicMuted), state.settings.outputDeviceId);
	}, [state.settings.musicVolume, state.settings.musicMuted, state.settings.outputDeviceId]);

	/** Hay una Jam con algo: es lo que hace que aparezca todo lo de m�sica (si no, queda dormida). */
	const musicActive = Boolean(musicState.track || musicState.queue.length > 0);

	const value = useMemo<StoreContextValue>(
		() => ({
			state,
			dispatch,
			sendMessage,
			editMessage,
			removeMessage,
			updateProfile,
			updateSettings,
			setCssVariable,
			addChannel,
			removeChannel,
			moveMember,
			sendPeerCommand,
			sounds,
			addSound,
			updateSound,
			removeSound,
			soundboardPlay,
			soundboardStop,
			hotkeyFailures,
			musicState,
			musicActive,
			musicPlayback,
			musicRetry,
			musicPlay,
			musicEnqueue,
			musicEnqueueMany,
			musicRemove,
			musicClearQueue,
			musicMove,
			musicSkip,
			musicJump,
			musicSeek,
			musicTogglePause,
			musicSetMuted,
			musicSetVolume,
			movieRoomsList,
			myMovieRoom,
			myJoinedMovieRoom,
			movieOpen,
			movieJoin,
			movieLeave,
			movieCommand,
			movieHostSync,
			movieRoomViewers,
		}),
		[
			state,
			sendMessage,
			editMessage,
			removeMessage,
			updateProfile,
			updateSettings,
			setCssVariable,
			addChannel,
			removeChannel,
			moveMember,
			sendPeerCommand,
			sounds,
			addSound,
			updateSound,
			removeSound,
			soundboardPlay,
			soundboardStop,
			hotkeyFailures,
			musicState,
			musicActive,
			musicPlayback,
			musicRetry,
			musicPlay,
			musicEnqueue,
			musicEnqueueMany,
			musicRemove,
			musicClearQueue,
			musicMove,
			musicSkip,
			musicJump,
			musicSeek,
			musicTogglePause,
			musicSetMuted,
			musicSetVolume,
			movieRoomsList,
			myMovieRoom,
			myJoinedMovieRoom,
			movieOpen,
			movieJoin,
			movieLeave,
			movieCommand,
			movieHostSync,
			movieRoomViewers,
		],
	);

	return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreContextValue {
	const context = useContext(StoreContext);
	if (!context) throw new Error('useStore must be used within a StoreProvider');
	return context;
}

export function resolveMember(state: AppState, id: string): Member {
	if (state.me.id === id) return state.me;
	return state.members.find((m) => m.id === id) ?? state.me;
}
