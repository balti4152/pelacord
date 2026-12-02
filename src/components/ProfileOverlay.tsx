import {useEffect, useRef} from 'react';
import {particleUrl} from '@/lib/particleImages';
import type {ParticleDirection} from '@/types';

/** Cantidad por defecto de cada efecto (se puede cambiar desde la galería). */
const DEFAULT_COUNT: Record<string, number> = {
	hearts: 6,
	arcane: 9,
	poison: 7,
	celestial: 9,
	inferno: 14,
	void: 9,
	frost: 9,
	royal: 8,
	nature: 7,
	custom: 8,
};

type Shape = 'heart' | 'sparkle' | 'bubble' | 'star' | 'ember' | 'flake' | 'leaf' | 'image';

/** Cómo se ve y se mueve cada efecto. */
const LOOK: Record<string, {shape: Shape; color: string; glow: number; sway: number; spin: number; twinkle: boolean; additive: boolean}> = {
	hearts: {shape: 'heart', color: '#ff5c8a', glow: 8, sway: 14, spin: 0.4, twinkle: false, additive: false},
	arcane: {shape: 'sparkle', color: '#b794ff', glow: 12, sway: 10, spin: 1.2, twinkle: true, additive: true},
	poison: {shape: 'bubble', color: '#74e36b', glow: 6, sway: 8, spin: 0, twinkle: false, additive: false},
	celestial: {shape: 'star', color: '#ffe7a3', glow: 12, sway: 6, spin: 0.6, twinkle: true, additive: true},
	inferno: {shape: 'ember', color: '#ff7a2f', glow: 14, sway: 18, spin: 0, twinkle: true, additive: true},
	void: {shape: 'star', color: '#8b5cf6', glow: 16, sway: 10, spin: 0.8, twinkle: true, additive: true},
	frost: {shape: 'flake', color: '#cdefff', glow: 8, sway: 16, spin: 0.7, twinkle: false, additive: false},
	royal: {shape: 'star', color: '#ffcf4a', glow: 12, sway: 6, spin: 0.5, twinkle: true, additive: true},
	nature: {shape: 'leaf', color: '#7bd88f', glow: 4, sway: 22, spin: 1.4, twinkle: false, additive: false},
	custom: {shape: 'image', color: '#ffffff', glow: 0, sway: 10, spin: 0.5, twinkle: false, additive: false},
};

/** Duración base del recorrido (con velocidad 1). */
const TRAVEL_SECONDS = 4.6;
/** Tamaño base de una partícula con tamaño 1. */
const BASE_SIZE = 20;

interface Particle {
	/** Avance a lo largo del recorrido (0 = recién nace, 1 = salió). */
	progress: number;
	/** Posición en el eje perpendicular (0 a 1). */
	lane: number;
	scale: number;
	phase: number;
	spin: number;
	rotation: number;
}

