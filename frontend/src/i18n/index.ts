import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './en.json';
import es from './es.json';

// Global declarations moved to vite-env.d.ts

const resources = {
  en: { translation: en },
  es: { translation: es },
};

export const initI18n = async () => {
  let language = 'en'; // Default fallback

  try {
    // 1. Check user preference
    // We try to get it from Electron preferences
    let userPref: string | null = null;
    if (window.electronAPI?.getPreferences) {
        try {
            const prefs = await window.electronAPI.getPreferences();
            if (prefs && typeof prefs.language === 'string') {
                userPref = prefs.language;
            }
        } catch {
            // Failed to get preferences for language
        }
    }

    if (userPref) {
      language = userPref;
    } else {
      // 2. Check system locale
      try {
          const systemLocale = await window.copyfy.getSystemLocale();
          if (systemLocale && systemLocale.toLowerCase().startsWith('es')) {
            language = 'es';
          } else {
            language = 'en';
          }
      } catch {
          // Failed to get system locale
      }
    }
  } catch {
    // Error detecting language
  }

  await i18n
    .use(initReactI18next)
    .init({
      resources,
      lng: language,
      fallbackLng: 'en',
      interpolation: {
        escapeValue: false,
      },
    });
    
  return i18n;
};

export default i18n;
