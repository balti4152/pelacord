/**
 * Fondos animados de la app (componentes de React Bits). Cada uno se configura con lo mismo:
 * un color, una velocidad y si reacciona al mouse; acá se traduce a los props de cada componente.
 */
export type BackgroundKind = 'waves' | 'veil' | 'sideRays' | 'rays' | 'aurora' | 'silk' | 'grain';

export interface BackgroundSettings {
	kind: BackgroundKind;
	/** Color principal (hex). */
	color: string;
	/** Multiplicador de velocidad: 0,2 (muy lento) a 2 (rápido). */
	speed: number;
	/** Reacciona al mouse (los fondos escuchan toda la ventana). */
	mouse: boolean;
}

export const BACKGROUND_KINDS: Array<{id: BackgroundKind; label: string; description: string}> = [
	{id: 'waves', label: 'Ondas', description: 'Olas de satén con luz'},
	{id: 'veil', label: 'Velo', description: 'Un velo de luz que flota'},
	{id: 'sideRays', label: 'Haces', description: 'Luz que entra por un costado'},
	{id: 'rays', label: 'Rayos', description: 'Rayos desde arriba'},
	{id: 'aurora', label: 'Aurora', description: 'Aurora boreal suave'},
	{id: 'silk', label: 'Seda', description: 'Pliegues brillantes'},
	{id: 'grain', label: 'Granulado', description: 'Degradé con grano que fluye'},
];

export const DEFAULT_BACKGROUND: BackgroundSettings = {kind: 'waves', color: '#b06cff', speed: 1, mouse: false};

export function normalizeBackground(value: unknown, fallbackColor = DEFAULT_BACKGROUND.color): BackgroundSettings {
	const raw = (value && typeof value === 'object' ? value : {}) as Partial<BackgroundSettings>;
	return {
		kind: BACKGROUND_KINDS.some((kind) => kind.id === raw.kind) ? (raw.kind as BackgroundKind) : DEFAULT_BACKGROUND.kind,
		color: typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : fallbackColor,
		speed: typeof raw.speed === 'number' && raw.speed >= 0.1 && raw.speed <= 3 ? raw.speed : DEFAULT_BACKGROUND.speed,
		mouse: typeof raw.mouse === 'boolean' ? raw.mouse : DEFAULT_BACKGROUND.mouse,
	};
}

/** Mezcla dos colores hex (t = cuánto del segundo). */
export function mixHex(a: string, b: string, t: number): string {
	const pa = parseInt(a.slice(1), 16);
	const pb = parseInt(b.slice(1), 16);
	const channel = (shift: number) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t);
	return `#${[16, 8, 0].map((shift) => channel(shift).toString(16).padStart(2, '0')).join('')}`;
}

/** Los props de cada componente para esta configuración (sin efectos de clic: el fondo va detrás). */
export function backgroundProps(settings: BackgroundSettings): Record<string, unknown> {
	const {color, speed, mouse} = settings;
	const dark = mixHex(color, '#000000', 0.82);
	const light = mixHex(color, '#ffffff', 0.65);
	switch (settings.kind) {
		case 'waves':
			return {waveColor: color, horizonColor: dark, crestColor: light, backgroundColor: '#07050c', amplitude: 2.4, swell: 34, lightAngle: 120, speed: 0.4 * speed, brightness: 0.9, mouseInteraction: mouse, swellOnClick: false, intro: true, dpr: 1, quality: 'medium'};
		case 'veil':
			return {color, speed: 0.35 * speed, brightness: 0.85, glow: 0.8, mouseInteraction: mouse, intro: true, dpr: 1};
		case 'sideRays':
			return {origin: 'top-right', rayColor1: color, rayColor2: light, intensity: 2.2, spread: 2, speed: 0.6 * speed, followMouse: mouse, intro: true, maxDevicePixelRatio: 1};
		case 'rays':
			return {raysOrigin: 'top-center', raysColor: color, raysSpeed: 0.7 * speed, lightSpread: 0.9, rayLength: 1.8, intensity: 1, followMouse: mouse, clickPulse: false, intro: true};
		case 'aurora':
			return {color1: color, color2: mixHex(color, '#34d399', 0.5), speed: 0.5 * speed, brightness: 0.9, enableMouseInteraction: mouse, clickPulse: false, intro: true};
		case 'silk':
			return {color: mixHex(color, '#000000', 0.55), sheenColor: light, speed: 0.6 * speed, mouseInteraction: mouse, clickRipple: false, intro: true};
		case 'grain':
			return {colors: [dark, color, light], speed: 0.4 * speed, interactive: mouse, clickSwirl: false, intro: true, dpr: 1};
	}
}