function drawShape(ctx: CanvasRenderingContext2D, shape: Shape, size: number, image: HTMLCanvasElement | HTMLImageElement | null): void {
	const r = size / 2;
	ctx.beginPath();
	switch (shape) {
		case 'heart': {
			const s = size / 32;
			ctx.moveTo(0, 10 * s);
			ctx.bezierCurveTo(-16 * s, -1 * s, -9 * s, -15 * s, 0, -6 * s);
			ctx.bezierCurveTo(9 * s, -15 * s, 16 * s, -1 * s, 0, 10 * s);
			ctx.fill();
			break;
		}
		case 'sparkle': {
			// Destello de 4 puntas.
			for (let i = 0; i < 8; i++) {
				const radius = i % 2 === 0 ? r : r * 0.22;
				const angle = (Math.PI / 4) * i - Math.PI / 2;
				ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
			}
			ctx.closePath();
			ctx.fill();
			break;
		}
		case 'star': {
			for (let i = 0; i < 10; i++) {
				const radius = i % 2 === 0 ? r : r * 0.45;
				const angle = (Math.PI / 5) * i - Math.PI / 2;
				ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
			}
			ctx.closePath();
			ctx.fill();
			break;
		}
		case 'bubble': {
			ctx.arc(0, 0, r * 0.8, 0, Math.PI * 2);
			ctx.lineWidth = Math.max(1, size / 12);
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(-r * 0.28, -r * 0.28, r * 0.16, 0, Math.PI * 2);
			ctx.fill();
			break;
		}
		case 'ember': {
			const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
			gradient.addColorStop(0, '#fff6d6');
			gradient.addColorStop(0.35, ctx.fillStyle as string);
			gradient.addColorStop(1, 'transparent');
			ctx.fillStyle = gradient;
			ctx.arc(0, 0, r, 0, Math.PI * 2);
			ctx.fill();
			break;
		}
		case 'flake': {
			ctx.lineWidth = Math.max(1, size / 14);
			ctx.lineCap = 'round';
			for (let i = 0; i < 6; i++) {
				const angle = (Math.PI / 3) * i;
				const x = Math.cos(angle) * r;
				const y = Math.sin(angle) * r;
				ctx.moveTo(0, 0);
				ctx.lineTo(x, y);
				// Ramitas
				const bx = Math.cos(angle) * r * 0.55;
				const by = Math.sin(angle) * r * 0.55;
				ctx.moveTo(bx, by);
				ctx.lineTo(bx + Math.cos(angle + 0.7) * r * 0.3, by + Math.sin(angle + 0.7) * r * 0.3);
				ctx.moveTo(bx, by);
				ctx.lineTo(bx + Math.cos(angle - 0.7) * r * 0.3, by + Math.sin(angle - 0.7) * r * 0.3);
			}
			ctx.stroke();
			break;
		}
		case 'leaf': {
			ctx.moveTo(0, -r);
			ctx.quadraticCurveTo(r * 0.9, 0, 0, r);
			ctx.quadraticCurveTo(-r * 0.9, 0, 0, -r);
			ctx.fill();
			ctx.beginPath();
			ctx.strokeStyle = 'rgba(0,0,0,0.25)';
			ctx.lineWidth = Math.max(1, size / 18);
			ctx.moveTo(0, -r * 0.8);
			ctx.lineTo(0, r * 0.8);
			ctx.stroke();
			break;
		}
		case 'image': {
			if (image) ctx.drawImage(image, -r, -r, size, size);
			break;
		}
	}
}

/** La imagen propia teñida con el color elegido (si no se pidió el color original). */
function tintImage(image: HTMLImageElement, color: string): HTMLCanvasElement {
	const canvas = document.createElement('canvas');
	canvas.width = 64;
	canvas.height = 64;
	const ctx = canvas.getContext('2d')!;
	ctx.drawImage(image, 0, 0, 64, 64);
	ctx.globalCompositeOperation = 'source-atop';
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 64, 64);
	return canvas;
}

/**
 * Efecto animado del perfil, dibujado en un canvas.
 *
 * Antes eran elementos con animaciones de CSS (se veían rígidos y repetidos). Ahora cada partícula
 * tiene su propio balanceo, giro y brillo, y se desvanece al final de su vida. Mantiene las mismas
 * opciones: color (o el original de la imagen), dirección, tamaño, cantidad, velocidad y vida.
 * Se frena sola cuando no se ve (fuera de pantalla) y respeta "sin animaciones".
 */
