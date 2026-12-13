import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { ArrowRight, Lock, Mail, Radio, ShieldCheck, UserRound } from 'lucide-react';
import { AuthContext } from '../context/AuthContext';

let googleIdentityPromise;
let googleIdentityInitialized = false;

const loadGoogleIdentity = () => {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!googleIdentityPromise) {
    googleIdentityPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => {
        if (window.google?.accounts?.id) resolve();
        else reject(new Error('Google Identity Services did not initialize'));
      };
      script.onerror = () => reject(new Error('Google Identity Services could not be loaded'));
      document.head.appendChild(script);
    });
  }
  return googleIdentityPromise;
};

const Login = () => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [googleError, setGoogleError] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleReady, setGoogleReady] = useState(false);
  const googleButtonRef = useRef(null);
  const location = useLocation();
  const isSignup = location.pathname === '/signup';
  const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
  const { login, register, googleLogin, user } = useContext(AuthContext);

  const handleGoogleCredential = useCallback(async (response) => {
    if (!response?.credential) {
      setError('Google did not return a sign-in credential. Please try again.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      await googleLogin(response.credential);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Google sign-in failed. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [googleLogin]);

  useEffect(() => {
    const button = googleButtonRef.current;
    if (!googleClientId || !button) return undefined;
    let active = true;

    loadGoogleIdentity()
      .then(() => {
        if (!active) return;
        if (!googleIdentityInitialized) {
          window.google.accounts.id.initialize({
            client_id: googleClientId,
            callback: handleGoogleCredential,
            auto_select: false,
          });
          googleIdentityInitialized = true;
        }
        const width = Math.min(400, Math.max(220, Math.floor(button.clientWidth)));
        window.google.accounts.id.renderButton(button, {
          theme: 'outline',
          size: 'large',
          text: isSignup ? 'signup_with' : 'signin_with',
          shape: 'rectangular',
          logo_alignment: 'left',
          width,
        });
        setGoogleReady(true);
      })
      .catch(() => {
        if (active) setGoogleError('Google sign-in could not load. Check your connection and try again.');
      });

    return () => {
      active = false;
      button.replaceChildren();
    };
  }, [googleClientId, handleGoogleCredential, isSignup]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      if (isSignup) await register(name.trim(), email.trim(), password);
      else await login(email.trim(), password);
    } catch (requestError) {
      setError(requestError.response?.data?.message || (
        isSignup ? 'Unable to create your account. Please try again.' : 'Invalid email or password.'
      ));
    } finally {
      setLoading(false);
    }
  };

  if (user) return <Navigate to="/" replace />;

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <div className="w-full max-w-sm">
        <div className="rounded-2xl border border-slate-200 bg-white p-7 shadow-lg shadow-slate-900/5 sm:p-9">
          <div className="mb-7 flex flex-col items-center text-center">
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-sky-700 text-white">
              <Radio className="h-6 w-6" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">PulseNet</h1>
            <p className="mt-1 text-sm text-slate-500">Network monitoring and observability</p>
          </div>

          <div className="mb-6 text-center">
            <h2 className="text-lg font-bold text-slate-900">
              {isSignup ? 'Create your account' : 'Welcome back'}
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              {isSignup ? 'Join PulseNet to view your monitored network.' : 'Sign in to your monitoring workspace.'}
            </p>
          </div>

          {error && (
            <div role="alert" className="mb-5 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4 text-sm">
            {isSignup && (
              <div>
                <label className="mb-1.5 block font-medium text-slate-700" htmlFor="name">Full name</label>
                <div className="relative">
                  <UserRound className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    id="name"
                    type="text"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Your name"
                    maxLength={120}
                    autoComplete="name"
                    required
                    className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-10 pr-4 text-slate-900 placeholder:text-slate-400 transition focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/20"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="mb-1.5 block font-medium text-slate-700" htmlFor="email">Email address</label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="you@organization.com"
                  maxLength={254}
                  required
                  autoComplete="email"
                  className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-10 pr-4 text-slate-900 placeholder:text-slate-400 transition focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/20"
                />
              </div>
            </div>

            <div>
              <label className="mb-1.5 block font-medium text-slate-700" htmlFor="password">Password</label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={isSignup ? 'At least 12 characters' : 'Enter your password'}
                  minLength={isSignup ? 12 : undefined}
                  autoComplete={isSignup ? 'new-password' : 'current-password'}
                  required
                  className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-10 pr-4 text-slate-900 placeholder:text-slate-400 transition focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/20"
                />
              </div>
              {isSignup && <p className="mt-1.5 text-xs text-slate-500">Use at least 12 characters.</p>}
            </div>

            <button
              type="submit"
              disabled={loading}
              className="group flex w-full items-center justify-center gap-2 rounded-lg bg-sky-700 py-2.5 font-semibold text-white transition hover:bg-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>
                {loading
                  ? (isSignup ? 'Creating account…' : 'Signing in…')
                  : (isSignup ? 'Create account' : 'Sign in')}
              </span>
              <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </button>
          </form>

          <div className="my-5 flex items-center gap-3">
            <div className="h-px flex-1 bg-slate-200" />
            <span className="text-xs font-medium text-slate-400">OR</span>
            <div className="h-px flex-1 bg-slate-200" />
          </div>

          {googleClientId ? (
            <div>
              <div ref={googleButtonRef} className="flex min-h-10 justify-center" />
              {!googleReady && !googleError && (
                <p role="status" className="mt-2 text-center text-xs text-slate-500">Loading Google sign-in…</p>
              )}
              {googleError && <p role="alert" className="mt-2 text-center text-xs text-rose-700">{googleError}</p>}
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3 text-center">
              <p className="text-sm font-semibold text-slate-600">Continue with Google</p>
              <p className="mt-1 text-xs text-slate-500">Google sign-in is unavailable until an administrator configures the OAuth client ID.</p>
            </div>
          )}

          <p className="mt-6 text-center text-sm text-slate-600">
            {isSignup ? 'Already have an account? ' : 'New to PulseNet? '}
            <Link
              to={isSignup ? '/login' : '/signup'}
              className="font-semibold text-sky-700 hover:text-sky-900"
            >
              {isSignup ? 'Sign in' : 'Create an account'}
            </Link>
          </p>

          <div className="mt-6 border-t border-slate-100 pt-4 text-center">
            <p className="flex items-center justify-center gap-1.5 text-xs text-slate-500">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
              {isSignup
                ? 'New accounts start with viewer access. Request admin permissions from Settings; an admin must approve.'
                : 'Admin capabilities such as discovery require administrator approval.'}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Login;
