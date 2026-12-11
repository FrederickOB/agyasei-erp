import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { operatorApi } from './api';
import { AppProvider } from './app-context';
import { App } from './App';
import { currentSession, indexedDbKeyStore, type AuthDeps } from './auth';
import './styles.css';

const apiUrl = (import.meta.env['VITE_API_URL'] as string | undefined)?.replace(/\/+$/, '');
const root = createRoot(document.getElementById('root')!);

if (!apiUrl) {
  root.render(<p className="fatal">This build has no VITE_API_URL.</p>);
} else {
  const auth: AuthDeps = { apiUrl, keys: indexedDbKeyStore(), storage: window.sessionStorage };
  root.render(
    <StrictMode>
      <AppProvider
        services={{ api: operatorApi(auth), auth, origin: window.location.origin, assign: (url) => window.location.assign(url) }}
        initialSession={currentSession(auth)}
      >
        <App />
      </AppProvider>
    </StrictMode>,
  );
}
