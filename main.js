// Herdr Git Changes: painel de alterações git da coleção pessoal.
// Base: mecânica do `changes` shipped (scan compartilhado repoStatus,
// watchFolder) + árvore staged/unstaged colapsável,
// stage/unstage por arquivo e seção, commit só do que está preparado,
// discard com confirmação explícita e abrir arquivo no sistema.
// Leituras usam --no-optional-locks para não escrever sob .git nem
// disparar o próprio watch; escritas são stage/unstage/commit/restore/clean
// somente sobre o arquivo/seção clicado, nunca um push ou reset amplo.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { checking, spaces, panes, focused, exec, readTextFile, run, setShared, settings, shared, watchFolder, theme, window, props } from "herdr";
import { t as tr, loadMessages, messagesLoaded } from "./i18n.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const all = panes();
  const pane = f?.pane ? all.find(p => p.pane === f.pane) : null;
  // Pane de mod focado (ex.: aba-viewer do git-changes) não tem cwd: sem isto o
  // fallback caía em space.folder (pasta onde o space foi criado) e o painel
  // trocava de projeto. Herdar de um terminal da mesma aba, ou do space.
  const tabPane = !pane?.cwd && f?.tab ? all.find(p => p.tab === f.tab && p.terminal && p.cwd) : null;
  const tabIds = !tabPane && !pane?.cwd ? new Set((space?.tabs ?? []).map(t => t.id)) : null;
  const spacePane = tabIds ? all.find(p => p.terminal && p.cwd && tabIds.has(p.tab)) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || tabPane?.cwd || spacePane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
const fileKey = (section, path) => JSON.stringify([section, path]);
const literal = path => `:(literal)${path}`;
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

