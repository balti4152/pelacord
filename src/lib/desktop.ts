import type {AvatarCrop, VoiceParticipant} from '@/types';

export const presenceSession = Date.now();

export function voiceSessionId(joinedAt: number | null): string | undefined {
	return joinedAt === null ? undefined : `${presenceSession}:${joinedAt}`;
}

export interface NetworkAddress {
	address: string;
	netmask: string;
	family: 'IPv4' | 'IPv6';
}

export interface Account {
	id: string;
	email: string;
	username: string;
	color: string;
}

export type AccountResult = {ok: true; account: Account} | {ok: false; error: string};

export interface NetworkInfo {
	addresses: string[];
	manual: string;
	connected: number;
	server?: {url: string; hasKey: boolean; connected: boolean; error: string};
}

/** Presence payload a peer publishes over the mesh (servidor central o red local). */
export interface PeerPresence {
	id: string;
	name: string;
	color: string;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	bannerUrl?: string;
	bannerColor?: string;
	effect?: string;
	decoration?: string;
	decorationColor?: string;
	profileEffect?: string;
	profileEffectColor?: string;
	customParticle?: string;
	customDeco?: string;
	particleSize?: number;
	particleCount?: number;
	decoSize?: number;
	decoImage?: string;
	particleImage?: string;
	particleDirection?: string;
	particleOriginal?: boolean;
	particleSpeed?: number;
	particleLife?: number;
	/** Sube cuando el usuario cambia algo de su perfil (para refrescar las imágenes guardadas). */
	profileVersion?: number;
	/**
	 * Número de orden de esta presencia (lo sube el que la manda).
	 *
	 * La malla puede entregar una presencia VIEJA después de una nueva (el mensaje puede venir
	 * directo o reenviado por un tercero, por caminos distintos). Sin este número, el peer
	 * "desaparecía" un instante y la llamada entraba en un bucle de desconectar/conectar.
	 */
	seq?: number;
	session?: number;
	voiceSession?: string;
	/** En qué sala de Pelaflix está mirando (null = ninguna). */
	movieRoomId?: string | null;
	channelId: string | null;
	muted: boolean;
	deafened: boolean;
	sharing: boolean;
	bio?: string;
	status?: string;
	fileHost?: string;
	filePort?: number;
}

export interface PeerMessage<T> {
	from: string;
	payload: T;
}

