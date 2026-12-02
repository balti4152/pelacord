import type {ThemeName} from '@/types';

/**
 * Temas de PelaCord: el color de acento de la interfaz. El fondo animado se elige aparte
 * (lib/backgrounds.ts); al elegir un tema, el fondo toma su color (`bgColor`).
 * Los tokens de CSS de cada tema están en styles/redesign.css bajo [data-theme="..."].
 */
export interface ThemeDef {
	id: ThemeName;
	label: string;
	description: string;
	/** Tres muestras de color para el selector. */
	swatches: [string, string, string];
	/** Color de la barra de título de Windows (tiene que ser opaco). */
	titlebar: string;
	/** Color que toma el fondo animado al elegir este tema. */
	bgColor: string;
}

export const THEME_LIST: ThemeDef[] = [
	{
		id: 'dusk',
		bgColor: '#c084fc',
		label: 'Crepúsculo',
		description: 'Violeta y rosa',
		swatches: ['#7c3aed', '#c084fc', '#ff9ffc'],
		titlebar: '#0c0814',
	},
	{
		id: 'nebula',
		bgColor: '#8b5cf6',
		label: 'Nebulosa',
		description: 'Morado profundo',
		swatches: ['#4c1d95', '#8b5cf6', '#d8b4fe'],
		titlebar: '#09060f',
	},
	{
		id: 'rays',
		bgColor: '#a78bfa',
		label: 'Lavanda',
		description: 'Lila suave',
		swatches: ['#312e81', '#a78bfa', '#f5f3ff'],
		titlebar: '#08060e',
	},
	{
		id: 'ocean',
		bgColor: '#38bdf8',
		label: 'Océano',
		description: 'Azul y celeste',
		swatches: ['#1d4ed8', '#38bdf8', '#bae6fd'],
		titlebar: '#050a14',
	},
	{
		id: 'aurora',
		bgColor: '#34d399',
		label: 'Aurora',
		description: 'Verde menta',
		swatches: ['#059669', '#34d399', '#a7f3d0'],
		titlebar: '#040c0a',
	},
	{
		id: 'dune',
		bgColor: '#fb923c',
		label: 'Duna',
		description: 'Ámbar cálido',
		swatches: ['#c2410c', '#fb923c', '#fde68a'],
		titlebar: '#0f0804',
	},
	{
		id: 'silk',
		bgColor: '#a1a1aa',
		label: 'Seda',
		description: 'Gris, sin color',
		swatches: ['#3f3f46', '#a1a1aa', '#f4f4f5'],
		titlebar: '#09090b',
	},
];

export const DEFAULT_THEME: ThemeName = 'dusk';

export function themeDef(id: ThemeName | string | undefined): ThemeDef {
	return THEME_LIST.find((theme) => theme.id === id) ?? THEME_LIST[0];
}

/** Los temas viejos (oscuro, claro, carbón) pasan al nuevo por defecto. */
export function normalizeTheme(id: unknown): ThemeName {
	return THEME_LIST.some((theme) => theme.id === id) ? (id as ThemeName) : DEFAULT_THEME;
}