export default class HerdrGitChanges extends View {
  init(_props, cx) {
    this.mode = props()?.mode === "viewer" ? "viewer" : "panel";
    if (this.mode === "viewer") return this.initViewer(props() ?? {}, cx);
    this.files = []; this.message = ""; this.handle = cx.focus_handle();
    this.collapsed = new Set(); this.sectionCollapsed = new Set(); this.pendingDiscard = null;
    // O InputState só existe depois que os textos JSON carregam: o placeholder
    // é fixado na criação, então criá-lo antes mostraria a chave crua.
    this.input = null;
    if (!checking()) cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 3 && !messagesLoaded(); attempt++) await loadMessages();
      if (!this.input) this.makeCommitInput();
      cx.notify();
    });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  makeCommitInput() {
    this.input = InputState.new({ placeholder: tr("commitPlaceholder") });
    this.input.on("change", (_e, cx2) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.liveCommitInput()?.value() ?? this.message;
      if (hadMessage !== Boolean(this.message.trim())) cx2.notify();
    });
    this.input.on("submit", (_e, cx2) => this.commit(cx2));
    this.input.on("focus", (_e, cx2) => { this.typing = true; cx2.notify(); });
    this.input.on("blur", (_e, cx2) => { this.typing = false; cx2.notify(); });
  }

  // O framework libera o InputState quando o elemento sai da árvore (painel
  // oculto/troca de child no stack); usar um estado liberado faz o render
  // falhar e o painel congela no último frame bom (projeto anterior). Sondar
  // antes de usar e recriar no refreshIfDue mantém o painel dinâmico.
  liveCommitInput() {
    if (!this.input) return null;
    try { this.input.value(); return this.input; }
    catch { this.input = null; return null; }
  }

  resetCommitInput() {
    try { this.input?.set_value(""); } catch { this.input = null; }
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (!this.liveCommitInput() && !checking() && messagesLoaded()) this.makeCommitInput();
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.files = []; this.open = null;
      this.message = ""; this.resetCommitInput(); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false; this.collapsed.clear(); this.sectionCollapsed.clear(); this.pendingDiscard = null;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.open = null; this.error = tr("notGitRepo"); return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        const hasHead = head.code === 0;
        const stats = { staged: {}, unstaged: {} };
        const results = [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const [index, result] of results.entries()) {
          const sectionStats = stats[index === 0 ? "staged" : "unstaged"];
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = sectionStats[path] ?? { add: 0, del: 0 };
            sectionStats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          for (const [section, column] of [["staged", xy[0]], ["unstaged", xy[1]]]) {
            if (fresh ? section !== "unstaged" : conflict ? section !== "unstaged" : column === " ") continue;
            const s = conflict ? "U" : fresh ? "?" : column;
            const stat = stats[section][path] ?? { add: 0, del: 0 };
            files.push({ path, section, id: fileKey(section, path), status: s, fresh, conflict, ...stat });
          }
        }
        if (!this.current(context)) return;
        this.root = root; this.on = on; this.hasHead = hasHead; this.files = files; this.limited = entries.length > 1000; this.error = null;
        if (this.open && !files.some((f) => f.id === this.open)) { this.open = null; }
        if (this.pendingDiscard && !files.some((f) => f.id === this.pendingDiscard.id)) this.pendingDiscard = null;
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].id;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  pick(id, cx) {
    const file = this.files.find((f) => f.id === id);
    if (!file) return;
    this.open = id; this.note = null; this.closed = false;
    this.openViewer(file, cx);
    cx.notify();
  }

  openViewer(file, cx) {
    if (!this.root || checking()) return;
    const space = spaces().find((s) => s.active);
    const existing = space?.tabs?.find((t) => t.name === file.path);
    if (existing) { run("tab.select", { id: existing.id }); return; }
    run("tab.new", {
      name: file.path, mod: "herdr-git-changes",
      props: { mode: "viewer", path: file.path, section: file.section, root: this.root, on: this.on },
    });
  }


  // ---- papel viewer: diff do arquivo em aba propria (tab.new pelo painel) ----

  initViewer(p, cx) {
    this.vPath = p.path ?? ""; this.vSection = p.section === "staged" ? "staged" : "unstaged";
    this.vRoot = p.root ?? null; this.vOn = p.on ?? null;
    this.vRows = []; this.vLongest = 0; this.vGutter = 4; this.vAdd = 0; this.vDel = 0;
    this.vMsg = null; this.vNote = null; this.vBusy = false; this.vLoading = false;
    this.vPendingDiscard = false; this.vConflict = false; this.vFresh = false; this.vStatus = ""; this.vHasStaged = false;
    this.vRequest = 0; this.vHunks = null; this.vPatchHead = null;
    if (!checking()) cx.spawn(async (cx) => { for (let attempt = 0; attempt < 3 && !messagesLoaded(); attempt++) await loadMessages(); cx.notify(); });
    if (!this.vRoot || !this.vPath) { this.vMsg = tr("noFolder"); return; }
    this.loadViewer(cx);
    if (!this.vOn && !checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          try {
            const paths = await watchFolder(this.vRoot);
            if (paths.length) this.loadViewer(cx);
          } catch { await cx.sleep(3000); }
        }
      });
    }
    // Poll espaçado: o watchFolder já cobre o caso local; este é fallback
    // (remoto / watch morto) e roda mesmo com a aba oculta.
    cx.timer.every(10000, (cx) => { if (checking() || window()?.visible === false) return; this.loadViewer(cx); });
  }

  loadViewer(cx) {
    if (this.vLoading || this.vBusy || !this.vRoot || !this.vPath || checking()) return;
    const root = this.vRoot, on = this.vOn, path = this.vPath, request = ++this.vRequest;
    this.vLoading = true;
    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const st = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--", literal(path)]);
        if (request !== this.vRequest) return;
        const entry = st.stdout.split("\0").filter(Boolean)[0] ?? "";
        const xy = entry.slice(0, 2);
        this.vFresh = xy === "??";
        this.vConflict = xy.includes("U") || xy === "AA" || xy === "DD";
        const hasStaged = !this.vFresh && !this.vConflict && xy[0] !== " ";
        this.vHasStaged = hasStaged;
        const hasUnstaged = this.vFresh || this.vConflict || xy[1] !== " ";
        if (!hasStaged && !hasUnstaged) {
          this.vRows = []; this.vStatus = ""; this.vAdd = this.vDel = 0; this.vHunks = null; this.vPatchHead = null;
          this.vMsg = tr("noLongerChanged");
          return;
        }
        if (this.vSection === "staged" && !hasStaged) this.vSection = "unstaged";
        if (this.vSection === "unstaged" && !hasUnstaged) this.vSection = "staged";
        this.vStatus = this.vConflict ? "U" : this.vFresh ? "?" : (this.vSection === "staged" ? xy[0] : xy[1]);
        this.vMsg = null; this.vHunks = null; this.vPatchHead = null;
        let lines;
        if (this.vFresh) {
          const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
          if (request !== this.vRequest) return;
          if (text === null) lines = [tr("cannotPreviewFile")];
          else if (text.includes("\0")) lines = [tr("binaryFile")];
          else {
            const added = countLines(text);
            lines = [`@@ -0,0 +1,${added} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
          }
        } else if (this.vConflict) {
          // Diff combinado de conflito tem formato próprio (@@ duplo, prefixos
          // de dois caracteres) que o diffRows não parseia: mensagem clara.
          lines = [tr("conflictUnresolved")];
        } else {
          // Staged é sempre --cached (diff HEAD incluiria o não preparado);
          // --no-renames alinha com o painel e mantém o patch por hunk simples.
          const base = this.vSection === "staged" ? ["diff", "--cached"] : ["diff"];
          const r = await git([...base, "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--", literal(path)]);
          if (request !== this.vRequest) return;
          if (r.code !== 0) throw new Error(r.stderr);
          const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex(l => l.startsWith("@@"));
          lines = first < 0 ? [all.some(l => /^(old|new) mode /.test(l)) ? tr("modeOnlyChange") : tr("noTextDiff")] : all.slice(first);
          if (first >= 0) {
            const headLines = all.slice(0, first).filter(l => l.startsWith("diff --git") || l.startsWith("--- ") || l.startsWith("+++ "));
            this.vPatchHead = headLines.length ? headLines : [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
            this.vHunks = [];
            for (const line of all.slice(first)) {
              if (line.startsWith("@@ ")) this.vHunks.push([line]);
              else this.vHunks[this.vHunks.length - 1]?.push(line);
            }
          }
        }
        if (request !== this.vRequest) return;
        this.setViewerLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + tr("lineTruncated") : line));
      } catch (e) { if (request === this.vRequest) this.vNote = String(e); }
      finally {
        if (request === this.vRequest) this.vLoading = false;
        cx.notify();
      }
    });
  }

  setViewerLines(lines) {
    this.vRows = diffRows(lines);
    let hi = -1;
    for (const row of this.vRows) if (row.kind === "@") row.hunk = ++hi;
    this.vLongest = Math.max(0, ...this.vRows.map(row => displayColumns(row.text)));
    this.vGutter = Math.max(4, String(Math.max(0, ...this.vRows.map(row => row.number ?? 0))).length);
    this.vAdd = this.vRows.filter(r => r.kind === "+").length;
    this.vDel = this.vRows.filter(r => r.kind === "-").length;
  }

  viewerWrite(label, build, cx) {
    if (this.vBusy || this.vLoading || !this.vRoot) return;
    const root = this.vRoot, on = this.vOn;
    this.vBusy = true; this.vNote = null; this.vPendingDiscard = false;
    cx.spawn(async (cx) => {
      try {
        const args = await build(root, on);
        if (!args) return;
        const r = await exec("git", args, { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        setShared("herdr-git-changes.refresh", Date.now());
      } catch (e) { this.vNote = tr("opFailed", { label: tr(label), error: e }); }
      finally { this.vBusy = false; this.loadViewer(cx); cx.notify(); }
    });
    cx.notify();
  }

  // Prepara um único hunk (unstaged): patch mínimo via git apply --cached,
  // com o patch como argv de um sh (o exec do Herdr não aceita stdin).
  stageHunk(index, cx) {
    if (this.vSection !== "unstaged" || this.vConflict || this.vBusy || this.vLoading || !this.vRoot) return;
    const hunk = this.vHunks?.[index];
    if (!hunk || !this.vPatchHead) return;
    const patch = [...this.vPatchHead, ...hunk].join("\n") + "\n";
    const root = this.vRoot, on = this.vOn;
    this.vBusy = true; this.vNote = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", 'f=$(mktemp) && printf %s "$1" > "$f" && git apply --cached "$f"; s=$?; rm -f "$f"; exit $s', "sh", patch], { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        setShared("herdr-git-changes.refresh", Date.now());
      } catch (e) { this.vNote = tr("opFailed", { label: tr("stageHunk"), error: e }); }
      finally { this.vBusy = false; this.loadViewer(cx); cx.notify(); }
    });
    cx.notify();
  }

  viewerOperate(cx) {
    if (this.vConflict || !this.vStatus) return;
    if (this.vSection === "unstaged") {
      this.viewerWrite("stageFile", () => ["add", "-A", "--", literal(this.vPath)], cx);
    } else {
      this.viewerWrite("unstageFile", async (root, on) => {
        const head = await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, on });
        return head.code === 0 ? ["reset", "-q", "HEAD", "--", literal(this.vPath)] : ["rm", "--cached", "-f", "--", literal(this.vPath)];
      }, cx);
    }
  }

  viewerConfirmDiscard(cx) {
    if (this.vFresh) this.viewerWrite("discardFileOp", () => ["clean", "-f", "--", literal(this.vPath)], cx);
    else this.viewerWrite("discardChangesOp", () => ["restore", "--worktree", "--", literal(this.vPath)], cx);
  }

  viewerOpenSystem(cx) {
    if (!this.vRoot) return;
    const abs = `${this.vRoot}/${this.vPath}`, on = this.vOn;
    const platform = window()?.platform;
    const [cmd, args] = platform === "macos" ? ["open", [abs]] : platform === "windows" ? ["explorer.exe", [abs]] : ["xdg-open", [abs]];
    cx.spawn(async (cx) => {
      try { await exec(cmd, args, { on }); }
      catch (e) { this.vNote = tr("openFailed", { path: this.vPath, error: e }); cx.notify(); }
    });
  }

  viewerGutterW(size) { return Math.ceil(this.vGutter * charWidth(size)) + 2; }

  diffRow({ kind, number, text, hunk }, t, size, cx) {
    const height = rowHeight(size);
    if (kind === "@") {
      const head = h_flex().w_full().px(12).h(height).flex_none().items_center().gap(8).bg(t.raised).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(text));
      if (this.vSection === "unstaged" && !this.vConflict && hunk !== undefined && this.vHunks?.[hunk]) {
        head.child(div().id(`hgc-hunk-${hunk}`).px(6).py(1).rounded(5).border_1().border_color(t.border).text_size(10)
          .text_color(this.vBusy || this.vLoading ? t.dim : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
          .on_click((_e, cx2) => { cx2.stop_propagation(); this.stageHunk(hunk, cx2); }).child(tr("stageHunk")));
      }
      return head;
    }
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.viewerGutterW(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  renderViewer(cx) {
    const t = theme(), size = settings().font_size;
    const idle = !this.vBusy && !this.vLoading;
    const canAct = idle && !!this.vRoot && !!this.vStatus && !this.vConflict;
    return v_flex().id("hgc-viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().flex_1().min_w(0).truncate().child(this.vPath || tr("noFolder")))
        .child(div().px(6).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(tr(this.vSection === "staged" ? "staged" : "unstaged")))
        .child(div().text_size(11).text_color(t.ansi2).child(`+${this.vAdd}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${this.vDel}`))
        .child(this.smallButton("hgc-viewer-open", "↗", t, !!this.vRoot, (c) => this.viewerOpenSystem(c), tr("openInSystem")))
        .when(this.vSection === "unstaged" && !this.vConflict && !!this.vStatus, (e) => e.child(this.smallButton("hgc-viewer-discard", "↺", t, canAct, (c) => { this.vPendingDiscard = true; c.notify(); }, tr("discard"))))
        .child(this.smallButton("hgc-viewer-act", this.vSection === "staged" ? tr("unstageShort") : tr("stageShort"), t, canAct, (c) => this.viewerOperate(c), this.vSection === "staged" ? tr("unstageFile") : tr("stageFile"))))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("hgc-viewer-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.vLongest * charWidth(size) + this.viewerGutterW(size) + 20)).h_full()
            .child(v_flex().id("hgc-viewer-list").size_full().overflow_y_scroll().children(this.vRows.map((row) => this.diffRow(row, t, size, cx))))))
        .child(Scrollbar.vertical("hgc-viewer-list").absolute().inset_0())
        .when(!this.vRows.length, (e) => e.child(div().absolute().top(10).px(14).text_size(12).text_color(t.dim).child(this.vMsg || (this.vLoading ? tr("loadingDiff") : tr("noTextDiff"))))))
      .when(this.vPendingDiscard, (e) => e.child(h_flex().px(12).py(8).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).child((this.vFresh ? tr("discardRemoveFile", { path: this.vPath }) : tr("discardChangesConfirm", { path: this.vPath })) + (this.vHasStaged && this.vSection === "unstaged" ? " " + tr("discardKeepsStaged") : "")))
        .child(this.smallButton("hgc-viewer-discard-cancel", tr("cancel"), t, true, (c) => { this.vPendingDiscard = false; c.notify(); }))
        .child(div().id("hgc-viewer-discard-confirm").px(8).py(2).rounded(5).bg(t.ansi1).text_color("#ffffff").text_size(11).cursor_pointer()
          .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
          .on_click((_e, cx2) => { cx2.stop_propagation(); this.viewerConfirmDiscard(cx2); }).child(tr("discard")))))
      .when(Boolean(this.vNote), (e) => e.child(div().px(12).py(6).text_size(11).text_color(t.ansi1).child(this.vNote)));
  }

  // One write at a time; the caller re-checks the file still belongs to the shown repo.
  runWrite(label, build, cx) {
    if (this.busy || this.loading || !this.root || !this.current(this.context)) return;
    const root = this.root, on = this.on, context = this.context;
    this.busy = true; this.note = null; this.pendingDiscard = null;
    cx.spawn(async (cx) => {
      try {
        if (!this.current(context)) return;
        const args = await build(root, on);
        if (!args || !this.current(context)) return;
        const result = await exec("git", args, { cwd: root, on });
        if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim());
      } catch (e) { if (this.current(context)) this.note = tr("opFailed", { label: tr(label), error: e }); }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  operate(file, cx) {
    if (!this.files.includes(file) || file.conflict) return;
    if (file.section === "unstaged") {
      this.runWrite("stageFile", () => ["add", "-A", "--", literal(file.path)], cx);
    } else {
      this.runWrite("unstageFile", async (root, on) => {
        const head = await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, on });
        return head.code === 0 ? ["reset", "-q", "HEAD", "--", literal(file.path)] : ["rm", "--cached", "-f", "--", literal(file.path)];
      }, cx);
    }
  }

  operateSection(section, cx) {
    if (section === "unstaged") {
      this.runWrite("stageAllOp", () => ["add", "-A"], cx);
    } else if (this.hasHead) {
      this.runWrite("unstageAllOp", () => ["reset", "-q", "HEAD"], cx);
    }
  }

  armDiscard(file, cx) {
    if (this.busy || this.loading || file.conflict || file.section !== "unstaged") return;
    this.pendingDiscard = { id: file.id };
    this.note = null;
    cx.notify();
  }

  confirmDiscard(cx) {
    const file = this.files.find((f) => f.id === this.pendingDiscard?.id);
    if (!file) { this.pendingDiscard = null; cx.notify(); return; }
    if (file.fresh) {
      this.runWrite("discardFileOp", () => ["clean", "-f", "--", literal(file.path)], cx);
    } else {
      this.runWrite("discardChangesOp", () => ["restore", "--worktree", "--", literal(file.path)], cx);
    }
  }

  openFile(file, cx) {
    if (!this.root || this.busy) return;
    const root = this.root, on = this.on, abs = `${root}/${file.path}`;
    const platform = window()?.platform;
    const [cmd, args] = platform === "macos" ? ["open", [abs]] : platform === "windows" ? ["explorer.exe", [abs]] : ["xdg-open", [abs]];
    cx.spawn(async (cx) => {
      try { await exec(cmd, args, { on }); }
      catch (e) { if (this.current(this.context)) this.note = tr("openFailed", { path: file.path, error: e }); cx.notify(); }
    });
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || !this.files.some(f => f.section === "staged") || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null; this.pendingDiscard = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["commit", "-m", message], { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        if (this.current(context) && this.message.trim() === message) { this.message = ""; this.resetCommitInput(); }
      } catch (e) { if (this.current(context)) this.note = tr("commitFailed", { error: e }); }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  treeRows(section) {
    const root = { dirs: new Map(), files: [] };
    for (const file of this.files.filter(f => f.section === section)) {
      const parts = file.path.split('/'), name = parts.pop();
      let node = root, path = '';
      for (const part of parts) {
        path = path ? `${path}/${part}` : part;
        if (!node.dirs.has(part)) node.dirs.set(part, { name: part, path, dirs: new Map(), files: [] });
        node = node.dirs.get(part);
      }
      node.files.push({ file, name });
    }
    const annotate = (node) => {
      let n = node.files.length;
      for (const d of node.dirs.values()) n += annotate(d);
      node.count = n;
      return n;
    };
    annotate(root);
    const rows = [];
    const walk = (node, depth) => {
      for (const dir of [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        rows.push({ dir, depth });
        if (!this.collapsed.has(fileKey(section, dir.path))) walk(dir, depth + 1);
      }
      for (const entry of node.files.sort((a, b) => a.name.localeCompare(b.name))) rows.push({ ...entry, depth });
    };
    walk(root, 0);
    return rows;
  }

  statusColor(f, t) {
    return f.status === "A" || f.status === "?" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked;
  }

  smallButton(id, label, t, enabled, onClick, tip) {
    return div().id(id).px(6).py(1).rounded(5).border_1().border_color(t.border).text_size(11)
      .when(!!tip, (el) => el.tooltip(tip))
      .text_color(enabled ? t.muted : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (enabled) onClick(cx); })
      .child(label);
  }

  render(cx) {
    return this.mode === "viewer" ? this.renderViewer(cx) : this.renderPanel(cx);
  }

  renderPanel(cx) {
    const commitInput = this.liveCommitInput();
    const sharedRefresh = shared("herdr-git-changes.refresh");
    if (sharedRefresh && sharedRefresh !== this.lastSharedRefresh) {
      this.lastSharedRefresh = sharedRefresh;
      if (this.context && !this.loading && !this.busy) this.refresh(cx, true);
    }
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const staged = this.files.filter(f => f.section === "staged");
    const enabled = Boolean(this.message.trim() && this.root && staged.length && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    const tree = ["staged", "unstaged"].flatMap(section => [{ section, heading: true }, ...(this.sectionCollapsed.has(section) ? [] : this.treeRows(section).map(row => ({ ...row, section })))]);
    const discardFile = this.files.find(f => f.id === this.pendingDiscard?.id);
    const idle = !this.busy && !this.loading;

    const fileRow = (f, name, depth, section) => {
      const actions = [];
      actions.push(this.smallButton(`hgc-open-${f.id}`, "↗", t, idle, (c) => this.openFile(f, c), tr("openInSystem")));
      if (section === "unstaged" && !f.conflict) actions.push(this.smallButton(`hgc-discard-${f.id}`, "↺", t, idle, (c) => this.armDiscard(f, c), tr("discard")));
      actions.push(this.smallButton(`hgc-act-${f.id}`, section === "staged" ? "−" : "+", t, idle && !f.conflict, (c) => this.operate(f, c), section === "staged" ? tr("unstageFile") : tr("stageFile")));
      return h_flex().id(`hgc-file-${f.id}`).h(28).flex_none().pl(8 + depth * 16).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
        .when(this.open === f.id, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx2) => this.pick(f.id, cx2))
        .child(div().w(14).flex_none().text_size(11).text_color(this.statusColor(f, t)).child(f.status))
        .child(div().flex_1().min_w(0).truncate().child(f.conflict ? `${name} (${tr("conflict")})` : name))
        .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
        .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))
        .children(actions);
    };

    return v_flex().id("herdr-git-changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx2) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx2.stop_propagation(); cx2.notify(); }
      })
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child(tr("title")))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(tr("filesCount", { count: new Set(this.files.map(f => f.path)).size })))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.ansi2).child(`+${this.files.reduce((n, f) => n + f.add, 0)}`))
        .child(div().text_size(11).text_color(t.ansi1).child(`−${this.files.reduce((n, f) => n + f.del, 0)}`)))
      .child(div().flex_1().min_h(0).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("hgc-list").absolute().inset_0().overflow_y_scroll().p(6).children(tree.map(({ dir, file: f, name, depth, section, heading }) => {
        if (heading) {
          const entries = this.files.filter(x => x.section === section);
          const add = entries.reduce((n, x) => n + x.add, 0), del = entries.reduce((n, x) => n + x.del, 0);
          const sectionOff = this.sectionCollapsed.has(section);
          let head = h_flex().h(28).px(8).items_center().gap(8).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx2) => { if (sectionOff) this.sectionCollapsed.delete(section); else this.sectionCollapsed.add(section); cx2.notify(); })
            .child(svg(`mods/herdr-git-changes/chevron-${sectionOff ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(div().font_semibold().child(section === "staged" ? tr("staged") : tr("unstaged")))
            .child(div().text_color(t.muted).text_size(11).child(String(entries.length)))
            .child(div().flex_1())
            .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`))
            .child(div().text_size(11).text_color(t.ansi1).child(`−${del}`));
          const dirPaths = [...new Set(entries.flatMap((f) => {
            const parts = f.path.split("/"), out = []; let pre = "";
            for (let i = 0; i < parts.length - 1; i++) { pre = pre ? `${pre}/${parts[i]}` : parts[i]; out.push(fileKey(section, pre)); }
            return out;
          }))];
          const allCollapsed = dirPaths.length > 0 && dirPaths.every((k) => this.collapsed.has(k));
          if (dirPaths.length) head = head.child(this.smallButton(`hgc-collapse-all-${section}`, allCollapsed ? tr("expandAll") : tr("collapseAll"), t, true, (c) => {
            if (allCollapsed) dirPaths.forEach((k) => this.collapsed.delete(k)); else dirPaths.forEach((k) => this.collapsed.add(k));
            c.notify();
          }));
          if (section === "unstaged" && entries.length) return head.child(this.smallButton("hgc-stage-all", tr("stageAll"), t, idle, (c) => this.operateSection("unstaged", c)));
          if (section === "staged" && entries.length && this.hasHead) return head.child(this.smallButton("hgc-unstage-all", tr("unstageAll"), t, idle, (c) => this.operateSection("staged", c)));
          return head;
        }
        if (dir) {
          const dirId = fileKey(section, dir.path);
          return h_flex().id(`hgc-dir-${dirId}`).h(28).flex_none().pl(8 + depth * 16).pr(8).gap(8).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx2) => { if (this.collapsed.has(dirId)) this.collapsed.delete(dirId); else this.collapsed.add(dirId); cx2.notify(); })
            .child(svg(`mods/herdr-git-changes/chevron-${this.collapsed.has(dirId) ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(div().flex_1().min_w(0).truncate().font_medium().child(dir.name))
            .child(div().text_size(10).text_color(t.dim).child(String(dir.count ?? 0)));
        }
        return fileRow(f, name, depth, section);
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? tr("loadingChanges") : this.root ? tr("noChanges") : tr("noFolder"))))))
        .child(Scrollbar.vertical("hgc-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(tr("changedLimited"))))
      .when(Boolean(discardFile), (e) => e.child(h_flex().px(10).py(8).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).child((discardFile.fresh ? tr("discardRemoveFile", { path: discardFile.path }) : tr("discardChangesConfirm", { path: discardFile.path })) + (this.files.some(f => f.path === discardFile.path && f.section === "staged") ? " " + tr("discardKeepsStaged") : "")))
        .child(this.smallButton("hgc-discard-cancel", tr("cancel"), t, true, (c) => { this.pendingDiscard = null; c.notify(); }))
        .child(div().id("hgc-discard-confirm").px(8).py(2).rounded(5).bg(t.ansi1).text_color("#ffffff").text_size(11).cursor_pointer()
          .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
          .on_click((_e, cx2) => { cx2.stop_propagation(); this.confirmDiscard(cx2); }).child(tr("discard")))))
      .when(Boolean(this.error || this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note || this.error)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("hgc-commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx2) => cx2.stop_propagation()).child(commitInput ? Input.new(commitInput).h_full().text_size(12).text_color(t.foreground) : div().text_size(12).text_color(t.dim).child(tr("commitPlaceholder"))))
        .child(div().id("hgc-commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx2) => this.commit(cx2)).child(this.busy ? tr("committing") : tr("commit"))));
  }
}
