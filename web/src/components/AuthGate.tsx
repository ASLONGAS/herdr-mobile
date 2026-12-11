import { useState } from 'react';
import { ArrowRight, Eye, EyeOff, Loader2, Lock } from 'lucide-react';
import { api } from '../api';

interface AuthGateProps {
  onAuthenticated: () => void;
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const res = await api.login(trimmed);
      if (res.ok) {
        onAuthenticated();
      } else {
        setError('Invalid access token');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid access token');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="app-shell flex items-center justify-center bg-[#09090b] px-5">
      <div className="w-full max-w-sm rounded-3xl border border-white/[0.09] bg-[#111114] p-6 shadow-2xl">
        <div className="mb-6 flex flex-col items-center text-center">
          <img
            src="/icon.svg"
            alt="Herdr"
            className="mb-3.5 h-14 w-14 rounded-2xl border border-white/10 shadow-lg"
          />
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Unlock Herdr</h1>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">
            Enter your server access token to connect to your desktop coding agents.
          </p>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          <div className="relative">
            <Lock className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-zinc-500" />
            <input
              type={showToken ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Access token"
              autoFocus
              autoComplete="current-password"
              className="h-12 w-full rounded-2xl border border-white/10 bg-[#0b0b0e] pr-11 pl-10 font-mono text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/40 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? 'Hide token' : 'Show token'}
              className="absolute top-1/2 right-2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-xl text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
            >
              {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>

          {error && (
            <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={!token.trim() || submitting}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-zinc-100 text-sm font-semibold text-zinc-950 transition-all hover:bg-white active:scale-[0.99] disabled:opacity-40"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <>
                <span>Continue</span>
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
