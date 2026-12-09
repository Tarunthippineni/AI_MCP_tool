import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, Sparkles, UserPlus } from 'lucide-react';
import { useAuthSession } from '../store/appStore.js';

type AuthMode = 'password' | 'pin' | 'register';

export function LoginScreen() {
  const { login, loginWithPin, register, authNotice } = useAuthSession();
  const [mode, setMode] = useState<AuthMode>('password');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regName, setRegName] = useState('');
  const [regRole, setRegRole] = useState('AI Engineer');
  const [regPassword, setRegPassword] = useState('');
  const [regPin, setRegPin] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');

    if (mode === 'password') {
      if (!identifier.trim() || !password) {
        setError('Please enter both your email/username and password.');
        return;
      }
    } else if (mode === 'pin') {
      if (pin.trim().length < 4 || pin.trim().length > 12) {
        setError('Please enter a Quick-Unlock PIN between 4 and 12 characters.');
        return;
      }
    } else {
      if (regName.trim().length < 2) {
        setError('Please enter your full name (at least 2 characters).');
        return;
      }
      if (regUsername.trim().length < 2) {
        setError('Please choose a username (at least 2 characters).');
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(regEmail.trim())) {
        setError('Please enter a valid email address (for example, name@domain.com).');
        return;
      }
      if (regPassword.length < 6) {
        setError('Password must be at least 6 characters long.');
        return;
      }
      if (regPin.trim() && (regPin.trim().length < 4 || regPin.trim().length > 12)) {
        setError('Optional Quick-Unlock PIN must be between 4 and 12 characters.');
        return;
      }
    }

    setBusy(true);
    try {
      if (mode === 'password') {
        await login(identifier, password);
      } else if (mode === 'pin') {
        await loginWithPin(pin, identifier || undefined);
      } else {
        await register({
          email: regEmail,
          username: regUsername,
          name: regName,
          role: regRole,
          password: regPassword,
          ...(regPin.trim() ? { pin: regPin.trim() } : {}),
        });
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not complete authentication. Please check your details and try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  const fillDemo = () => {
    setMode('password');
    setIdentifier('admin@workspace.local');
    setPassword('admin1234');
    setError('');
  };

  return (
    <div className="ai-login-screen">
      <div className="ai-login-card" role="region" aria-label="Workspace Authentication">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span className="advisor-badge-icon" style={{ width: 40, height: 40, borderRadius: 12 }}>
            <Sparkles size={19} />
          </span>
          <div>
            <h1 style={{ margin: 0, fontSize: 19, fontWeight: 700 }}>
              Integration Assistance
            </h1>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              AES-256-GCM Encrypted Credential Vault · <code>./.secure/</code>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`no-pill-btn${mode === 'password' ? ' no-pill-btn-dark' : ''}`}
            style={{ padding: '6px 12px', fontSize: 12 }}
            onClick={() => {
              setMode('password');
              setError('');
            }}
          >
            <Lock size={13} /> Password Login
          </button>
          <button
            type="button"
            className={`no-pill-btn${mode === 'pin' ? ' no-pill-btn-dark' : ''}`}
            style={{ padding: '6px 12px', fontSize: 12 }}
            onClick={() => {
              setMode('pin');
              setError('');
            }}
          >
            <KeyRound size={13} /> Local PIN
          </button>
          <button
            type="button"
            className={`no-pill-btn${mode === 'register' ? ' no-pill-btn-dark' : ''}`}
            style={{ padding: '6px 12px', fontSize: 12 }}
            onClick={() => {
              setMode('register');
              setError('');
            }}
          >
            <UserPlus size={13} /> Create Account
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {mode === 'password' ? (
            <>
              <div>
                <label htmlFor="login-identifier" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Email or Username
                </label>
                <input
                  id="login-identifier"
                  type="text"
                  className="no-input"
                  placeholder="admin@workspace.local"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  autoComplete="username"
                />
              </div>

              <div>
                <label htmlFor="login-password" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Password
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    id="login-password"
                    type={showPass ? 'text' : 'password'}
                    className="no-input"
                    style={{ paddingRight: 38 }}
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    aria-label={showPass ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPass((s) => !s)}
                    style={{
                      position: 'absolute',
                      right: 10,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      border: 'none',
                      background: 'none',
                      color: 'var(--text-muted)',
                      cursor: 'pointer',
                    }}
                  >
                    {showPass ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </div>
            </>
          ) : null}

          {mode === 'pin' ? (
            <>
              <div>
                <label htmlFor="pin-identifier" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Email or Username (optional for local single-user)
                </label>
                <input
                  id="pin-identifier"
                  type="text"
                  className="no-input"
                  placeholder="admin"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="pin-code" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Local Quick-Unlock PIN
                </label>
                <input
                  id="pin-code"
                  type="password"
                  className="no-input"
                  placeholder="Enter 4–12 digit PIN (demo: 1234)"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                />
              </div>
            </>
          ) : null}

          {mode === 'register' ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label htmlFor="reg-name" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Full Name
                  </label>
                  <input
                    id="reg-name"
                    type="text"
                    className="no-input"
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="reg-username" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Username
                  </label>
                  <input
                    id="reg-username"
                    type="text"
                    className="no-input"
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label htmlFor="reg-email" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Email
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    className="no-input"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="reg-role" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Role / Title
                  </label>
                  <input
                    id="reg-role"
                    type="text"
                    className="no-input"
                    value={regRole}
                    onChange={(e) => setRegRole(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label htmlFor="reg-password" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Password (min 6 chars)
                  </label>
                  <input
                    id="reg-password"
                    type="password"
                    className="no-input"
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="reg-pin" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Quick-Unlock PIN (optional)
                  </label>
                  <input
                    id="reg-pin"
                    type="password"
                    className="no-input"
                    value={regPin}
                    onChange={(e) => setRegPin(e.target.value)}
                  />
                </div>
              </div>
            </>
          ) : null}

          {error || authNotice ? (
            <div
              role="alert"
              style={{
                fontSize: 12.5,
                fontWeight: 600,
                color: '#B91C1C',
                background: '#FDF1EE',
                border: '1px solid #F2C9C1',
                borderRadius: 12,
                padding: '8px 12px',
              }}
            >
              {error || authNotice}
            </div>
          ) : null}

          <button
            type="submit"
            className="no-pill-btn no-pill-btn-vermilion"
            disabled={busy}
            style={{ width: '100%', padding: '10px 16px', marginTop: 2 }}
          >
            {busy
              ? 'Authenticating...'
              : mode === 'register'
                ? 'Create Encrypted Account'
                : mode === 'pin'
                  ? 'Unlock Workspace'
                  : 'Sign In to Workspace'}
          </button>
        </form>

        <div
          className="no-tile"
          style={{
            padding: '10px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
            <ShieldCheck size={14} color="#0F8A4B" />
            Default Demo: <code>admin@workspace.local</code> / <code>admin1234</code> · PIN <code>1234</code>
          </span>
          <button
            type="button"
            className="no-pill-btn"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={fillDemo}
          >
            Fill Demo
          </button>
        </div>
      </div>
    </div>
  );
}
