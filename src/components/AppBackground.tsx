import {lazy, Suspense, useEffect, useState, type ComponentType, type CSSProperties} from 'react';
import {backgroundProps, type BackgroundKind, type BackgroundSettings} from '@/lib/backgrounds';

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
export function AppBackground({background, animated, paused, variant = 'hero'}: {
	background: BackgroundSettings;
	animated: boolean;
	paused?: boolean;
	variant?: 'hero' | 'app';
}): JSX.Element {
	const hidden = useDocumentHidden();
	// Sólo para probar (capturas con la ventana tapada): localStorage 'pelacord.debug.bg' = '1'.
	const force = typeof localStorage !== 'undefined' && localStorage.getItem('pelacord.debug.bg') === '1';
	const live = animated && !paused && (!hidden || force);
	const Component = COMPONENTS[background.kind];
	// Cambiar de tipo remonta el componente; cambiar color o velocidad sólo le cambia los props.
	return (
		<div className={`app-background is-${variant}`} aria-hidden="true" style={{'--bg-color': background.color} as CSSProperties}>
			<div className="app-background-glow" />
			{live && (
				<Suspense fallback={null}>
					<div className="app-background-canvas" key={background.kind}>
						<Component {...backgroundProps(background)} />
					</div>
				</Suspense>
			)}
			<div className="app-background-veil" />
		</div>
	);
}
