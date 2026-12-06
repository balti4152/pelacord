// Preload: exposes the desktop transport bridge to the renderer.
const {contextBridge, ipcRenderer, webUtils} = require('electron');

contextBridge.exposeInMainWorld('pelacordTransport', {
	isDesktop: true,
	hello: (identity) => ipcRenderer.send('pelacord:hello', identity),
	publishPresence: (payload) => ipcRenderer.send('pelacord:presence', payload),
	sendSignal: (to, payload) => ipcRenderer.send('pelacord:signal', {to, payload}),
	/** Comando para un peer puntual (moverlo de canal de voz, etc.). */
	sendCommand: (to, payload) => ipcRenderer.send('pelacord:command', {to, payload}),
	sendMusic: (payload) => ipcRenderer.send('pelacord:music', payload),
	/** Pelaflix: difunde el estado de mi sala (película, minuto, pausa). */
	sendMovieRoom: (payload) => ipcRenderer.send('pelacord:movie-room', payload),
	/** Mundo 3D: estado del jugador, gestos y jugadas de los juegos de mesa. */
	sendWorld: (payload, to) => ipcRenderer.send('pelacord:world', {to, payload}),
	onWorld: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:world', handler);
		return () => ipcRenderer.removeListener('pelacord:world', handler);
	},
	onMovieRoom: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:movie-room', handler);
		return () => ipcRenderer.removeListener('pelacord:movie-room', handler);
	},
	onMusic: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:music', handler);
		return () => ipcRenderer.removeListener('pelacord:music', handler);
	},
	sendMessages: (payload, to) => ipcRenderer.send('pelacord:messages', {to, payload}),
	onMessages: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:messages', handler);
		return () => ipcRenderer.removeListener('pelacord:messages', handler);
	},
	onCommand: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:command', handler);
		return () => ipcRenderer.removeListener('pelacord:command', handler);
	},
	onPresence: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:presence', handler);
		return () => ipcRenderer.removeListener('pelacord:presence', handler);
	},
	onSignal: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:signal', handler);
		return () => ipcRenderer.removeListener('pelacord:signal', handler);
	},
	onPeerLeft: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:peer-left', handler);
		return () => ipcRenderer.removeListener('pelacord:peer-left', handler);
	},
	getNetworkInfo: () => ipcRenderer.invoke('pelacord:network-info'),
	setNetworkPeers: (value) => ipcRenderer.invoke('pelacord:set-network-peers', value),
	setServer: (value) => ipcRenderer.invoke('pelacord:set-server', value),
	/** Cuentas: la sesión actual, crear cuenta, entrar y salir. */
	getAccount: () => ipcRenderer.invoke('pelacord:account'),
	registerAccount: (value) => ipcRenderer.invoke('pelacord:account-register', value),
	loginAccount: (value) => ipcRenderer.invoke('pelacord:account-login', value),
	logoutAccount: () => ipcRenderer.invoke('pelacord:account-logout'),
	accountIds: () => ipcRenderer.invoke('pelacord:account-ids'),
	getIceServers: () => ipcRenderer.invoke('pelacord:ice-servers'),
	getNetworks: () => ipcRenderer.invoke('pelacord:networks'),
	/** Sube al servidor las imágenes del perfil guardadas en esta PC: {avatar?: url, banner?: url, ...}. */
	syncProfileAssets: () => ipcRenderer.invoke('pelacord:sync-profile-assets'),
	getPeers: () => ipcRenderer.invoke('pelacord:peers'),
	getDesktopSources: () => ipcRenderer.invoke('pelacord:desktop-sources'),
	selectSource: (id) => ipcRenderer.invoke('pelacord:select-source', id),
	getFileEndpoint: () => ipcRenderer.invoke('pelacord:file-endpoint'),
	/** Preview de un link (título, descripción, imagen). */
	getLinkPreview: (url) => ipcRenderer.invoke('pelacord:link-preview', url),
	/** Música: versión de yt-dlp, búsqueda y URL de audio para streamear. */
	getYtDlpVersion: () => ipcRenderer.invoke('pelacord:ytdlp-version'),
	searchYouTube: (query, limit) => ipcRenderer.invoke('pelacord:yt-search', query, limit),
	searchYouTubeBatch: (queries) => ipcRenderer.invoke('pelacord:yt-search-batch', queries),
	/** Spotify: iniciar sesión, playlists y canciones. */
	spotifyLogin: () => ipcRenderer.invoke('pelacord:spotify-login'),
	spotifyStatus: () => ipcRenderer.invoke('pelacord:spotify-status'),
	spotifyPlaylists: () => ipcRenderer.invoke('pelacord:spotify-playlists'),
	spotifyTracks: (playlistId) => ipcRenderer.invoke('pelacord:spotify-tracks', playlistId),
	/** Playlists de otra cuenta: se leen del embed público (Spotify no las entrega por API). */
	spotifyPublicTracks: (playlistId) => ipcRenderer.invoke('pelacord:spotify-public-playlist', playlistId),
	/** Playlists destacadas para el buscador. */
	spotifyDiscover: () => ipcRenderer.invoke('pelacord:spotify-discover'),
	/** Películas: catálogo de TMDB (filas, búsqueda y detalle). */
	tmdbRows: () => ipcRenderer.invoke('pelacord:tmdb-rows'),
	tmdbSearch: (query) => ipcRenderer.invoke('pelacord:tmdb-search', query),
	// OJO: hay que pasar el tipo. Sin él, el detalle de una SERIE se pedía como película (otro id).
	tmdbMovie: (id, mediaType) => ipcRenderer.invoke('pelacord:tmdb-movie', id, mediaType),
	/** Películas: destraba o traba la barra de subtítulos del reproductor. */
	movieSubtitles: (viewId, enable) => ipcRenderer.invoke('pelacord:movie-subtitles', viewId, enable),
	movieMediaSource: (viewId) => ipcRenderer.invoke('pelacord:movie-media-source', viewId),
	spotifyLogout: () => ipcRenderer.invoke('pelacord:spotify-logout'),
	getAudioUrl: (target) => ipcRenderer.invoke('pelacord:yt-audio-url', target),
	prefetchAudio: (target) => ipcRenderer.send('pelacord:yt-prefetch', target),
	shareFile: (payload) => ipcRenderer.invoke('pelacord:share-file', payload),
	shareBuffer: (payload) => ipcRenderer.invoke('pelacord:share-buffer', payload),
	hasSharedFile: (id) => ipcRenderer.invoke('pelacord:has-shared-file', id),
	cacheSharedFile: (payload) => ipcRenderer.invoke('pelacord:cache-shared-file', payload),
	youtubeSound: (url) => ipcRenderer.invoke('pelacord:youtube-sound', url),
	shareAvatar: (payload) => ipcRenderer.invoke('pelacord:share-avatar', payload),
	shareProfileAsset: (payload) => ipcRenderer.invoke('pelacord:share-profile-asset', payload),
	cacheMedia: (payload) => ipcRenderer.invoke('pelacord:cache-media', payload),
	openPath: (target) => ipcRenderer.invoke('pelacord:open-path', target),
	downloadFile: (payload) => ipcRenderer.invoke('pelacord:download-file', payload),
	cancelDownload: (id) => ipcRenderer.invoke('pelacord:cancel-download', id),
	onDownloadProgress: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:download-progress', handler);
		return () => ipcRenderer.removeListener('pelacord:download-progress', handler);
	},
	getPathForFile: (file) => webUtils.getPathForFile(file),
	notify: (payload) => ipcRenderer.send('pelacord:notify', payload),
	cacheAvatar: (payload) => ipcRenderer.invoke('pelacord:cache-avatar', payload),
	getLoginItem: () => ipcRenderer.invoke('pelacord:get-login-item'),
	setLoginItem: (enabled) => ipcRenderer.invoke('pelacord:set-login-item', enabled),
	setHotkeys: (bindings) => ipcRenderer.invoke('pelacord:set-hotkeys', bindings),
	setRecordingHotkey: (recording) => ipcRenderer.send('pelacord:recording-hotkey', recording),
	onHotkey: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:hotkey', handler);
		return () => ipcRenderer.removeListener('pelacord:hotkey', handler);
	},
	setBadge: (payload) => ipcRenderer.send('pelacord:badge', payload),
	setTitleBar: (payload) => ipcRenderer.send('pelacord:set-titlebar', payload),
	/** Botones propios de la ventana: 'minimize' | 'maximize' | 'close'. */
	windowControl: (action) => ipcRenderer.send('pelacord:window-control', action),
	isMaximized: () => ipcRenderer.invoke('pelacord:window-maximized'),
	onWindowState: (callback) => {
		const handler = (_event, state) => callback(state);
		ipcRenderer.on('pelacord:window-state', handler);
		return () => ipcRenderer.removeListener('pelacord:window-state', handler);
	},
	onNotificationClick: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:notification-click', handler);
		return () => ipcRenderer.removeListener('pelacord:notification-click', handler);
	},
	checkUpdate: () => ipcRenderer.invoke('pelacord:check-update'),
	installUpdate: () => ipcRenderer.invoke('pelacord:install-update'),
	onUpdateStatus: (callback) => {
		const handler = (_event, message) => callback(message);
		ipcRenderer.on('pelacord:update-status', handler);
		return () => ipcRenderer.removeListener('pelacord:update-status', handler);
	},
});
