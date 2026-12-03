import {type ChangeEvent, type CSSProperties, useEffect, useState} from 'react';
import {Code2, IdCard, Keyboard, type LucideIcon, Mic, Palette, Server, Sparkles, UserRound} from 'lucide-react';
import {AvatarEditor} from '@/components/AvatarEditor';
import {CosmeticsTab} from '@/components/CosmeticsTab';
import {Avatar, ColorAvatar, Icon} from '@/components/primitives';
import {useLocalStream, useMediaDevices, useOutputVolume} from '@/components/RemoteMedia';
import {type Account, getDesktopTransport, type NetworkInfo, cloudAssetUrl} from '@/lib/desktop';
import {forgetAccount} from '@/lib/identity';
import {THEME_LIST, themeDef} from '@/lib/themes';
import {BACKGROUND_KINDS, DEFAULT_BACKGROUND, type BackgroundSettings} from '@/lib/backgrounds';
import {fileToDataUrl} from '@/lib/image';
import {playSound, setOutputVolume} from '@/lib/sounds';
import {checkUpdates, installUpdate, useUpdater} from '@/lib/updater';
import {APP_VERSION, formatBuildFull} from '@/lib/build';
import {DEFAULT_HOTKEYS, HOTKEYS, type HotkeyAction, eventToAccelerator, formatAccelerator} from '@/lib/hotkeys';
import {useStore} from '@/state/store';
import type {AvatarCrop, Member, Presence, ProfileEffect, ThemeName} from '@/types';

const EDITABLE_VARS = [
	'--brand-primary',
	'--brand-secondary',
	'--brand-primary-light',
	'--background-primary',
	'--background-secondary',
	'--background-secondary-lighter',
	'--background-secondary-alt',
	'--background-tertiary',
	'--background-header-primary',
	'--background-channel-header',
	'--text-primary',
	'--text-secondary',
	'--text-tertiary',
	'--text-link',
	'--markup-mention-text',
	'--markup-mention-fill',
	'--status-online',
	'--status-idle',
	'--status-dnd',
];

const BANNER_PRESETS = [
	'linear-gradient(135deg, hsl(242, 70%, 55%), hsl(278, 85%, 60%))',
	'linear-gradient(135deg, hsl(198, 92%, 55%), hsl(152, 72%, 45%))',
	'linear-gradient(135deg, hsl(340, 82%, 58%), hsl(20, 90%, 55%))',
	'linear-gradient(135deg, hsl(0, 0%, 20%), hsl(0, 0%, 40%))',
];

const PROFILE_EFFECTS: Array<{id: ProfileEffect; label: string}> = [
	{id: 'none', label: 'Ninguno'},
	{id: 'glow', label: 'Glow'},
	{id: 'neon', label: 'Neón'},
	{id: 'fire', label: 'Fuego'},
	{id: 'aurora', label: 'Aurora'},
	{id: 'sparkle', label: 'Destellos'},
];


const PRESENCES: Presence[] = ['online', 'idle', 'dnd', 'offline'];

const PRESENCE_LABELS: Record<Presence, string> = {
	online: 'En línea',
	idle: 'Ausente',
	dnd: 'No molestar',
	offline: 'Desconectado',
};

const BANNER_MAX = 640;
/** Tamaño del avatar estático que se guarda (entra cómodo en el mensaje de presencia). */
const AVATAR_SOURCE = 256;


type SettingsTabId = 'account' | 'profile' | 'cosmetics' | 'appearance' | 'voice' | 'network' | 'hotkeys' | 'customcss';

/** Las secciones de Ajustes, agrupadas y con su ícono. */
const SETTINGS_GROUPS: Array<{label: string; items: Array<{id: SettingsTabId; label: string; icon: LucideIcon}>}> = [
	{
		label: 'Usuario',
		items: [
			{id: 'account', label: 'Mi cuenta', icon: UserRound},
			{id: 'profile', label: 'Perfil', icon: IdCard},
			{id: 'cosmetics', label: 'Cosméticos', icon: Sparkles},
		],
	},
	{
		label: 'App',
		items: [
			{id: 'appearance', label: 'Apariencia', icon: Palette},
			{id: 'voice', label: 'Voz y audio', icon: Mic},
			{id: 'hotkeys', label: 'Atajos', icon: Keyboard},
			{id: 'network', label: 'Servidor', icon: Server},
		],
	},
	{
		label: 'Avanzado',
		items: [{id: 'customcss', label: 'CSS personalizado', icon: Code2}],
	},
];