interface DesktopTransport {
	isDesktop: true;
	hello(identity: {id: string; name: string}): void;
	publishPresence(payload: PeerPresence): void;
	sendSignal(to: string, payload: unknown): void;
	/** Comando para un peer puntual (por ejemplo: moverlo a otro canal de voz). */
	sendCommand(to: string, payload: unknown): void;
	/** La Jam: el host difunde el estado de la m�sica por la malla. */
	sendMusic(payload: unknown): void;
	onMusic(callback: (message: PeerMessage<unknown>) => void): () => void;
	/** Pelaflix: el host de cada sala difunde su estado (película, minuto, pausa) por la malla. */
	/** Mundo 3D: estado del jugador, gestos y juegos (difundido o a un peer con `to`). */
	sendWorld?(payload: unknown, to?: string): void;
	onWorld?(callback: (message: PeerMessage<unknown>) => void): () => void;
	sendMovieRoom(payload: unknown): void;
	onMovieRoom(callback: (message: PeerMessage<unknown>) => void): () => void;
	/** El log de mensajes: reconciliación del historial por la malla (con destinatario o difundido). */
	sendMessages(payload: unknown, to?: string): void;
	onMessages(callback: (message: PeerMessage<unknown>) => void): () => void;
	onCommand(callback: (message: PeerMessage<unknown>) => void): () => void;
	onPresence(callback: (message: PeerMessage<PeerPresence>) => void): () => void;
	onSignal(callback: (message: PeerMessage<unknown>) => void): () => void;
	onPeerLeft(callback: (message: {id: string}) => void): () => void;
	getPeers(): Promise<string[]>;
	getNetworkInfo(): Promise<NetworkInfo>;
	setNetworkPeers(value: string): Promise<{ok: boolean; error?: string}>;
	/** Servidor central: dirección y clave del grupo (la clave vacía deja la que estaba). */
	setServer(value: {url: string; key?: string}): Promise<{ok: boolean; error?: string}>;
	getAccount?(): Promise<{account: Account | null; hasKey: boolean}>;
	registerAccount?(value: {invite?: string; email: string; username: string; password: string; id?: string; color?: string}): Promise<AccountResult>;
	loginAccount?(value: {login: string; password: string}): Promise<AccountResult>;
	/** Ids de las cuentas que existen (null si el servidor no respondió). */
	accountIds?(): Promise<string[] | null>;
	logoutAccount?(): Promise<{ok: boolean}>;
	/** STUN/TURN para la voz y el video (credenciales temporales del servidor). */
	getIceServers?(): Promise<RTCIceServer[]>;
	/** Direcciones de mis placas de red, separando las virtuales (ZeroTier, Hamachi, VPN). */
	getNetworks?(): Promise<{real: NetworkAddress[]; virtual: NetworkAddress[]}>;
	getDesktopSources(): Promise<DesktopSource[]>;
	selectSource(id: string): Promise<boolean>;
	getFileEndpoint(): Promise<{host: string; port: number}>;
	/** Preview de un link (título, descripción, imagen). Se baja desde el proceso principal. */
	getLinkPreview(url: string): Promise<LinkPreviewData | null>;
	/** Música: versión de yt-dlp instalada (para mostrarla en Ajustes). */
	getYtDlpVersion(): Promise<string | null>;
	/** Música: busca en YouTube (título, duración, miniatura, autor). */
	searchYouTube(query: string, limit?: number): Promise<TrackResult[]>;
	/** Música: resuelve varias búsquedas de YouTube de una sola vez (para playlists enteras). */
	searchYouTubeBatch(queries: string[]): Promise<Array<TrackResult | null>>;
	/** Spotify: iniciar sesión (abre el navegador) y ver las playlists del usuario. */
	spotifyLogin(): Promise<{ok: boolean; error?: string}>;
	spotifyStatus(): Promise<SpotifyStatus>;
	spotifyPlaylists(): Promise<{ok: boolean; error?: string; playlists: SpotifyPlaylist[]}>;
	spotifyTracks(playlistId: string): Promise<{ok: boolean; error?: string; tracks: SpotifyTrack[]}>;
	/** Playlists de otra cuenta: se leen del embed público, porque la API no las entrega. */
	spotifyPublicTracks(playlistId: string): Promise<{ok: boolean; error?: string; tracks: SpotifyTrack[]}>;
	/** Playlists destacadas para el buscador (se arman con búsquedas reales). */
	spotifyDiscover(): Promise<{ok: boolean; error?: string; playlists: SpotifyPlaylist[]}>;
	/** Películas: catálogo de TMDB. */
	tmdbRows(): Promise<{ok: boolean; rows: TmdbRow[]; hero: TmdbMovie | null}>;
	tmdbSearch(query: string): Promise<{ok: boolean; movies: TmdbMovie[]}>;
	tmdbMovie(id: number, mediaType?: 'movie' | 'tv'): Promise<{ok: boolean; movie: TmdbMovie | null}>;
	/** Películas: destraba o traba la barra de subtítulos del reproductor (los elige cada uno). */
	movieSubtitles(viewId: number, enable: boolean): Promise<{ok: boolean; error?: string}>;
	/** Id para capturar el video del reproductor como stream (la peli en la tele del mundo 3D). */
	movieMediaSource?(viewId: number): Promise<string | null>;
	spotifyLogout(): Promise<boolean>;
	/** Música: URL directa del audio, para streamear sin descargar. */
	getAudioUrl(target: string): Promise<string | null>;
	/** Música: resuelve el audio de un tema por adelantado (el próximo de la cola). */
	prefetchAudio?(target: string): void;
	shareFile(payload: {filePath: string; name: string; mime: string; size: number}): Promise<string | null>;
	shareBuffer(payload: {name: string; mime: string; data: ArrayBuffer}): Promise<string | null>;
	/** Soundboard: si ya tengo guardado ese archivo compartido. */
	hasSharedFile?(id: string): Promise<boolean>;
	/** Soundboard: guarda una copia de un archivo de otro (con el mismo id) y lo sirve a los demás. */
	cacheSharedFile?(payload: {id: string; name: string; mime: string; data: ArrayBuffer}): Promise<boolean>;
	/** Soundboard: baja el audio de un link de YouTube (para recortarlo y subirlo). */
	youtubeSound?(url: string): Promise<{ok: true; name: string; mime: string; data: Uint8Array} | {ok: false; error: string}>;
	/** Guarda un asset del perfil (avatar o banner, incluido GIF animado) y lo sirve por P2P. */
	shareProfileAsset(payload: {
		kind: 'avatar' | 'banner' | 'particle' | 'deco';
		name: string;
		mime: string;
		data: ArrayBuffer;
	}): Promise<boolean | {ok: true; url: string}>;
	/** Sube al servidor las imágenes del perfil que ya estaban en esta PC. */
	syncProfileAssets?(): Promise<Partial<Record<'avatar' | 'banner' | 'particle' | 'deco', string>>>;
	cacheMedia(payload: {url: string; name: string}): Promise<{ok: boolean; name?: string; error?: string}>;
	openPath(target: string): Promise<void>;
	downloadFile(payload: {id: string; attachmentId: string; url: string; name: string; size?: number}): Promise<{ok: boolean; path?: string; error?: string; cancelled?: boolean; resumable?: boolean}>;
	cancelDownload(id: string): Promise<boolean>;
	onDownloadProgress(callback: (message: {id: string; name: string; received?: number; total?: number; speed?: number; done?: boolean; cancelled?: boolean; resumable?: boolean; path?: string; error?: string}) => void): () => void;
	getPathForFile(file: File): string;
	/** Notificación nativa de Windows (toast). */
	notify(payload: {title: string; body: string; channelId?: string; silent?: boolean; iconUrl?: string; iconDataUrl?: string}): void;
	/** Guarda una imagen de perfil de un peer en disco y devuelve la URL local (para verla offline). */
	cacheAvatar(payload: {peerId: string; url: string; kind?: 'avatar' | 'banner' | 'deco' | 'particle'}): Promise<string | null>;
	/** Arranque automático con Windows (abierto en la bandeja). */
	getLoginItem(): Promise<boolean>;
	setLoginItem(enabled: boolean): Promise<boolean>;
	/** Registra los atajos globales; devuelve los que no se pudieron usar. */
	setHotkeys(bindings: Array<{action: string; accelerator: string}>): Promise<Array<{action: string; accelerator: string}>>;
	setRecordingHotkey(recording: boolean): void;
	/** Avisa cuando el usuario aprieta un atajo global. */
	onHotkey(callback: (message: {action: string}) => void): () => void;
	/** Globito sobre el ícono de la barra de tareas (dataUrl vacío = sacarlo). */
	setBadge(payload: {dataUrl?: string; description?: string}): void;
	/** Colores de la barra de título (para que siga el tema). */
	setTitleBar(payload: {color: string; symbolColor: string}): void;
	windowControl?(action: 'minimize' | 'maximize' | 'close'): void;
	isMaximized?(): Promise<boolean>;
	onWindowState?(callback: (state: {maximized: boolean}) => void): () => void;
	onNotificationClick(callback: (message: {channelId?: string}) => void): () => void;
	checkUpdate(): Promise<{ok: boolean; error?: string}>;
	installUpdate(): Promise<boolean>;
	onUpdateStatus(callback: (status: {state: string; percent?: number; version?: string; error?: string}) => void): () => void;
}

