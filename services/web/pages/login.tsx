import { Alert, Box, Button, Card, CardContent, TextField, Typography } from '@mui/material';
import { useRouter } from 'next/router';
import { useState, type FormEvent } from 'react';
import { QrCode } from '../components/QrCode';
import { ApiError, confirmMfaEnrol, login, logout, sendMfa, setCsrfToken, startMfaEnrol, type MfaEnrolment } from '../lib/api';
import { useAuth } from '../lib/auth';

/** Only same-site paths are allowed as the page to return to. */
function safeNext(q: unknown): string {
  return typeof q === 'string' && q.startsWith('/') && !q.startsWith('//') ? q : '/';
}

/** The base32 key in groups of four, as authenticator apps show it. */
const groupKey = (k: string) => (k.match(/.{1,4}/g) ?? []).join(' ');

/*
 * Steps: password, then either the authenticator code (mfa) or, for a user
 * who must use MFA but has none linked, the administrator's setup code (setup)
 * followed by scanning the new secret and proving it with a code (scan).
 */
type Step = 'password' | 'mfa' | 'setup' | 'scan';

const MESSAGES: Record<string, string> = {
  ACCOUNT_LOCKED: 'The account is locked after too many failed attempts. Try again in 15 minutes or ask an administrator.',
  INVALID_CREDENTIALS: 'Wrong username or password.',
  INVALID_MFA: 'Wrong code. Check that the time on the phone is right, then enter the code the app shows now.',
  MFA_CODE_USED: 'That code has already been used. Wait for the app to show a new code, then enter it.',
  INVALID_SETUP_CODE: 'Wrong setup code. Check it with your administrator. Five wrong attempts lock the account for 15 minutes.',
  MFA_SETUP_CODE_MISSING: 'There is no valid setup code for this account, or it has been replaced. Ask an administrator for a new one.',
  MFA_UNAVAILABLE: 'MFA is not configured on the server. Tell the system administrator.',
};

/** Answers that mean the half-finished login is gone, so the user starts again. */
const START_OVER = ['UNAUTHENTICATED', 'ACCOUNT_LOCKED', 'MFA_NOT_PENDING', 'MFA_SETUP_CODE_MISSING'];

export default function LoginPage() {
  const router = useRouter();
  const { setMe } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setupCode, setSetupCode] = useState('');
  const [enrol, setEnrol] = useState<MfaEnrolment | null>(null);
  const [step, setStep] = useState<Step>('password');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const startOver = async () => {
    await logout().catch(() => {});
    setStep('password');
    setCode('');
    setSetupCode('');
    setEnrol(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (step === 'password') {
        const r = await login(username, password);
        setPassword('');
        if (r.mfaRequired) {
          setCsrfToken(r.csrfToken);
          setStep(r.mfaSetupRequired === true ? 'setup' : 'mfa');
          return;
        }
        setMe(r);
      } else if (step === 'setup') {
        setEnrol(await startMfaEnrol(setupCode));
        setSetupCode('');
        setStep('scan');
        return;
      } else if (step === 'scan') {
        setMe(await confirmMfaEnrol(code));
      } else {
        setMe(await sendMfa(code));
      }
      await router.replace(safeNext(router.query.next));
    } catch (err) {
      const c = err instanceof ApiError ? err.code : '';
      setError(MESSAGES[c] ?? `Login failed: ${(err as Error).message}`);
      setCode('');
      if (step !== 'password' && START_OVER.includes(c)) {
        setStep('password');
        setEnrol(null);
      }
    } finally {
      setBusy(false);
    }
  };

  const codeField = (
    <TextField
      label="Authenticator code"
      value={code}
      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
      autoComplete="one-time-code"
      inputProps={{ inputMode: 'numeric', pattern: '[0-9]{6}' }}
      autoFocus={step === 'mfa'}
      required
    />
  );

  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', bgcolor: 'background.default', p: 2 }}>
      <Card sx={{ width: '100%', maxWidth: step === 'scan' ? 460 : 380 }}>
        <CardContent component="form" onSubmit={(e) => void submit(e)} sx={{ display: 'grid', gap: 2 }}>
          <Typography variant="h5" component="h1">
            IGPMS
          </Typography>
          {step === 'password' && (
            <>
              <Typography variant="body2" color="text.secondary">
                Gas protection and monitoring. Supervisory only: the safety system acts on its own.
              </Typography>
              <TextField label="Username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus required />
              <TextField label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </>
          )}
          {step === 'mfa' && codeField}
          {step === 'setup' && (
            <>
              <Typography variant="h6" component="h2">
                Set up MFA
              </Typography>
              <Typography variant="body2">
                This account needs an authenticator app, and none is linked yet. Enter the setup code your administrator gave you.
              </Typography>
              <TextField
                label="Setup code"
                value={setupCode}
                onChange={(e) => setSetupCode(e.target.value.toUpperCase())}
                placeholder="XXXX-XXXX-XXXX"
                autoComplete="off"
                inputProps={{ spellCheck: false, style: { fontFamily: 'monospace', letterSpacing: '0.1em' } }}
                autoFocus
                required
              />
            </>
          )}
          {step === 'scan' && enrol !== null && (
            <>
              <Typography variant="h6" component="h2">
                Link your authenticator
              </Typography>
              <Typography variant="body2" component="ol" sx={{ pl: 2.5, m: 0, display: 'grid', gap: 0.5 }}>
                <li>Open an authenticator app on your phone and add an account by scanning this code.</li>
                <li>Enter the 6-digit code the app then shows.</li>
              </Typography>
              <Box sx={{ display: 'grid', placeItems: 'center' }}>
                <QrCode text={enrol.uri} label={`QR code for ${enrol.issuer}, account ${enrol.account}`} />
              </Box>
              <Typography variant="body2" color="text.secondary">
                Cannot scan? Add the account by hand: name {enrol.issuer} ({enrol.account}), time-based, key{' '}
                <Box component="span" data-testid="mfa-key" sx={{ fontFamily: 'monospace', color: 'text.primary', whiteSpace: 'nowrap', userSelect: 'all' }}>
                  {groupKey(enrol.secret)}
                </Box>
              </Typography>
              {codeField}
            </>
          )}
          {error !== null && <Alert severity="error">{error}</Alert>}
          <Button type="submit" variant="contained" disabled={busy}>
            {step === 'password' ? 'Log in' : step === 'setup' ? 'Continue' : step === 'scan' ? 'Link and log in' : 'Confirm code'}
          </Button>
          {step !== 'password' && (
            <Button onClick={() => void startOver()} disabled={busy}>
              Start again
            </Button>
          )}
        </CardContent>
      </Card>
    </Box>
  );
}
