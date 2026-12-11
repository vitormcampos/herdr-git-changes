// i18n da coleção (cópia por mod: o Herdr não deixa um mod importar de outro,
// e o loader de mods NÃO aceita `import` de JSON — ele lê .json como JS).
// Os textos vivem em locales/<idioma>.json e são lidos uma vez por start com
// readTextFile + JSON.parse (o padrão que o better-icons usava para o
// icons.json), com cache em nível de módulo compartilhado pelas cópias.
// Salvar um locales/*.json recarrega o mod, então editar tradução é ao vivo.
//
// Idioma: o Herdr (ainda) não expõe o idioma da UI/sessão aos mods — sondado em
// runtime, settings() não tem nenhuma chave de locale/language. Portanto NÃO
// fazemos detecção automática por ambiente do sistema operacional: se não há
// config no Herdr, o padrão é inglês. A única fonte hoje é a config do próprio
// layout: props.locale ("pt" | "en") na cópia do bloco. Quando o Herdr expuser
// o idioma (ex.: via settings()), a detecção entra em locale() no lugar do
// fallback — mantendo os JSONs e o load como estão.
// Uso: t("chave") / t("chave", { name, count }); count === 1 usa "chave.one".
// Antes do load terminar (primeiro frame) ou em `herdr-app check`, t() devolve
// a própria chave — quem chama em init deve esperar loadMessages() (o main.js
// cria o InputState só depois do load).

import { appHome, checking, props, readTextFile } from "herdr";

export const SUPPORTED = ["pt", "en"];
export const DEFAULT_LOCALE = "en";
const MOD = "herdr-git-changes";

let cache = null;
let pending = null;

export async function loadMessages() {
  if (cache) return cache;
  if (checking()) return {};
  pending ??= (async () => {
    const out = {};
    let ok = false;
    for (const lang of SUPPORTED) {
      try {
        const raw = await readTextFile(`${appHome()}/mods/${MOD}/locales/${lang}.json`);
        out[lang] = raw ? JSON.parse(raw) : {};
        if (Object.keys(out[lang]).length) ok = true;
      } catch {
        out[lang] = {};
      }
    }
    // Só cacheia sucesso: um load falho (ex.: cópia fechada no meio da leitura,
    // que cancela os pending calls) não pode envenenar o módulo para sempre.
    if (ok) cache = out;
    return out;
  })();
  const out = await pending;
  if (!cache) pending = null;
  return out;
}

export function messagesLoaded() {
  return cache !== null;
}

export function locale() {
  const picked = props()?.locale;
  return SUPPORTED.includes(picked) ? picked : DEFAULT_LOCALE;
}

export function t(key, vars) {
  const loc = locale();
  let text = cache?.[loc]?.[key] ?? cache?.[DEFAULT_LOCALE]?.[key];
  if (vars?.count === 1) text = cache?.[loc]?.[`${key}.one`] ?? cache?.[DEFAULT_LOCALE]?.[`${key}.one`] ?? text;
  text ??= key;
  return vars ? text.replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? "")) : text;
}