/** Un tema de música (viene de la búsqueda de YouTube o de una playlist de Spotify). */
export interface TrackResult {
	id: string;
	title: string;
	/** Segundos. 0 si no se sabe. */
	duration: number;
	thumbnail: string;
	author: string;
	/** Link del video (para volver a sacarle el audio cuando haga falta). */
	url: string;
}

/** Una playlist del usuario de Spotify (sólo los datos: el audio después sale de YouTube). */
export interface SpotifyPlaylist {
	id: string;
	name: string;
	owner: string;
	/** Cuántas canciones tiene. */
	tracks: number;
	/** Si Spotify deja leer sus canciones (las de otras personas: sólo llega la metadata). */
	readable: boolean;
	image: string;
	url: string;
}

/** Una canción de una playlist de Spotify. */
export interface SpotifyTrack {
	title: string;
	artists: string;
	/** Segundos. 0 si no se sabe. */
	duration: number;
	/** Portada del álbum. */
	image: string;
}

export interface SpotifyStatus {
	connected: boolean;
	name?: string;
	image?: string;
	/** La dirección de vuelta que tiene que estar registrada en el panel de Spotify. */
	redirectUri?: string;
	/** Cuando la cuenta no está habilitada para la app (u otro problema al pedir el perfil). */
	error?: string;
	/** true = la cuenta no está habilitada como usuario de la app: no tiene sentido pedir playlists. */
	blocked?: boolean;
}

