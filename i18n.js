// i18n da coleção (cópia por mod: o Herdr não deixa um mod importar de outro,
// e o loader de mods NÃO aceita `import` de JSON — ele lê .json como JS).
// Os textos vivem em locales/<idioma>.json e são lidos uma vez por start com
// readTextFile + JSON.parse (o padrão que o better-icons usava para o
// icons.json), com cache em nível de módulo compartilhado pelas cópias.
// Salvar um locales/*.json recarrega o mod, então editar tradução é ao vivo.
// Não há API de locale no Herdr: detectamos de $LC_ALL > $LC_MESSAGES > $LANG
// via exec e publicamos em shared("herdr.locale"), lido por toda a coleção.
// Ordem: props.locale do layout > shared > detecção > "en".
// Uso: t("chave") / t("chave", { name, count }); count === 1 usa "chave.one".
// Antes do load terminar (primeiro frame) ou em `herdr-app check`, t() devolve
// a própria chave — quem chama em init deve esperar loadMessages() (o main.js
// cria o InputState só depois do resolveLocale()).

import { appHome, checking, exec, props, readTextFile, setShared, shared, window } from "herdr";

export const SUPPORTED = ["pt", "en"];
export const DEFAULT_LOCALE = "en";
export const SHARED_KEY = "herdr.locale";
const MOD = "herdr-git-changes";

let cache = null;
let pending = null;

export async function loadMessages() {
  if (cache) return cache;
  if (checking()) return {};
  pending ??= (async () => {
    const out = {};
    for (const lang of SUPPORTED) {
      try {
        const raw = await readTextFile(`${appHome()}/mods/${MOD}/locales/${lang}.json`);
        out[lang] = raw ? JSON.parse(raw) : {};
      } catch {
        out[lang] = {};
      }
    }
    cache = out;
    return out;
  })();
  return pending;
}

export function messagesLoaded() {
  return cache !== null;
}

const fromTag = (tag) => {
  const norm = String(tag ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (norm.startsWith("pt")) return "pt";
  if (norm.startsWith("en")) return "en";
  return null;
};

export function locale() {
  const picked = props()?.locale;
  if (SUPPORTED.includes(picked)) return picked;
  const saved = shared(SHARED_KEY);
  if (SUPPORTED.includes(saved)) return saved;
  return DEFAULT_LOCALE;
}

export function t(key, vars) {
  const loc = locale();
  let text = cache?.[loc]?.[key] ?? cache?.[DEFAULT_LOCALE]?.[key];
  if (vars?.count === 1) text = cache?.[loc]?.[`${key}.one`] ?? cache?.[DEFAULT_LOCALE]?.[`${key}.one`] ?? text;
  text ??= key;
  return vars ? text.replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? "")) : text;
}

// Carrega os textos e depois publica o locale detectado (se ainda não houver
// escolha salva): o redesenho disparado pelo setShared já encontra os textos.
export async function resolveLocale() {
  await loadMessages();
  if (checking()) return locale();
  const saved = shared(SHARED_KEY);
  if (SUPPORTED.includes(saved)) return saved;
  let lang = null;
  try {
    const r = window()?.platform === "windows"
      ? await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write(@($env:LC_ALL, $env:LC_MESSAGES, $env:LANG | Where-Object { $_ })[0])"])
      : await exec("sh", ["-c", 'printf %s "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}"']);
    lang = r.code === 0 ? fromTag(r.stdout) : null;
  } catch { /* sem ambiente legível: vale o padrão */ }
  const found = lang ?? DEFAULT_LOCALE;
  setShared(SHARED_KEY, found);
  return found;
}