export function SettingsModal({onClose}: {onClose: () => void}): JSX.Element {
	const {state, updateProfile, updateSettings, setCssVariable, hotkeyFailures} = useStore();
	const me = state.me;
	const outputVolume = useOutputVolume();
	const [tab, setTab] = useState<SettingsTabId>('account');
	const [avatarFile, setAvatarFile] = useState<File | null>(null);

	function handleAvatar(event: ChangeEvent<HTMLInputElement>): void {
		const file = event.target.files?.[0];
		event.target.value = '';
		if (!file) return;
		// Abre el recortador: recién al confirmar se guarda el avatar.
		setAvatarFile(file);
	}

	/**
	 * Guarda el avatar con el recorte elegido.
	 *
	 * - GIF animado: se sirve por P2P (id fijo "avatar") y se guarda el recorte como
	 *   parámetros, porque recomprimir en canvas le borraría la animación.
	 * - Foto: se reduce y se manda como data URL (chico, y funciona sin depender de nadie).
	 */
	async function saveAvatar(crop: AvatarCrop): Promise<void> {
		const file = avatarFile;
		setAvatarFile(null);
		if (!file) return;
		const transport = getDesktopTransport();
		const animated = file.type === 'image/gif' || /\.gif$/i.test(file.name);

		if (animated && transport) {
			try {
				const data = await file.arrayBuffer();
				const ok = await transport.shareProfileAsset({kind: 'avatar', name: file.name, mime: file.type || 'image/gif', data});
				const cloud = cloudAssetUrl(ok);
				if (cloud) {
					const poster = await fileToDataUrl(file, 96, 0.8).catch(() => undefined);
					updateProfile({avatarUrl: cloud, avatarCrop: crop, avatarP2P: false, avatarPoster: poster});
					return;
				}
				const endpoint = ok ? await transport.getFileEndpoint() : null;
				if (endpoint?.host && endpoint.port) {
					// Cuadro fijo (primer cuadro del GIF): para los tamaños chicos y de respaldo.
					const poster = await fileToDataUrl(file, 96, 0.8).catch(() => undefined);
					updateProfile({
						avatarUrl: `http://127.0.0.1:${endpoint.port}/file/avatar?v=${Date.now()}`,
						avatarCrop: crop,
						avatarP2P: true,
						avatarPoster: poster,
					});
					return;
				}
			} catch {
				// cae al data URL
			}
		}

		// Respaldo: un CUADRO FIJO reducido, nunca el GIF crudo.
		//
		// OJO (esto era el bug del perfil que no se veía): el GIF crudo como data URL son varios MB
		// de texto que viajan dentro del mensaje de PRESENCIA. Eso rompe el mensaje entero (los demás
		// no ven ni la foto ni el banner) y encima cacheAvatar no puede bajarlo (sólo acepta http), así
		// que las listas se quedaban con la copia vieja. Con un cuadro fijo chico, se ve siempre.
		const respaldo = await fileToDataUrl(file, AVATAR_SOURCE, 0.9).catch(() => undefined);
		// La foto se GUARDA en disco y se sirve por P2P. Antes quedaba sólo como data: y, cada 20 s, la
		// app la "migraba" al archivo del disco... que tenía la foto VIEJA (no se podía cambiar la foto).
		// El `?v=` hace que nadie (ni yo) muestre la copia vieja guardada en caché.
		if (respaldo && transport) {
			try {
				const data = await (await fetch(respaldo)).arrayBuffer();
				const mime = respaldo.slice(5, respaldo.indexOf(';')) || 'image/webp';
				const ok = await transport.shareProfileAsset({kind: 'avatar', name: 'avatar', mime, data});
				const cloud = cloudAssetUrl(ok);
				if (cloud) {
					updateProfile({avatarUrl: cloud, avatarCrop: crop, avatarP2P: false, avatarPoster: undefined});
					return;
				}
				const endpoint = ok ? await transport.getFileEndpoint() : null;
				if (endpoint?.port) {
					updateProfile({avatarUrl: `http://127.0.0.1:${endpoint.port}/file/avatar?v=${Date.now()}`, avatarCrop: crop, avatarP2P: true, avatarPoster: undefined});
					return;
				}
			} catch {
				// cae al data URL
			}
		}
		updateProfile({avatarUrl: respaldo, avatarCrop: crop, avatarP2P: false, avatarPoster: undefined});
	}

	/**
	 * Banner: si es un GIF animado se sirve por P2P (así no se pierde la animación ni se
	 * mandan varios MB en cada mensaje de presencia); si no, se reduce a un data URL.
	 */
	async function handleBanner(event: ChangeEvent<HTMLInputElement>): Promise<void> {
		const file = event.target.files?.[0];
		event.target.value = '';
		if (!file) return;
		const transport = getDesktopTransport();
		const animated = file.type === 'image/gif' || /\.gif$/i.test(file.name);
		if (animated && transport) {
			try {
				const data = await file.arrayBuffer();
				const ok = await transport.shareProfileAsset({kind: 'banner', name: file.name, mime: file.type || 'image/gif', data});
				const cloud = cloudAssetUrl(ok);
				if (cloud) {
					updateProfile({bannerUrl: cloud, bannerColor: undefined, bannerP2P: false});
					return;
				}
				const endpoint = ok ? await transport.getFileEndpoint() : null;
				if (endpoint?.host && endpoint.port) {
					updateProfile({
						bannerUrl: `http://${endpoint.host}:${endpoint.port}/file/banner`,
						bannerColor: undefined,
						bannerP2P: true,
					});
					return;
				}
			} catch {
				// cae al data URL
			}
		}
		// Respaldo: un cuadro fijo reducido, nunca el GIF crudo (ver la nota en saveAvatar: el data URL
		// gigante rompe el mensaje de presencia y los demás no ven nada).
		const respaldo = await fileToDataUrl(file, BANNER_MAX, 0.8).catch(() => undefined);
		// Banner fijo: también al servidor (si no, viajaba como data: dentro de la presencia).
		if (respaldo && transport) {
			try {
				const data = await (await fetch(respaldo)).arrayBuffer();
				const mime = respaldo.slice(5, respaldo.indexOf(';')) || 'image/webp';
				const cloud = cloudAssetUrl(await transport.shareProfileAsset({kind: 'banner', name: 'banner', mime, data}));
				if (cloud) {
					updateProfile({bannerUrl: cloud, bannerColor: undefined, bannerP2P: false});
					return;
				}
			} catch {
				// queda como data URL
			}
		}
		updateProfile({bannerUrl: respaldo, bannerColor: undefined, bannerP2P: false});
	}

	const bannerStyle = me.bannerUrl
		? {backgroundImage: `url(${me.bannerUrl})`}
		: {background: me.bannerColor ?? 'linear-gradient(135deg, var(--brand-primary), var(--brand-secondary))'};

	return (
		<div className="modal-backdrop" onClick={onClose}>
			<div className="modal" onClick={(e) => e.stopPropagation()}>
				<nav className="modal-nav">
					{SETTINGS_GROUPS.map((group) => (
						<div className="modal-nav-group" key={group.label}>
							<div className="modal-nav-category">{group.label}</div>
							{group.items.map((item) => (
								<button
									key={item.id}
									type="button"
									className={`modal-nav-item${tab === item.id ? ' is-active' : ''}`}
									onClick={() => setTab(item.id)}>
									<item.icon size={16} strokeWidth={1.9} />
									<span>{item.label}</span>
								</button>
							))}
						</div>
					))}
				</nav>

				<div className="modal-content" style={{position: 'relative'}}>
					<button type="button" className="modal-close" onClick={onClose} title="Cerrar">
						<Icon name="x" size={18} />
					</button>
					<div className="modal-body">
						{tab === 'account' ? (
							<AccountTab
								name={me.name}
								tag={me.tag}
								bio={me.bio ?? ''}
								status={me.status ?? ''}
								presence={me.presence}
								onName={(v) => updateProfile({name: v})}
								onTag={(v) => updateProfile({tag: v})}
								onBio={(v) => updateProfile({bio: v})}
								onStatus={(v) => updateProfile({status: v})}
								onPresence={(v) => updateProfile({presence: v})}
							/>
						) : null}

						{tab === 'profile' ? (
							<ProfileTab
								me={me}
								bannerStyle={bannerStyle}
								onAvatar={handleAvatar}
								onBanner={handleBanner}
								onBannerColor={(v) => updateProfile({bannerColor: v, bannerUrl: undefined, bannerP2P: false})}
								onAccent={(v) => updateProfile({accentColor: v})}
								onEffect={(v) => updateProfile({effect: v})}
								onResetAvatar={() =>
									updateProfile({avatarUrl: undefined, avatarCrop: undefined, avatarP2P: false, avatarPoster: undefined})
								}
								onRemoveBanner={() => updateProfile({bannerUrl: undefined, bannerColor: undefined, bannerP2P: false})}
							/>
						) : null}

						{tab === 'cosmetics' ? (
							<CosmeticsTab
								me={me}
								onPatch={(patch) => updateProfile(patch)}
								animations={state.settings.cosmeticAnimations}
								onAnimations={(value) => updateSettings({cosmeticAnimations: value})}
							/>
						) : null}

						{tab === 'appearance' ? (
							<AppearanceTab
								theme={state.settings.theme}
								fontScale={state.settings.fontScale}
								messageDisplay={state.settings.messageDisplay}
								showMembers={state.settings.showMembers}
								onTheme={(v) => updateSettings({theme: v, background: {...(state.settings.background ?? DEFAULT_BACKGROUND), color: themeDef(v).bgColor}})}
								background={state.settings.background ?? DEFAULT_BACKGROUND}
								onBackground={(v) => updateSettings({background: v})}
								animatedBackground={state.settings.animatedBackground !== false}
								onAnimatedBackground={(v) => updateSettings({animatedBackground: v})}
								musicReactive={state.settings.musicReactiveBackground !== false}
								onMusicReactive={(v) => updateSettings({musicReactiveBackground: v})}
								onFontScale={(v) => updateSettings({fontScale: v})}
								onMessageDisplay={(v) => updateSettings({messageDisplay: v})}
								onShowMembers={(v) => updateSettings({showMembers: v})}
								notifications={state.settings.notifications}
								onNotifications={(v) => updateSettings({notifications: v})}
								volume={outputVolume}
								onVolume={setOutputVolume}
								onTestSound={() => playSound('join')}
							/>
						) : null}

						{tab === 'voice' ? (
							<VoiceTab
								inCall={Boolean(state.voice.channelId)}
								inputDeviceId={state.settings.inputDeviceId}
								outputDeviceId={state.settings.outputDeviceId}
								onInput={(v) => updateSettings({inputDeviceId: v})}
								onOutput={(v) => updateSettings({outputDeviceId: v})}
								noiseSuppression={state.settings.noiseSuppression !== false}
								noiseGate={state.settings.noiseGate ?? null}
								onNoise={(v) => updateSettings(v)}
							/>
						) : null}

						{tab === 'hotkeys' ? (
							<HotkeysTab
								hotkeys={state.settings.hotkeys ?? {}}
								failures={hotkeyFailures}
								onHotkey={(action, accelerator) =>
									updateSettings({hotkeys: {...(state.settings.hotkeys ?? {}), [action]: accelerator ?? ''}})
								}
							/>
						) : null}
						{tab === 'network' ? <NetworkTab /> : null}

						{tab === 'customcss' ? (
							<CustomCssTab
								variables={state.settings.cssVariables}
								customCss={state.settings.customCss}
								onVariable={setCssVariable}
								onCustomCss={(v) => updateSettings({customCss: v})}
								onReset={() => {
									for (const name of Object.keys(state.settings.cssVariables)) setCssVariable(name, '');
									updateSettings({customCss: ''});
								}}
							/>
						) : null}
					</div>
				</div>
			</div>
			{avatarFile ? (
				<AvatarEditor file={avatarFile} onCancel={() => setAvatarFile(null)} onSave={(crop) => void saveAvatar(crop)} />
			) : null}
		</div>
	);
}

