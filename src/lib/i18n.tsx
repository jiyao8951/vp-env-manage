import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import { COMMON_EN } from "./commonI18n";
import { PAGES_EN } from "./pagesI18n";

export type Language = "zh" | "en";
export type TranslationValues = Record<string, string | number>;
export type Translate = (text: string, values?: TranslationValues) => string;

const STORAGE_KEY = "envmanager.language";
const EN: Record<string, string> = { ...COMMON_EN, ...PAGES_EN };

function translateBackendMessage(text: string): string | null {
  const pathOrder = /^PATH 中 (\S+) 在 Vite\+ 之前命中了 (.+)；系统安装可能优先生效。$/.exec(text);
  if (pathOrder) {
    return `PATH resolves ${pathOrder[1]} at ${pathOrder[2]} before Vite+; the system installation may take precedence.`;
  }
  return null;
}

export function translate(language: Language, text: string, values?: TranslationValues): string {
  const template = language === "en" ? (EN[text] ?? translateBackendMessage(text) ?? text) : text;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    values && key in values ? String(values[key]) : match,
  );
}

export function readLanguage(): Language {
  try {
    return localStorage.getItem(STORAGE_KEY) === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

interface I18nContextValue {
  language: Language;
  setLanguage: (language: Language) => void;
  t: Translate;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: PropsWithChildren) {
  const [language, setLanguageState] = useState<Language>(readLanguage);
  const languageRef = useRef(language);
  languageRef.current = language;

  const setLanguage = useCallback((next: Language) => {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* 存储不可用时仍保留当前会话的语言切换 */
    }
    setLanguageState(next);
  }, []);

  const t = useCallback<Translate>(
    (text, values) => translate(languageRef.current, text, values),
    [],
  );

  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  }, [language]);

  const value = useMemo(() => ({ language, setLanguage, t }), [language, setLanguage, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useI18n must be used within I18nProvider");
  return context;
}
