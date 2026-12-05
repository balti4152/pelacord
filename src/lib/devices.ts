import type {VoiceParticipant} from '@/types';

/**
 * Varios dispositivos de una misma cuenta.
 *
 * La PC entra a la malla con el id de la cuenta. Un dispositivo extra (el celular) entra como
 * `<cuenta>~<dispositivo>`: el servidor lo deja convivir con la sesión de la PC y acá se lo
 * reconoce como la misma persona. En la llamada cada dispositivo es una entrada propia, numerada
 * por orden de llegada ("balti", "balti 2").
 */

/** La cuenta a la que pertenece un peerId (sin el sufijo del dispositivo). */
export function accountOfPeer(id: string): string {
	const cut = id.indexOf('~');
	return cut < 0 ? id : id.slice(0, cut);
}

/** ¿Es un dispositivo extra (no el id principal de la cuenta)? */
export function isExtraDevice(id: string): boolean {
	return id.includes('~');
}

/** Cuándo entró a la llamada, sacado de su voiceSession (`<sesión>:<entrada>`). */
function joinedAtOf(participant: VoiceParticipant): number {
	const value = Number(participant.voiceSession?.split(':')[1]);
	return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * Numera los dispositivos de una misma cuenta dentro de un canal: el que entró primero queda con
 * su nombre y los siguientes llevan " 2", " 3"... No cambia el orden de la lista.
 */
export function numberDevices(participants: VoiceParticipant[]): VoiceParticipant[] {
	const groups = new Map<string, VoiceParticipant[]>();
	for (const participant of participants) {
		const account = accountOfPeer(participant.id);
		groups.set(account, [...(groups.get(account) ?? []), participant]);
	}
	const labels = new Map<string, string>();
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const ordered = [...group].sort((a, b) => joinedAtOf(a) - joinedAtOf(b) || a.id.localeCompare(b.id));
		ordered.forEach((participant, index) => {
			if (index > 0) labels.set(participant.id, `${participant.name} ${index + 1}`);
		});
	}
	if (labels.size === 0) return participants;
	return participants.map((participant) => (labels.has(participant.id) ? {...participant, name: labels.get(participant.id)!} : participant));
}
