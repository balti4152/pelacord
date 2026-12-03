import {lazy, Suspense, useEffect, useRef, useState, type ComponentType, type CSSProperties} from 'react';
import {backgroundProps, mixHex, type BackgroundKind, type BackgroundSettings} from '@/lib/backgrounds';
import {subscribeMusicBeat} from '@/lib/musicBeat';
import {currentMusicAudio} from '@/lib/musicPlayer';

type AnyComponent = ComponentType<Record<string, unknown>>;

// Cada fondo de React Bits se carga recién cuando se usa (son shaders de WebGL).
const COMPONENTS: Record<BackgroundKind, AnyComponent> = {
	waves: lazy(() => import('@/components/bits/GradientWaves')) as AnyComponent,
	veil: lazy(() => import('@/components/bits/DarkVeil')) as AnyComponent,
	sideRays: lazy(() => import('@/components/bits/SideRays')) as AnyComponent,
	rays: lazy(() => import('@/components/bits/LightRays')) as AnyComponent,
	aurora: lazy(() => import('@/components/bits/SoftAurora')) as AnyComponent,
	silk: lazy(() => import('@/components/bits/Silk')) as AnyComponent,
	grain: lazy(() => import('@/components/bits/Grainient')) as AnyComponent,
};

/**
 * El fondo cambia de ánimo según la sección: Pelaflix en rojo; Música en gris oscuro mientras no
 * suena nada y en verde, latiendo al ritmo, cuando suena algo.
 */
export type BackgroundMood = 'movies' | 'music' | null;
const MOVIES_COLOR = '#e50914';
const MUSIC_COLOR = '#1ed760';
const MUSIC_IDLE_COLOR = '#55555e';

/** El color va hacia el nuevo en ~0,6 s (un fundido, no un salto). */
function useTweenedColor(target: string): string {
	const [color, setColor] = useState(target);
	const current = useRef(target);
	useEffect(() => {
		const from = current.current;
		if (from === target) return;
		const start = performance.now();
		const duration = 600;
		let frame = 0;
		const step = (now: number) => {
			const t = Math.min(1, (now - start) / duration);
			const eased = 1 - (1 - t) ** 3;
			const next = mixHex(from, target, eased);
			current.current = next;
			setColor(next);
			if (t < 1) frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
		return () => cancelAnimationFrame(frame);
	}, [target]);
	return color;
}

/** ¿Está sonando música? (para que el fondo lata al ritmo) */
function useMusicPlaying(): boolean {
	const [playing, setPlaying] = useState(false);
	useEffect(() => {
		const check = () => {
			const audio = currentMusicAudio();
			setPlaying(Boolean(audio && !audio.paused && !audio.ended));
		};
		check();
		const timer = setInterval(check, 800);
		return () => clearInterval(timer);
	}, []);
	return playing;
}

/** Mientras está activo, deja --beat y --level (el ritmo de la canción) en el elemento, cuadro a cuadro. */
function useBeatVars(element: HTMLDivElement | null, active: boolean): void {
	useEffect(() => {
		if (!element || !active) return;
		const off = subscribeMusicBeat((beat, level) => {
			element.style.setProperty('--beat', beat.toFixed(3));
			element.style.setProperty('--level', level.toFixed(3));
		});
		return () => {
			off();
			element.style.removeProperty('--beat');
			element.style.removeProperty('--level');
		};
	}, [element, active]);
}

/**
 * El fondo de toda la app: el fondo animado elegido en Ajustes (tipo, color, velocidad, mouse).
 * Con `animated` apagado, o mientras está el Mundo 3D (que ya usa la placa de video), queda sólo
 * una luz quieta del color elegido, que no gasta nada.
 */
export function AppBackground({background, animated, paused, variant = 'hero', mood = null, musicReactive = true}: {
	background: BackgroundSettings;
	animated: boolean;
	paused?: boolean;
	variant?: 'hero' | 'app';
	mood?: BackgroundMood;
	/** Que el fondo siga el ritmo de la música también fuera de la sección Música (Ajustes). */
	musicReactive?: boolean;
}): JSX.Element {
	const playing = useMusicPlaying();
	const onMusic = mood === 'music';
	const target = mood === 'movies' ? MOVIES_COLOR : onMusic ? (playing ? MUSIC_COLOR : MUSIC_IDLE_COLOR) : background.color;
	const color = useTweenedColor(target);
	// Late con la canción en Música siempre; en el resto de la app, si está prendido en Ajustes.
	const beating = playing && mood !== 'movies' && (onMusic || musicReactive);
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	useBeatVars(root, beating && animated && !paused);
	// En Música el fondo se mueve más rápido cuando suena algo y casi quieto en espera.
	const speed = onMusic ? (playing ? Math.min(3, background.speed * 2.2) : background.speed * 0.5) : background.speed;
	const shown: BackgroundSettings = {...background, color, speed};
	// Con la ventana tapada o minimizada NO se desmonta: Chromium ya frena el dibujado solo. Antes se
	// desarmaba y al volver a PelaCord el fondo se volvía a cargar (con su fundido) y quedaba raro.
	const live = animated && !paused;
	const Component = COMPONENTS[background.kind];
	// Cambiar de tipo remonta el componente; cambiar color o velocidad sólo le cambia los props.
	return (
		<div ref={setRoot} className={`app-background is-${variant}${beating ? ' is-beat' : ''}`} aria-hidden="true" style={{'--bg-color': color} as CSSProperties}>
			<div className="app-background-glow" />
			{live && (
				<Suspense fallback={null}>
					<div className="app-background-canvas" key={background.kind}>
						<Component {...backgroundProps(shown)} />
					</div>
				</Suspense>
			)}
			<div className="app-background-veil" />
		</div>
	);
}
