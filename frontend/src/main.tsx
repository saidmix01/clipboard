// src/main.tsx
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { initI18n } from './i18n';

const App = lazy(() => import('./App'));
const OCRWindow = lazy(() => import('./components/OCRWindow'));
const CodeWindow = lazy(() => import('./components/CodeWindow'));
const SettingsWindow = lazy(() => import('./components/SettingsWindow'));
const AuthWindow = lazy(() => import('./components/AuthWindow'));

initI18n().then(() => {
  const params = new URLSearchParams(window.location.search)
  const mode = params.get('mode')

  let Component = App
  if (mode === 'ocr') Component = OCRWindow
  if (mode === 'code') Component = CodeWindow
  if (mode === 'settings') Component = SettingsWindow
  if (mode === 'auth') Component = AuthWindow

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Suspense fallback={null}>
        <Component />
      </Suspense>
    </StrictMode>
  );
});
