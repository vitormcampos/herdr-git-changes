# Herdr Git Changes

Um mod painel de alterações git para o [Herdr](https://herdr.dev): árvore
staged/unstaged colapsável, stage/unstage por arquivo e por seção, commit só do
que está preparado, discard com confirmação e abrir arquivo no sistema.
Clicar num arquivo abre o diff dele em aba própria (papel `viewer` do mesmo
mod, reutilizando a aba se o arquivo já estiver aberto) — o painel não tem
seção de preview de diff embutida. No viewer, cada hunk `@@` da seção
não preparada tem botão `+ bloco` que prepara só aquele bloco
(`git apply --cached` com patch mínimo). A árvore colapsa por pasta,
por seção e tudo de uma vez (botão Recolher/Expandir no heading).

## Uso

Coloque o mod em `~/.config/herdr-app/mods/herdr-git-changes/` e use-o no lugar
do mod `changes` shipped no painel do seu layout:

```json
{ "id": "changes", "type": "block",
  "content": { "mod": "herdr-git-changes", "props": { "bare": true } } }
```

Valide com `herdr-app check ~/.config/herdr-app/mods/herdr-git-changes`.

## i18n

Os textos vivem em `locales/pt.json` e `locales/en.json` (o loader de mods do
Herdr não aceita `import` de JSON, então o `i18n.js` os lê com
`readTextFile` + `JSON.parse` uma vez por start, com cache compartilhado).
O locale é detectado de `$LC_ALL > $LC_MESSAGES > $LANG` e publicado em
`shared("herdr.locale")`; `props.locale` no layout tem prioridade.
Para um idioma novo: crie `locales/<idioma>.json` e adicione o código a
`SUPPORTED` em `i18n.js`.

## Notas

- Leituras git usam `--no-optional-locks` e pathspec `:(literal)` para não
  escrever sob `.git` nem disparar o próprio watch.
- Escritas são apenas `add`/`reset`/`restore`/`clean`/`commit` sobre o
  arquivo ou seção clicado — nunca push ou reset amplo. Discard exige
  confirmação explícita na UI.
- A mecânica de scan (`repoStatus`), `watchFolder` e o diff limitado derivam
  do mod `changes` shipped (clone registrado em `mod.json`).
