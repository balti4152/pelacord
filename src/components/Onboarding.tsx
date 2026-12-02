import {type FormEvent, useEffect, useState} from 'react';
import logo from '@/assets/logo.png';
import {getDesktopTransport} from '@/lib/desktop';
import {adoptAccount, confirmName, getIdentity, hasChosenName} from '@/lib/identity';
import {useStore} from '@/state/store';

/** El nombre que ya usaba (si tenía) como sugerencia de usuario: sin espacios ni símbolos raros. */
function suggestedUsername(): string {
	if (!hasChosenName()) return '';
	return getIdentity().name.normalize('NFKC').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 24);
}

/**
 * Pantalla de entrada. En la app de escritorio se crea una cuenta (mail, usuario y contraseña,
 * sin verificar el mail) o se entra con una que ya existe: así la misma cuenta sirve en cualquier
 * equipo. En el navegador, sin servidor, se pide sólo el nombre como antes.
 */
export function Onboarding(): JSX.Element {
	const transport = getDesktopTransport();
	if (!transport?.registerAccount) return <NameOnly />;
	return <AccountForm />;
}

function AccountForm(): JSX.Element {
	const transport = getDesktopTransport()!;
	const [mode, setMode] = useState<'register' | 'login'>('register');
	const [email, setEmail] = useState('');
	const [username, setUsername] = useState(suggestedUsername);
	const [password, setPassword] = useState('');
	const [login, setLogin] = useState('');
	const [invite, setInvite] = useState('');
	const [needsInvite, setNeedsInvite] = useState(true);
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		void transport.getAccount?.().then((value) => setNeedsInvite(!value.hasKey)).catch(() => {});
	}, [transport]);

	async function submit(event: FormEvent): Promise<void> {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError('');
		const identity = getIdentity();
		const result = mode === 'register'
			? await transport.registerAccount!({invite, email, username, password, id: identity.id, color: identity.color})
			: await transport.loginAccount!({login, password});
		setBusy(false);
		if (!result.ok) {
			setError(result.error);
			return;
		}
		adoptAccount(result.account);
		// El id de la sesión puede haber cambiado (entraste con una cuenta de otro equipo): se
		// recarga para que toda la app arranque con la identidad de la cuenta.
		window.location.reload();
	}

	const registering = mode === 'register';
	const ready = registering
		? email.trim() && username.trim() && password.length >= 6 && (!needsInvite || invite.trim())
		: login.trim() && password;

	return (
		<div className="onboarding">
			<form className="onboarding-card" onSubmit={(event) => void submit(event)}>
				<img className="onboarding-logo-img" src={logo} alt="Pelacord" />
				<h1>{registering ? 'Creá tu cuenta' : 'Entrá a tu cuenta'}</h1>
				<p>{registering ? 'La misma cuenta te sirve en cualquier PC.' : 'Con tu mail o tu usuario.'}</p>
				{registering ? (
					<>
						<input className="input" type="email" placeholder="Mail" autoComplete="email" value={email} autoFocus maxLength={254} onChange={(event) => setEmail(event.target.value)} />
						<input className="input" placeholder="Usuario" autoComplete="username" value={username} maxLength={24} onChange={(event) => setUsername(event.target.value)} />
					</>
				) : (
					<input className="input" placeholder="Mail o usuario" autoComplete="username" value={login} autoFocus maxLength={254} onChange={(event) => setLogin(event.target.value)} />
				)}
				<input className="input" type="password" placeholder={registering ? 'Contraseña (6 o más caracteres)' : 'Contraseña'} autoComplete={registering ? 'new-password' : 'current-password'} value={password} maxLength={200} onChange={(event) => setPassword(event.target.value)} />
				{registering && needsInvite && (
					<input className="input" type="password" placeholder="Código de invitación" autoComplete="off" value={invite} onChange={(event) => setInvite(event.target.value)} />
				)}
				{error && <span className="onboarding-error" role="alert">{error}</span>}
				<button type="submit" className="button primary full" disabled={!ready || busy}>
					{busy ? 'Un momento…' : registering ? 'Crear cuenta' : 'Entrar'}
				</button>
				<button type="button" className="onboarding-switch" onClick={() => { setMode(registering ? 'login' : 'register'); setError(''); }}>
					{registering ? 'Ya tengo cuenta' : 'Crear una cuenta nueva'}
				</button>
			</form>
		</div>
	);
}

/** Sin app de escritorio (navegador): sólo el nombre, como antes. */
function NameOnly(): JSX.Element {
	const {updateProfile} = useStore();
	const [name, setName] = useState('');

	function submit(event: FormEvent): void {
		event.preventDefault();
		const next = confirmName(getIdentity(), name);
		updateProfile({name: next.name});
	}

	return (
		<div className="onboarding">
			<form className="onboarding-card" onSubmit={submit}>
				<img className="onboarding-logo-img" src={logo} alt="Pelacord" />
				<h1>Bienvenido a Pelacord</h1>
				<input className="input" placeholder="Tu nombre" value={name} autoFocus maxLength={32} onChange={(event) => setName(event.target.value)} />
				<button type="submit" className="button primary full" disabled={!name.trim()}>
					Entrar
				</button>
			</form>
		</div>
	);
}
