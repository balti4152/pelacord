import {collection, deleteField, doc, onSnapshot, setDoc} from 'firebase/firestore';
import {getDb} from '@/lib/firebase';
import type {Member} from '@/types';

/**
 * Directorio de perfiles del grupo: `presence/{memberId}` en Firestore.
 *
 * El perfil propio y la lista de "Desconectados" vivían sólo en la PC donde se usaron. Entrando
 * a tu cuenta desde otra compu aparecías sin foto y solo, hasta que los demás se conectaban.
 * Acá cada uno deja una copia chica de su perfil (nombre, color, textos y las URLs del servidor
 * de sus imágenes, que se ven aunque esa PC esté apagada), y cualquier PC la baja al iniciar.
 *
 * Sólo se guardan URLs del servidor (`/assets/`): las P2P (`/file/`) dependen de que la PC del
 * dueño esté prendida y en otra red no sirven.
 */

const COLLECTION = 'presence';

/** Campos del perfil que viajan (todo lo demás es local: cachés, P2P, ajustes). */
const TEXT_KEYS = [
	'name',
	'avatarColor',
	'bannerColor',
	'bio',
	'effect',
	'decoration',
	'decorationColor',
	'profileEffect',
	'profileEffectColor',
	'decoImage',
	'particleImage',
	'particleDirection',
] as const;
const NUMBER_KEYS = ['particleSize', 'particleCount', 'decoSize', 'particleSpeed', 'particleLife', 'profileVersion'] as const;
const URL_KEYS = ['avatarUrl', 'bannerUrl', 'customDeco', 'customParticle'] as const;

export type StoredProfile = Partial<Pick<Member,
	(typeof TEXT_KEYS)[number] | (typeof NUMBER_KEYS)[number] | (typeof URL_KEYS)[number] | 'avatarCrop' | 'particleOriginal'
>> & {id: string; updatedAt?: number};

export function isServerAssetUrl(url: unknown): url is string {
	return typeof url === 'string' && /^https?:\/\/[^/]+\/assets\/[\w-]+\/[a-z]+/i.test(url);
}

/** Lo que se sube del perfil propio. */
export function profileForDirectory(me: Member): StoredProfile {
	const out: Record<string, unknown> = {id: me.id};
	for (const key of TEXT_KEYS) if (typeof me[key] === 'string') out[key] = me[key];
	for (const key of NUMBER_KEYS) if (typeof me[key] === 'number' && Number.isFinite(me[key])) out[key] = me[key];
	for (const key of URL_KEYS) if (isServerAssetUrl(me[key])) out[key] = me[key];
	if (me.avatarCrop) out.avatarCrop = {...me.avatarCrop};
	if (typeof me.particleOriginal === 'boolean') out.particleOriginal = me.particleOriginal;
	return out as StoredProfile;
}

/** Limpia un documento que llega (puede venir de cualquier versión de la app). */
function readProfile(id: string, value: Record<string, unknown>): StoredProfile | null {
	if (typeof value.name !== 'string' || !value.name.trim()) return null;
	const out: Record<string, unknown> = {id};
	for (const key of TEXT_KEYS) if (typeof value[key] === 'string') out[key] = (value[key] as string).slice(0, 2000);
	for (const key of NUMBER_KEYS) if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
	for (const key of URL_KEYS) if (isServerAssetUrl(value[key])) out[key] = value[key];
	const crop = value.avatarCrop as Record<string, unknown> | undefined;
	if (crop && typeof crop === 'object' && ['zoom', 'x', 'y'].every((key) => typeof crop[key] === 'number')) out.avatarCrop = crop;
	if (typeof value.particleOriginal === 'boolean') out.particleOriginal = value.particleOriginal;
	if (typeof value.updatedAt === 'number') out.updatedAt = value.updatedAt;
	return out as StoredProfile;
}

/**
 * Sube (fusionando) el perfil propio. Lo que se borró del perfil se borra también acá; una imagen
 * que todavía es P2P (no se subió al servidor) no pisa la que ya estaba guardada.
 */
export async function publishProfile(me: Member): Promise<void> {
	const db = getDb();
	if (!db || !me.id) return;
	const data: Record<string, unknown> = {...profileForDirectory(me), updatedAt: me.profileSavedAt ?? Date.now()};
	for (const key of [...TEXT_KEYS, ...NUMBER_KEYS]) if (!(key in data)) data[key] = deleteField();
	for (const key of URL_KEYS) if (!me[key]) data[key] = deleteField();
	if (!me.avatarCrop) data.avatarCrop = deleteField();
	await setDoc(doc(db, COLLECTION, me.id), data, {merge: true});
}

export function subscribeProfiles(onData: (profiles: StoredProfile[]) => void): () => void {
	const db = getDb();
	if (!db) return () => {};
	return onSnapshot(
		collection(db, COLLECTION),
		(snap) => {
			const list: StoredProfile[] = [];
			for (const entry of snap.docs) {
				const profile = readProfile(entry.id, entry.data());
				if (profile) list.push(profile);
			}
			onData(list);
		},
		(error) => console.warn('[pelacord] no se pudo leer el directorio de perfiles', error?.message ?? error),
	);
}

/** Pasa un perfil guardado a un miembro desconectado (conservando lo que ya se tenía en disco). */
export function memberFromProfile(profile: StoredProfile, previous?: Member): Member {
	const {id, updatedAt: _updatedAt, ...fields} = profile;
	return {
		...(previous ?? {}),
		...fields,
		id,
		name: profile.name ?? previous?.name ?? 'Alguien',
		tag: previous?.tag ?? '0000',
		presence: 'offline',
		avatarColor: profile.avatarColor ?? previous?.avatarColor ?? 'hsl(220, 10%, 50%)',
		accentColor: previous?.accentColor ?? 'hsl(242, 70%, 55%)',
	} as Member;
}

/**
 * Qué del perfil guardado hay que traer al perfil propio de ESTA PC (se usa cuando el guardado es
 * más nuevo que el último cambio hecho acá: una compu nueva, o un cambio hecho desde otra).
 */
export function restorePatch(me: Member, stored: StoredProfile): Partial<Member> {
	const patch: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(stored)) {
		if (key === 'id' || key === 'updatedAt' || value === undefined) continue;
		const current = (me as unknown as Record<string, unknown>)[key];
		if (JSON.stringify(current) !== JSON.stringify(value)) patch[key] = value;
	}
	// Una foto que venga del servidor ya no es P2P.
	if ('avatarUrl' in patch) patch.avatarP2P = false;
	if ('bannerUrl' in patch) patch.bannerP2P = false;
	if ('customDeco' in patch) patch.customDecoP2P = false;
	if ('customParticle' in patch) patch.customParticleP2P = false;
	return patch as Partial<Member>;
}