/** Una película o serie del catálogo de TMDB (las imágenes ya vienen resueltas). */
export interface TmdbMovie {
	id: number;
	/** 'movie' o 'tv': sirve para el detalle y para el reproductor. */
	mediaType: 'movie' | 'tv';
	title: string;
	overview: string;
	poster: string;
	backdrop: string;
	year: string;
	rating: number;
	/** Cuántos votos tiene (se usa para dejar afuera lo que no conoce nadie). */
	votes: number;
	popularity: number;
	runtime: number;
	genres: string[];
}

/** Una fila del catálogo ("Tendencias", "Populares", …). */
export interface TmdbRow {
	title: string;
	movies: TmdbMovie[];
}

/** Lo que devuelve el preview de un link. */export interface LinkPreviewData {
	url: string;
	title: string;
	description: string;
	image: string;
	siteName: string;
}

export interface DesktopSource {
	id: string;
	name: string;
	thumbnail: string;
	appIcon: string;
	kind: 'screen' | 'window';
}

declare global {
	interface Window {
		pelacordTransport?: DesktopTransport;
	}
}

export function getDesktopTransport(): DesktopTransport | null {
	if (typeof window === 'undefined') return null;
	return window.pelacordTransport ?? null;
}

export function isDesktop(): boolean {
	return getDesktopTransport() !== null;
}

/** Turns a peer presence payload into a VoiceParticipant entry. */
export function peerToParticipant(presence: PeerPresence): VoiceParticipant {
	return {
		id: presence.id,
		voiceSession: presence.voiceSession,
		name: presence.name,
		color: presence.color,
		avatarUrl: presence.avatarUrl,
		avatarCrop: presence.avatarCrop,
		decoration: presence.decoration,
		decorationColor: presence.decorationColor,
		customDeco: presence.customDeco,
		decoImage: presence.decoImage,
		decoSize: presence.decoSize,
		original: presence.particleOriginal,
		muted: presence.muted,
		deafened: presence.deafened,
		sharing: presence.sharing,
	};
}

/** La URL del servidor si la imagen del perfil se subió (si no, queda por P2P como antes). */
export function cloudAssetUrl(result: boolean | {ok: true; url: string} | null | undefined): string | null {
	return result && typeof result === 'object' && typeof result.url === 'string' ? result.url : null;
}