function AccountTab(props: {
	name: string;
	tag: string;
	bio: string;
	status: string;
	presence: Presence;
	onName: (v: string) => void;
	onTag: (v: string) => void;
	onBio: (v: string) => void;
	onStatus: (v: string) => void;
	onPresence: (v: Presence) => void;
}): JSX.Element {
	return (
		<>
			<h2 className="modal-title">Mi cuenta</h2>
			<div className="settings-section">
				<label className="settings-label" htmlFor="acct-name">
					Nombre visible
				</label>
				<input id="acct-name" className="input" value={props.name} onChange={(e) => props.onName(e.target.value)} />
				<p className="settings-hint">Así te ven los demás. Para entrar seguís usando tu usuario o tu mail.</p>
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="acct-status">
					Estado personalizado
				</label>
				<input
					id="acct-status"
					className="input"
					value={props.status}
					placeholder="¿Qué estás haciendo?"
					onChange={(e) => props.onStatus(e.target.value)}
				/>
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="acct-bio">
					Sobre mí
				</label>
				<textarea
					id="acct-bio"
					className="textarea plain"
					value={props.bio}
					placeholder="Escribe algo sobre ti"
					onChange={(e) => props.onBio(e.target.value)}
				/>
			</div>
			<div className="settings-section">
				<span className="settings-label">Estado</span>
				<div className="input-row">
					{PRESENCES.map((presence) => (
						<button
							key={presence}
							type="button"
							className={`button ${props.presence === presence ? 'primary' : 'secondary'}`}
							onClick={() => props.onPresence(presence)}>
							{PRESENCE_LABELS[presence]}
						</button>
					))}
				</div>
			</div>
		</>
	);
}

