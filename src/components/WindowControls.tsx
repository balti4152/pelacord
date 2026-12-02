import {Copy, Minus, Square, X} from 'lucide-react';
import {useEffect, useState} from 'react';
import {getDesktopTransport} from '@/lib/desktop';

/**
 * Minimizar, maximizar y cerrar, dibujados por la app (la ventana no tiene barra de título).
 * Cerrar hace lo mismo que la X de Windows: la app queda en la bandeja.
 * También deja una franja arriba de todo para arrastrar la ventana.
 */
export function WindowControls(): JSX.Element | null {
	const transport = getDesktopTransport();
	const [maximized, setMaximized] = useState(false);

	useEffect(() => {
		if (!transport?.windowControl) return;
		void transport.isMaximized?.().then(setMaximized).catch(() => {});
		return transport.onWindowState?.((state) => setMaximized(state.maximized));
	}, [transport]);

	if (!transport?.windowControl) return null;
	const control = (action: 'minimize' | 'maximize' | 'close') => transport.windowControl?.(action);

	return (
		<>
			<div className="window-drag-strip" aria-hidden="true" />
			<div className="window-controls" role="group" aria-label="Ventana">
				<button type="button" className="window-control" aria-label="Minimizar" title="Minimizar" onClick={() => control('minimize')}>
					<Minus size={15} strokeWidth={1.6} />
				</button>
				<button type="button" className="window-control" aria-label={maximized ? 'Restaurar' : 'Maximizar'} title={maximized ? 'Restaurar' : 'Maximizar'} onClick={() => control('maximize')}>
					{maximized ? <Copy size={13} strokeWidth={1.6} /> : <Square size={12} strokeWidth={1.6} />}
				</button>
				<button type="button" className="window-control is-close" aria-label="Cerrar" title="Cerrar" onClick={() => control('close')}>
					<X size={16} strokeWidth={1.6} />
				</button>
			</div>
		</>
	);
}
