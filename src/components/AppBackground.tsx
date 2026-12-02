import {lazy, Suspense, useEffect, useRef, useState, type ComponentType, type CSSProperties} from 'react';
import {backgroundProps, mixHex, type BackgroundKind, type BackgroundSettings} from '@/lib/backgrounds';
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

/** El fondo cambia de ánimo según la sección: Pelaflix en rojo, Música en verde. */
export type BackgroundMood = 'movies' | 'music' | null;
const MOOD_COLOR: Record<'movies' | 'music', string> = {movies: '#e50914', music: '#1ed760'};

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

/** ¿Está sonando la música de la Jam? (para que el fondo lata al ritmo) */
function useMusicPlaying(active: boolean): boolean {
	const [playing, setPlaying] = useState(false);
	useEffect(() => {
		if (!active) {
			setPlaying(false);
			return;
		}
		const check = () => {
			const audio = currentMusicAudio();
			setPlaying(Boolean(audio && !audio.paused && !audio.ended));
		};
		check();
		const timer = setInterval(check, 800);
		return () => clearInterval(timer);
	}, [active]);
	return playing;
}

/** Ventana escondida (en la bandeja o minimizada): el fondo deja de dibujar. */
function useDocumentHidden(): boolean {
	const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
	useEffect(() => {
		const update = () => setHidden(document.hidden);
		document.addEventListener('visibilitychange', update);
		return () => document.removeEventListener('visibilitychange', update);
	}, []);
	return hidden;
}

/**
 * El fondo de toda la app: el fondo animado elegido en Ajustes (tipo, color, velocidad, mouse).
 * Con `animated` apagado, o mientras está el Mundo 3D (que ya usa la placa de video), queda sólo
 * una luz quieta del color elegido, que no gasta nada.
 */
export function AppBackground({background, animated, paused, variant = 'hero', mood = null}: {
	background: BackgroundSettings;
	animated: boolean;
	paused?: boolean;
	variant?: 'hero' | 'app';
	mood?: BackgroundMood;
}): JSX.Element {
	const color = useTweenedColor(mood ? MOOD_COLOR[mood] : background.color);
	const beating = useMusicPlaying(mood === 'music');
	// En Música el fondo se mueve más rápido; si además está sonando algo, late (ver .is-beat).
	const shown: BackgroundSettings = {...background, color, speed: mood === 'music' ? Math.min(3, background.speed * 2.2) : background.speed};
	const hidden = useDocumentHidden();
	// Sólo para probar (capturas con la ventana tapada): localStorage 'pelacord.debug.bg' = '1'.
	const force = typeof localStorage !== 'undefined' && localStorage.getItem('pelacord.debug.bg') === '1';
	const live = animated && !paused && (!hidden || force);
	const Component = COMPONENTS[background.kind];
	// Cambiar de tipo remonta el componente; cambiar color o velocidad sólo le cambia los props.
	return (
		<div className={`app-background is-${variant}${beating ? ' is-beat' : ''}`} aria-hidden="true" style={{'--bg-color': color} as CSSProperties}>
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