export function ProfileOverlay({
	effect,
	color,
	particle,
	imageId,
	direction = 'up',
	size,
	count,
	speed = 1,
	life = 1,
	original = false,
}: {
	effect?: string;
	color?: string;
	particle?: string;
	imageId?: string;
	direction?: ParticleDirection;
	size?: number;
	count?: number;
	speed?: number;
	life?: number;
	original?: boolean;
}): JSX.Element | null {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	// La imagen propia tiene prioridad; si no, se usa la partícula incluida elegida.
	const image = particle ?? particleUrl(imageId);
	const active = Boolean(effect && effect !== 'none' && LOOK[effect] && !(effect === 'custom' && !image));

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!active || !canvas || !effect) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const look = LOOK[effect];
		const tint = color || look.color;
		const total = Math.max(1, Math.min(30, Math.round(count ?? DEFAULT_COUNT[effect] ?? 6)));
		const travel = TRAVEL_SECONDS / Math.max(0.2, Math.min(4, speed));
		const alive = Math.max(0.2, Math.min(1, life));
		const baseSize = BASE_SIZE * Math.max(0.3, Math.min(3, size ?? 1));
		const dir = direction ?? 'up';

		let sprite: HTMLCanvasElement | HTMLImageElement | null = null;
		if (look.shape === 'image' && image) {
			const img = new Image();
			img.crossOrigin = 'anonymous';
			img.onload = () => {
				try {
					sprite = original ? img : tintImage(img, tint);
				} catch {
					sprite = img;
				}
			};
			img.src = image;
		}

		// Arrancan repartidas a lo largo del recorrido, así no aparecen todas juntas.
		const particles: Particle[] = Array.from({length: total}, (_, index) => ({
			progress: index / total,
			lane: Math.random(),
			scale: 0.7 + Math.random() * 0.6,
			phase: Math.random() * Math.PI * 2,
			spin: (Math.random() - 0.5) * 2,
			rotation: Math.random() * Math.PI * 2,
		}));

		let width = 0;
		let height = 0;
		const resize = () => {
			const rect = canvas.getBoundingClientRect();
			const ratio = Math.min(2, window.devicePixelRatio || 1);
			width = rect.width;
			height = rect.height;
			canvas.width = Math.max(1, Math.round(width * ratio));
			canvas.height = Math.max(1, Math.round(height * ratio));
			ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
		};
		resize();
		const observer = new ResizeObserver(resize);
		observer.observe(canvas);

		let visible = true;
		const io = new IntersectionObserver(([entry]) => {
			visible = entry.isIntersecting;
		});
		io.observe(canvas);

		const reduced = document.body.classList.contains('no-cosmetic-anim') || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		let frame = 0;
		let last = performance.now();
		const loop = (now: number) => {
			frame = requestAnimationFrame(loop);
			const dt = Math.min(0.05, (now - last) / 1000);
			last = now;
			if (!visible || width === 0) return;
			ctx.clearRect(0, 0, width, height);
			ctx.globalCompositeOperation = look.additive ? 'lighter' : 'source-over';
			const t = now / 1000;
			for (const p of particles) {
				if (!reduced) {
					p.progress += dt / travel;
					p.rotation += p.spin * look.spin * dt;
				}
				if (p.progress >= 1) {
					p.progress -= 1;
					p.lane = Math.random();
					p.scale = 0.7 + Math.random() * 0.6;
				}
				// Vida: se desvanece al llegar a su fin; también entra suave.
				const fadeIn = Math.min(1, p.progress / 0.12);
				const fadeOut = p.progress < alive ? Math.min(1, (alive - p.progress) / 0.15) : 0;
				let opacity = fadeIn * fadeOut;
				if (look.twinkle) opacity *= 0.65 + 0.35 * Math.sin(t * 5 + p.phase);
				if (opacity <= 0.01) continue;
				const particleSize = baseSize * p.scale;
				const sway = Math.sin(t * 1.6 + p.phase) * look.sway;
				const span = (dir === 'up' || dir === 'down' ? height : width) + particleSize * 2;
				const along = -particleSize + p.progress * span;
				let x: number;
				let y: number;
				if (dir === 'up') {
					x = p.lane * width + sway;
					y = height + particleSize - along;
				} else if (dir === 'down') {
					x = p.lane * width + sway;
					y = along - particleSize;
				} else if (dir === 'right') {
					x = along - particleSize;
					y = p.lane * height + sway;
				} else {
					x = width + particleSize - along;
					y = p.lane * height + sway;
				}
				ctx.save();
				ctx.translate(x, y);
				ctx.rotate(p.rotation);
				ctx.globalAlpha = opacity;
				ctx.fillStyle = tint;
				ctx.strokeStyle = tint;
				if (look.glow > 0) {
					ctx.shadowColor = tint;
					ctx.shadowBlur = look.glow;
				}
				drawShape(ctx, look.shape, particleSize, sprite);
				ctx.restore();
			}
		};
		frame = requestAnimationFrame(loop);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			io.disconnect();
		};
	}, [active, effect, color, image, direction, size, count, speed, life, original]);

	if (!active) return null;
	return <canvas ref={canvasRef} className={`profile-overlay is-canvas is-${effect}`} aria-hidden="true" />;
}