function ProfileTab(props: {
	me: Member;
	bannerStyle: CSSProperties;
	onAvatar: (e: ChangeEvent<HTMLInputElement>) => void;
	onBanner: (e: ChangeEvent<HTMLInputElement>) => void;
	onBannerColor: (v: string) => void;
	onAccent: (v: string) => void;
	onEffect: (v: ProfileEffect) => void;
	onResetAvatar: () => void;
	onRemoveBanner: () => void;
}): JSX.Element {
	const {me} = props;
	return (
		<>
			<h2 className="modal-title">Perfil</h2>

			<div className="profile-preview">
				<div className="profile-card">
					<div className="profile-banner" style={props.bannerStyle} />
					<div className="profile-card-body">
						<div className="profile-card-avatar">
							<Avatar member={me} size={72} showStatus statusBorderColor="var(--background-secondary-alt)" />
						</div>
						<div className="profile-card-name">{me.name}</div>
						<div className="profile-card-sub">#{me.tag}</div>
						<div className="profile-card-bio">{me.bio || 'Sin descripción todavía.'}</div>
						<div className="accent-preview" style={{backgroundColor: me.accentColor}} />
					</div>
				</div>
			</div>

			<div className="settings-section">
				<span className="settings-label">Avatar</span>
				<div className="input-row">
					<label className="button primary" style={{cursor: 'pointer'}}>
						Cambiar avatar
						<input type="file" accept="image/*,.gif" hidden onChange={props.onAvatar} />
					</label>
					{me.avatarUrl ? (
						<button type="button" className="button danger" onClick={props.onResetAvatar}>
							Restablecer
						</button>
					) : null}
				</div>
				<p className="settings-hint">
					Foto o GIF animado desde tu compu. Antes de guardarlo vas a poder mover y hacer zoom para centrarlo.
				</p>
			</div>

			<div className="settings-section">
				<span className="settings-label">Efecto del perfil</span>
				<div className="effect-grid">
					{PROFILE_EFFECTS.map((option) => (
						<button
							type="button"
							key={option.id}
							className={`effect-option${(me.effect ?? 'none') === option.id ? ' is-active' : ''}`}
							onClick={() => props.onEffect(option.id)}>
							<ColorAvatar
								name={me.name}
								color={me.avatarColor}
								url={me.avatarUrl}
								crop={me.avatarCrop}
								effect={option.id === 'none' ? undefined : option.id}
								size={44}
							/>
							<span className="effect-option-label">{option.label}</span>
						</button>
					))}
				</div>
				<p className="settings-hint">Se ve alrededor de tu avatar en tu perfil y en el panel de abajo.</p>
			</div>

			<div className="settings-section">
				<span className="settings-label">Banner</span>
				<div className="input-row">
					<label className="button primary" style={{cursor: 'pointer'}}>
						Subir banner
						<input type="file" accept="image/*" hidden onChange={props.onBanner} />
					</label>
					<button type="button" className="button secondary" onClick={props.onRemoveBanner}>
						Quitar
					</button>
				</div>
				<p className="settings-hint">O elige un degradado:</p>
				<div className="input-row" style={{marginTop: '0.5rem'}}>
					{BANNER_PRESETS.map((preset) => (
						<button
							key={preset}
							type="button"
							title="Use gradient"
							onClick={() => props.onBannerColor(preset)}
							style={{
								width: '3rem',
								height: '2rem',
								borderRadius: 'var(--radius-sm)',
								border: '1px solid var(--border-color)',
								background: preset,
								cursor: 'pointer',
							}}
						/>
					))}
					<input
						type="color"
						className="swatch-input"
						value={me.bannerColor?.startsWith('#') ? me.bannerColor : '#4641d9'}
						onChange={(e) => props.onBannerColor(e.target.value)}
					/>
				</div>
			</div>

			<div className="settings-section">
				<span className="settings-label">Color de acento</span>
				<div className="swatch-row">
					<input
						type="color"
						className="swatch-input"
						value={me.accentColor.startsWith('#') ? me.accentColor : '#4641d9'}
						onChange={(e) => props.onAccent(e.target.value)}
					/>
					<span className="settings-hint" style={{marginTop: 0}}>
						Se usa para resaltar tu perfil.
					</span>
				</div>
			</div>
		</>
	);
}

