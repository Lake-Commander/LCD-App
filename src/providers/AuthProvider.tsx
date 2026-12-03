import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import supabaseState from '../lib/supabase';

const { isSupabaseConfigured, supabase } = supabaseState;

interface AuthContextValue {
  configured: boolean;
  loading: boolean;
  session: Session | null;
  user: User | null;
  signInWithMagicLink: (email: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<{ error: Error | null }>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(isSupabaseConfigured);

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    const timeout = setTimeout(() => {
      if (active) {
        console.warn('Supabase session restore timed out; showing the sign-in screen.');
        setLoading(false);
      }
    }, 10_000);
    supabase.auth.getSession()
      .then(({ data, error }) => {
        if (error) throw error;
        if (active) setSession(data.session);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('Supabase session restore failed:', message);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (active) setLoading(false);
      });
    const { data: subscription } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setLoading(false);
    });
    return () => {
      active = false;
      clearTimeout(timeout);
      subscription.subscription.unsubscribe();
    };
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    configured: isSupabaseConfigured,
    loading,
    session,
    user: session?.user ?? null,
    signInWithMagicLink: async (email) => {
      if (!supabase) return { error: new Error('Supabase is not configured') };
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: 'ldcapp://auth/callback' },
      });
      return { error };
    },
    signOut: async () => {
      if (!supabase) return { error: new Error('Supabase is not configured') };
      const { error } = await supabase.auth.signOut();
      return { error };
    },
  }), [loading, session]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}

export default {
  AuthProvider,
  useAuth,
};
