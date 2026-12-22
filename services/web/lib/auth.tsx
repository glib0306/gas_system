import { useRouter } from 'next/router';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { getMe, logout as apiLogout, setCsrfToken, UNAUTHENTICATED_EVENT, type Me } from './api';

interface AuthState {
  me: Me | null;
  loading: boolean;
  can: (...perms: string[]) => boolean;
  setMe: (me: Me | null) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [me, setMeState] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const setMe = useCallback((m: Me | null) => {
    setCsrfToken(m?.csrfToken);
    setMeState(m);
  }, []);

  useEffect(() => {
    getMe()
      .then((m) => setMe(m.mfaRequired ? null : m))
      .catch(() => setMe(null))
      .finally(() => setLoading(false));
  }, [setMe]);

  // A lost session only clears the user. Layout, which every signed-in page uses,
  // then sends the browser to the login page. One redirect source matters: a
  // second router.replace while the first is loading aborts it.
  useEffect(() => {
    const onLost = () => setMe(null);
    window.addEventListener(UNAUTHENTICATED_EVENT, onLost);
    return () => window.removeEventListener(UNAUTHENTICATED_EVENT, onLost);
  }, [setMe]);

  const can = useCallback((...perms: string[]) => me !== null && perms.some((p) => me.permissions.includes(p)), [me]);

  const logout = useCallback(async () => {
    await apiLogout().catch(() => {});
    // Leave first, so Layout does not also redirect (with a ?next= back here).
    await router.replace('/login');
    setMe(null);
  }, [router, setMe]);

  return <AuthContext.Provider value={{ me, loading, can, setMe, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const a = useContext(AuthContext);
  if (a === undefined) throw new Error('useAuth outside AuthProvider');
  return a;
}