function AppearanceTab(props: {
	theme: ThemeName;
	fontScale: number;
	messageDisplay: 'cozy' | 'compact';
	showMembers: boolean;
	notifications: boolean;
	volume: number;
	onTheme: (v: ThemeName) => void;
	animatedBackground: boolean;
	musicReactive: boolean;
	onMusicReactive: (value: boolean) => void;
	onAnimatedBackground: (v: boolean) => void;
	background: BackgroundSettings;
	onBackground: (v: BackgroundSettings) => void;
	onFontScale: (v: number) => void;
	onMessageDisplay: (v: 'cozy' | 'compact') => void;
	onShowMembers: (v: boolean) => void;
	onNotifications: (v: boolean) => void;
	onVolume: (v: number) => void;
	onTestSound: () => void;
}): JSX.Element {
	const [autoStart, setAutoStart] = useState(false);
	useEffect(() => {
		let active = true;
		void getDesktopTransport()
			?.getLoginItem()
			.then((value) => {
				if (active) setAutoStart(Boolean(value));
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, []);

	return (
		<>
			<h2 className="modal-title">Apariencia</h2>
			<div className="settings-section">
				<span className="settings-label">Inicio</span>
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={autoStart}
						onChange={(event) => {
							setAutoStart(event.target.checked);
							void getDesktopTransport()?.setLoginItem(event.target.checked);
						}}
					/>
					<span>Abrir al prender la PC</span>
				</label>
				<p className="settings-hint">
					Arranca en la bandeja (sin molestar). Cerrar la ventana no cierra la app: queda en el ícono al lado del reloj;
					para salir de verdad, usá "Salir" ahí.
				</p>
			</div>
			<div className="settings-section">
				<span className="settings-label">Notificaciones</span>
				<label className="settings-toggle">
					<input
						type="checkbox"
						checked={props.notifications}
						onChange={(event) => props.onNotifications(event.target.checked)}
					/>
					<span>Avisos de Windows</span>
				</label>
				<p className="settings-hint">
					Muestra una notificación cuando alguien escribe (si no estás mirando ese canal) y el puntito rojo en la
					barra de tareas.
				</p>
			</div>
			<div className="settings-section">
				<span className="settings-label">Tema</span>
				<div className="theme-grid" role="radiogroup" aria-label="Tema">
					{THEME_LIST.map((theme) => (
						<button
							key={theme.id}
							type="button"
							role="radio"
							aria-checked={props.theme === theme.id}
							className={`theme-card${props.theme === theme.id ? ' is-active' : ''}`}
							style={{'--swatch-a': theme.swatches[0], '--swatch-b': theme.swatches[1], '--swatch-c': theme.swatches[2]} as CSSProperties}
							onClick={() => props.onTheme(theme.id)}>
							<span className="theme-card-preview" aria-hidden="true" />
							<span className="theme-card-dots" aria-hidden="true">
								{theme.swatches.map((color) => <span key={color} style={{background: color}} />)}
							</span>
							<span className="theme-card-name">{theme.label}</span>
							<span className="theme-card-desc">{theme.description}</span>
						</button>
					))}
				</div>
			</div>
			<div className="settings-section">
				<span className="settings-label">Fondo</span>
				<div className="bg-kind-grid" role="radiogroup" aria-label="Fondo">
					{BACKGROUND_KINDS.map((kind) => (
						<button
							key={kind.id}
							type="button"
							role="radio"
							aria-checked={props.background.kind === kind.id}
							className={`bg-kind${props.background.kind === kind.id ? ' is-active' : ''}`}
							onClick={() => props.onBackground({...props.background, kind: kind.id})}>
							<span className="bg-kind-name">{kind.label}</span>
							<span className="bg-kind-desc">{kind.description}</span>
						</button>
					))}
				</div>
				<div className="bg-controls">
					<label className="bg-control">
						<span>Color</span>
						<input type="color" value={props.background.color} onChange={(event) => props.onBackground({...props.background, color: event.target.value})} />
					</label>
					<label className="bg-control is-wide">
						<span>Velocidad {props.background.speed.toFixed(1)}x</span>
						<input type="range" min={0.2} max={2} step={0.1} value={props.background.speed} onChange={(event) => props.onBackground({...props.background, speed: Number(event.target.value)})} />
					</label>
				</div>
				<label className="settings-toggle">
					<input type="checkbox" checked={props.background.mouse} onChange={(event) => props.onBackground({...props.background, mouse: event.target.checked})} />
					<span>Reacciona al mouse</span>
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={props.animatedBackground} onChange={(event) => props.onAnimatedBackground(event.target.checked)} />
					<span>Fondo animado</span>
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={props.musicReactive} onChange={(event) => props.onMusicReactive(event.target.checked)} />
					<span>Al ritmo de la música en toda la app</span>
				</label>
				<p className="settings-hint">Si la PC anda lenta, apagá el fondo animado: queda una luz quieta del color elegido, que no gasta nada. En la sección Música el fondo late con la canción siempre; el segundo interruptor hace que siga latiendo en el resto de la app mientras suena algo.</p>
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="font-scale">
					Tamaño de fuente: {Math.round(props.fontScale * 100)}%
				</label>
				<input
					id="font-scale"
					type="range"
					min={0.8}
					max={1.3}
					step={0.05}
					value={props.fontScale}
					onChange={(e) => props.onFontScale(Number(e.target.value))}
					style={{width: '100%'}}
				/>
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="out-volume">
					Volumen de salida: {Math.round(props.volume * 100)}%
				</label>
				<div className="input-row">
					<input
						id="out-volume"
						type="range"
						min={0}
						max={1}
						step={0.05}
						value={props.volume}
						onChange={(e) => props.onVolume(Number(e.target.value))}
						style={{flex: 1}}
					/>
					<button type="button" className="button secondary" onClick={props.onTestSound}>
						Probar
					</button>
				</div>
				<p className="settings-hint">
					Controla la voz de la llamada y los sonidos. Si Windows tiene la app al 1% en el mezclador, esto no lo arregla:
					hay que resetear el mezclador (ver abajo).
				</p>
			</div>
			<div className="settings-section">
				<span className="settings-label">Información de la versión</span>
				<div className="version-info">
					<div className="version-row">
						<span className="version-key">Versión</span>
						<span className="version-value">v{APP_VERSION}</span>
					</div>
					<div className="version-row">
						<span className="version-key">Actualizada</span>
						<span className="version-value">{formatBuildFull()}</span>
					</div>
				</div>
				<p className="settings-hint">Se actualiza sola cuando hay una versión nueva.</p>
			</div>
			<div className="settings-section">
				<span className="settings-label">Actualizaciones</span>
				<UpdateSettings />
			</div>
			<div className="settings-section">
				<span className="settings-label">Vista de mensajes</span>
				<div className="input-row">
					<button
						type="button"
						className={`button ${props.messageDisplay === 'cozy' ? 'primary' : 'secondary'}`}
						onClick={() => props.onMessageDisplay('cozy')}>
						Cómoda
					</button>
					<button
						type="button"
						className={`button ${props.messageDisplay === 'compact' ? 'primary' : 'secondary'}`}
						onClick={() => props.onMessageDisplay('compact')}>
						Compacta
					</button>
				</div>
			</div>
			<div className="settings-section">
				<span className="settings-label">Lista de miembros</span>
				<div className="input-row">
					<button
						type="button"
						className={`button ${props.showMembers ? 'primary' : 'secondary'}`}
						onClick={() => props.onShowMembers(!props.showMembers)}>
						{props.showMembers ? 'Visible' : 'Oculta'}
					</button>
				</div>
			</div>
		</>
	);
}

function MicTest({
	deviceId,
	outputDeviceId,
	monitor,
	inCall,
}: {
	deviceId: string;
	outputDeviceId: string;
	monitor: boolean;
	inCall: boolean;
}): JSX.Element {
	const [level, setLevel] = useState(0);
	const callMic = useLocalStream();
	useEffect(() => {
		let active = true;
		let testMic: MediaStream | null = null;
		let context: AudioContext | null = null;
		let frame = 0;
		void (async () => {
			try {
				if (!inCall) {
					testMic = await navigator.mediaDevices.getUserMedia({
						audio: deviceId && deviceId !== 'default' ? {deviceId: {exact: deviceId}} : true,
					});
				}
				if (!active) {
					testMic?.getTracks().forEach((track) => track.stop());
					return;
				}
				const stream = inCall ? callMic : testMic;
				if (!stream) return;
				context = new AudioContext();
				if (monitor && outputDeviceId && outputDeviceId !== 'default') {
					const withSink = context as AudioContext & {setSinkId?: (id: string) => Promise<void>};
					if (typeof withSink.setSinkId === 'function') await withSink.setSinkId(outputDeviceId).catch(() => {});
				}
				if (!active) return;
				const source = context.createMediaStreamSource(stream);
				const analyser = context.createAnalyser();
				analyser.fftSize = 512;
				source.connect(analyser);
				if (monitor) source.connect(context.destination);
				const data = new Uint8Array(analyser.frequencyBinCount);
				const tick = () => {
					analyser.getByteTimeDomainData(data);
					let sum = 0;
					for (let i = 0; i < data.length; i++) {
						const value = (data[i] - 128) / 128;
						sum += value * value;
					}
					setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
					frame = requestAnimationFrame(tick);
				};
				tick();
			} catch {
				// sin permiso de micrófono
			}
		})();
		return () => {
			active = false;
			cancelAnimationFrame(frame);
			void context?.close();
			testMic?.getTracks().forEach((track) => track.stop());
		};
	}, [callMic, deviceId, inCall, outputDeviceId, monitor]);
	return (
		<div className="mic-meter" title="Nivel del micrófono">
			<div className="mic-meter-fill" style={{width: `${Math.round(level * 100)}%`}} />
		</div>
	);
}

function NetworkTab(): JSX.Element {
	const transport = getDesktopTransport();
	const [info, setInfo] = useState<NetworkInfo | null>(null);
	const [addresses, setAddresses] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<{text: string; error?: boolean} | null>(null);
	const [saving, setSaving] = useState(false);
	const [serverUrl, setServerUrl] = useState<string | null>(null);
	const [serverKey, setServerKey] = useState('');
	const [serverFeedback, setServerFeedback] = useState<{text: string; error?: boolean} | null>(null);
	const [account, setAccount] = useState<Account | null>(null);

	useEffect(() => {
		void transport?.getAccount?.().then((value) => setAccount(value.account)).catch(() => {});
	}, [transport]);

	async function logout(): Promise<void> {
		await transport?.logoutAccount?.().catch(() => {});
		forgetAccount();
		window.location.reload();
	}

	async function saveServer(): Promise<void> {
		if (!transport) return;
		const result = await transport.setServer({url: serverUrl ?? info?.server?.url ?? '', key: serverKey || undefined}).catch(() => ({ok: false, error: 'No se pudo guardar'}));
		setServerFeedback({text: result.ok ? 'Guardado. Conectando…' : (result.error ?? 'No se pudo guardar'), error: !result.ok});
		if (result.ok) {
			setServerKey('');
			setServerUrl(null);
		}
	}

	useEffect(() => {
		if (!transport) return;
		let active = true;
		const refresh = () => {
			void transport.getNetworkInfo().then((value) => { if (active) setInfo(value); }).catch(() => {});
		};
		refresh();
		const timer = setInterval(refresh, 3000);
		return () => { active = false; clearInterval(timer); };
	}, [transport]);

	async function save(): Promise<void> {
		if (!transport || addresses === null || saving) return;
		setSaving(true);
		try {
			const result = await transport.setNetworkPeers(addresses);
			setFeedback({text: result.ok ? 'Direcciones guardadas. Reintentando conexión…' : (result.error ?? 'No se pudieron guardar las direcciones'), error: !result.ok});
		} catch {
			setFeedback({text: 'No se pudieron guardar las direcciones', error: true});
		} finally {
			setSaving(false);
		}
	}

	return (
		<section className="settings-network">
			<h2>Servidor</h2>
			{!transport ? <p className="settings-hint">La conexión al servidor se configura en la app de escritorio.</p> : (
				<>
					<dl className="network-overview">
						<div><dt>Estado</dt><dd aria-live="polite">{!info?.server ? '—' : info.server.connected ? 'Conectado' : !info.server.hasKey ? 'Falta la clave del grupo' : (info.server.error || 'Conectando…')}</dd></div>
						<div><dt>Personas conectadas</dt><dd aria-live="polite">{info?.connected ?? '—'}</dd></div>
						{account && <div><dt>Cuenta</dt><dd>{account.username} <span className="settings-hint">({account.email})</span></dd></div>}
					</dl>
					{account && (
						<div className="network-form-footer">
							<button type="button" className="button secondary" onClick={() => void logout()}>Cerrar sesión</button>
						</div>
					)}
					<form className="network-form" onSubmit={(event) => { event.preventDefault(); void saveServer(); }}>
						<label htmlFor="server-key">Clave del grupo</label>
						<p className="settings-hint" id="server-key-hint">Pedísela a quien armó el servidor. Se pega una sola vez y queda guardada en esta PC.</p>
						<input id="server-key" aria-describedby="server-key-hint" className="input" type="password" autoComplete="off" spellCheck={false} placeholder={info?.server?.hasKey ? 'Guardada (escribí otra para cambiarla)' : 'Pegá la clave'} value={serverKey} onChange={(event) => { setServerKey(event.target.value); setServerFeedback(null); }} />
						<label htmlFor="server-url">Dirección del servidor</label>
						<input id="server-url" className="input" type="url" spellCheck={false} value={serverUrl ?? info?.server?.url ?? ''} onChange={(event) => { setServerUrl(event.target.value); setServerFeedback(null); }} />
						<div className="network-form-footer">
							<button type="submit" className="button primary" disabled={!serverKey && serverUrl === null}>Guardar</button>
							{serverFeedback && <span className={serverFeedback.error ? 'is-error' : ''} role="status">{serverFeedback.text}</span>}
						</div>
					</form>
					<form className="network-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
						<label htmlFor="network-peers">Red local (opcional)</label>
						<p className="settings-hint" id="network-peers-hint">En la misma casa los equipos se encuentran solos y se conectan directo. Si no, podés pegar la IP local de otro equipo, una por línea.</p>
						<textarea id="network-peers" aria-describedby="network-peers-hint" className="input" rows={4} placeholder="192.168.0.20:7788" spellCheck={false} value={addresses ?? info?.manual ?? ''} onChange={(event) => { setAddresses(event.target.value); setFeedback(null); }} />
						<div className="network-form-footer">
							<button type="submit" className="button primary" disabled={addresses === null || saving}>{saving ? 'Guardando…' : 'Guardar direcciones'}</button>
							{feedback && <span className={feedback.error ? 'is-error' : ''} role="status">{feedback.text}</span>}
						</div>
					</form>
				</>
			)}
		</section>
	);
}

function VoiceTab(props: {
	inCall: boolean;
	inputDeviceId: string;
	outputDeviceId: string;
	onInput: (v: string) => void;
	onOutput: (v: string) => void;
	noiseSuppression: boolean;
	noiseGate: number | null;
	onNoise: (v: {noiseSuppression?: boolean; noiseGate?: number | null}) => void;
}): JSX.Element {
	const {inputs, outputs} = useMediaDevices();
	const [monitor, setMonitor] = useState(false);
	return (
		<>
			<h2 className="modal-title">Voz y audio</h2>
			<div className="settings-section">
				<label className="settings-label" htmlFor="mic-device">
					Micrófono
				</label>
				<select
					id="mic-device"
					className="select"
					value={props.inputDeviceId}
					onChange={(event) => props.onInput(event.target.value)}>
					<option value="default">Predeterminado del sistema</option>
					{inputs.map((device, index) => (
						<option key={device.deviceId || index} value={device.deviceId}>
							{device.label || `Micrófono ${index + 1}`}
						</option>
					))}
				</select>
				<p className="settings-hint">Habla y mirá el nivel:</p>
				<MicTest deviceId={props.inputDeviceId} outputDeviceId={props.outputDeviceId} monitor={monitor && !props.inCall} inCall={props.inCall} />
				<div className="input-row" style={{marginTop: '0.75rem'}}>
					<button
						type="button"
						disabled={props.inCall}
						className={`button ${monitor ? 'danger' : 'secondary'}`}
						onClick={() => setMonitor((value) => !value)}>
						{monitor && !props.inCall ? 'Dejar de escucharme' : 'Escucharme'}
					</button>
				</div>
				<p className="settings-hint">
					{props.inCall ? 'Salí de la llamada para probar el retorno del micrófono.' : monitor
						? 'Estás escuchando tu propio micrófono. Usá auriculares para evitar acople.'
						: 'Reproduce tu micrófono por el altavoz elegido, para probar que ambos funcionan.'}
				</p>
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="spk-device">
					Altavoz
				</label>
				<select
					id="spk-device"
					className="select"
					value={props.outputDeviceId}
					onChange={(event) => props.onOutput(event.target.value)}>
					<option value="default">Predeterminado del sistema</option>
					{outputs.map((device, index) => (
						<option key={device.deviceId || index} value={device.deviceId}>
							{device.label || `Altavoz ${index + 1}`}
						</option>
					))}
				</select>
				<p className="settings-hint">Se aplica a la voz de la llamada y a la música de la Jam.</p>
			</div>
			<div className="settings-section">
				<span className="settings-label">Supresión de ruido</span>
				<label className="settings-toggle">
					<input type="checkbox" checked={props.noiseSuppression} onChange={(event) => props.onNoise({noiseSuppression: event.target.checked})} />
					<span>Reducir el ruido de fondo</span>
				</label>
				<label className="settings-toggle">
					<input type="checkbox" checked={props.noiseGate !== null} onChange={(event) => props.onNoise({noiseGate: event.target.checked ? -50 : null})} />
					<span>Silenciar cuando no hablo (puerta de ruido)</span>
				</label>
				{props.noiseGate !== null ? (
					<div className="noise-gate">
						<label htmlFor="noise-gate">Sensibilidad: corta todo lo que esté por debajo de {props.noiseGate} dB</label>
						<input id="noise-gate" type="range" min={-70} max={-25} step={1} value={props.noiseGate} onChange={(event) => props.onNoise({noiseGate: Number(event.target.value)})} />
						<div className="noise-gate-scale">
							<span>Corta poco</span>
							<span>Corta mucho</span>
						</div>
					</div>
				) : null}
				<p className="settings-hint">
					La reducción quita ruidos constantes (ventilador, aire). La puerta de ruido además deja el micrófono mudo mientras no hablás: si te corta las palabras, bajá la sensibilidad.
				</p>
			</div>
		</>
	);
}

function HotkeysTab({
	hotkeys,
	onHotkey,
	failures,
}: {
	hotkeys: Record<string, string>;
	onHotkey: (action: string, accelerator: string | undefined) => void;
	/** Atajos que Windows rechazó al registrarlos (otro programa los usa, o la tecla no se puede). */
	failures: Array<{action: string; accelerator: string}>;
}): JSX.Element {
	const [recording, setRecording] = useState<string | null>(null);
	const [hint, setHint] = useState<string | null>(null);

	// Mientras graba, escucha el teclado de toda la ventana.
	useEffect(() => {
		if (!recording) return;
		const transport = getDesktopTransport();
		transport?.setRecordingHotkey(true);
		const onKey = (event: KeyboardEvent) => {
			event.preventDefault();
			event.stopPropagation();
			if (event.key === 'Escape') {
				setRecording(null);
				setHint(null);
				return;
			}
			const accelerator = eventToAccelerator(event);
			// Sólo se ignora si apretó modificadores sueltos (Ctrl, Alt…).
			if (!accelerator) return;
			onHotkey(recording, accelerator);
			setRecording(null);
			setHint(null);
		};
		window.addEventListener('keydown', onKey, true);
		return () => {
			window.removeEventListener('keydown', onKey, true);
			transport?.setRecordingHotkey(false);
		};
	}, [recording, onHotkey]);

	return (
		<>
			<h2 className="modal-title">Atajos</h2>
			<p className="settings-hint">
				Funcionan aunque Pelacord no tenga el foco: podés mutear, ensordecer o compartir mientras usás otro programa.
			</p>
			{HOTKEYS.map((info) => {
				const accelerator = hotkeys[info.action] ?? '';
				return (
					<div className="settings-section" key={info.action}>
						<span className="settings-label">{info.label}</span>
						<div className="input-row">
							<button
								type="button"
								className={`button ${recording === info.action ? 'primary' : 'secondary'} hotkey-button`}
								onClick={() => setRecording(info.action)}>
								{recording === info.action ? 'Apretá las teclas… (Esc cancela)' : formatAccelerator(accelerator)}
							</button>
							{accelerator ? (
								<button type="button" className="button secondary" onClick={() => onHotkey(info.action, undefined)}>
									Quitar
								</button>
							) : (
								<button
									type="button"
									className="button secondary"
									onClick={() => onHotkey(info.action, DEFAULT_HOTKEYS[info.action as HotkeyAction])}>
									Predeterminado
								</button>
							)}
						</div>
						<p className="settings-hint">{info.description}</p>
						{failures.some((failure) => failure.action === info.action) ? (
							<p className="settings-hint hotkey-failed">
								No se pudo activar «{formatAccelerator(accelerator)}». Revisá si está repetido o elegí otra combinación.
							</p>
						) : null}
					</div>
				);
			})}
			<p className="settings-hint">
					Si dos apps usan la misma combinación, ambas pueden responder. Asigná combinaciones distintas si querés controlarlas por separado.
			</p>
			{recording ? (
				<p className="settings-hint hotkey-hint">
					{hint ?? 'Apretá la tecla o combinación que quieras (Esc cancela).'}
				</p>
			) : null}
		</>
	);
}

function UpdateSettings(): JSX.Element {
	const status = useUpdater();
	// El error crudo de electron-updater es larguísimo: se muestra sólo la primera línea.
	const shortError = (status.error ?? '').split('\n')[0].slice(0, 120);
	const text =
		status.state === 'checking'
			? 'Buscando…'
			: status.state === 'available'
				? 'Actualización disponible, descargando…'
				: status.state === 'downloading'
					? `Descargando… ${status.percent ?? 0}%`
					: status.state === 'downloaded'
						? `Lista para instalar${status.version ? ` (v${status.version})` : ''}`
						: status.state === 'none'
							? 'Estás al día'
							: status.state === 'error'
								? `No se pudo chequear (se reintenta solo): ${shortError}`
								: 'La app busca sola al iniciar y cada 1 minuto mientras está abierta.';
	return (
		<div className="input-row" style={{alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem'}}>
			<button type="button" className="button primary" onClick={checkUpdates} disabled={status.state === 'checking'}>
				{status.state === 'checking' ? 'Buscando…' : 'Buscar actualizaciones'}
			</button>
			{status.state === 'downloaded' ? (
				<button type="button" className="button primary" onClick={installUpdate}>
					Reiniciar e instalar
				</button>
			) : null}
			<span className="settings-hint" style={{marginTop: 0}}>
				{text}
			</span>
		</div>
	);
}

function CustomCssTab(props: {
	variables: Record<string, string>;
	customCss: string;
	onVariable: (name: string, value: string) => void;
	onCustomCss: (v: string) => void;
	onReset: () => void;
}): JSX.Element {
	return (
		<>
			<h2 className="modal-title">CSS personalizado</h2>
			<div className="settings-section">
				<span className="settings-label">Variables del tema</span>
				<p className="settings-hint" style={{marginTop: 0, marginBottom: '0.75rem'}}>
					Sobrescribe cualquier variable CSS de Pelacord/Fluxer. Deja vacío para usar el valor del tema.
				</p>
				{EDITABLE_VARS.map((name) => (
					<div className="var-row" key={name}>
						<code>{name}</code>
						<input
							className="input"
							placeholder="default"
							value={props.variables[name] ?? ''}
							onChange={(e) => props.onVariable(name, e.target.value)}
						/>
					</div>
				))}
			</div>
			<div className="settings-section">
				<label className="settings-label" htmlFor="custom-css">
					Hoja de estilos personalizada
				</label>
				<textarea
					id="custom-css"
					className="textarea"
					placeholder={'.app-shell {\n  /* tu CSS aquí */\n}'}
					value={props.customCss}
					onChange={(e) => props.onCustomCss(e.target.value)}
				/>
			</div>
			<div className="settings-section">
				<button type="button" className="button danger" onClick={props.onReset}>
					Restablecer todo el estilo personalizado
				</button>
			</div>
		</>
	);
}
