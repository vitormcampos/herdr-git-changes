// Herdr Git Changes: painel de alterações git da coleção pessoal.
// Base: mecânica do `changes` shipped (scan compartilhado repoStatus,
// watchFolder) + árvore staged/unstaged colapsável,
// stage/unstage por arquivo e seção, commit só do que está preparado,
// discard com confirmação explícita e abrir arquivo no sistema.
// Leituras usam --no-optional-locks para não escrever sob .git nem
// disparar o próprio watch; escritas são stage/unstage/commit/restore/clean
// somente sobre o arquivo/seção clicado, nunca um push ou reset amplo.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { checking, spaces, panes, focused, exec, watchFolder, theme, window, props } from "herdr";
import { t as tr, resolveLocale } from "./i18n.js";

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
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
const fileKey = (section, path) => JSON.stringify([section, path]);
const literal = path => `:(literal)${path}`;
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
export default class HerdrGitChanges extends View {
  init(_props, cx) {
    this.files = []; this.message = ""; this.handle = cx.focus_handle();
    this.collapsed = new Set(); this.pendingDiscard = null; this.cols = null;
    // O InputState só existe depois que os textos JSON carregam: o placeholder
    // é fixado na criação, então criá-lo antes mostraria a chave crua.
    this.input = null;
    if (!checking()) cx.spawn(async (cx) => {
      await resolveLocale();
      if (!this.input) {
        this.input = InputState.new({ placeholder: tr("commitPlaceholder") });
        this.input.on("change", (_e, cx2) => {
          const hadMessage = Boolean(this.message.trim());
          this.message = this.input.value();
          if (hadMessage !== Boolean(this.message.trim())) cx2.notify();
        });
        this.input.on("submit", (_e, cx2) => this.commit(cx2));
        this.input.on("focus", (_e, cx2) => { this.typing = true; cx2.notify(); });
        this.input.on("blur", (_e, cx2) => { this.typing = false; cx2.notify(); });
      }
      cx.notify();
    });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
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
      this.message = ""; this.input?.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false; this.collapsed.clear(); this.pendingDiscard = null;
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
    this.open = this.open === id ? null : id; this.note = null;
    cx.notify();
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
        if (this.current(context) && this.message.trim() === message) { this.message = ""; this.input?.set_value(""); }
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

  smallButton(id, label, t, enabled, onClick) {
    return div().id(id).px(6).py(1).rounded(5).border_1().border_color(t.border).text_size(11)
      .text_color(enabled ? t.muted : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (enabled) onClick(cx); })
      .child(label);
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const staged = this.files.filter(f => f.section === "staged");
    const enabled = Boolean(this.message.trim() && this.root && staged.length && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    const tree = ["staged", "unstaged"].flatMap(section => [{ section, heading: true }, ...this.treeRows(section).map(row => ({ ...row, section }))]);
    const discardFile = this.files.find(f => f.id === this.pendingDiscard?.id);
    const idle = !this.busy && !this.loading;

    const fileRow = (f, name, depth, section) => {
      const dirId = null;
      const actions = [];
      actions.push(this.smallButton(`hgc-open-${f.id}`, "↗", t, idle, (c) => this.openFile(f, c)));
      if (section === "unstaged" && !f.conflict) actions.push(this.smallButton(`hgc-discard-${f.id}`, "↺", t, idle, (c) => this.armDiscard(f, c)));
      actions.push(this.smallButton(`hgc-act-${f.id}`, section === "staged" ? "−" : "+", t, idle && !f.conflict, (c) => this.operate(f, c)));
      return h_flex().id(`hgc-file-${f.id}`).h(28).flex_none().pl(8 + depth * 16).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
        .when(this.open === f.id, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx2) => this.pick(f.id, cx2))
        .child(div().w(14).flex_none().text_size(11).text_color(this.statusColor(f, t)).child(f.status))
        .child(div().flex_1().min_w(0).truncate().child(f.conflict ? `${name} (${tr("conflict")})` : name))
        .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
        .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)))
        .children(actions);
    };

    const cxRef = cx;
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
          const head = h_flex().h(28).px(8).items_center().gap(8)
            .child(div().font_semibold().child(section === "staged" ? tr("staged") : tr("unstaged")))
            .child(div().text_color(t.muted).text_size(11).child(String(entries.length)))
            .child(div().flex_1())
            .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`))
            .child(div().text_size(11).text_color(t.ansi1).child(`−${del}`));
          if (section === "unstaged" && entries.length) return head.child(this.smallButton("hgc-stage-all", tr("stageAll"), t, idle, (c) => this.operateSection("unstaged", c)));
          if (section === "staged" && entries.length && this.hasHead) return head.child(this.smallButton("hgc-unstage-all", tr("unstageAll"), t, idle, (c) => this.operateSection("staged", c)));
          return head;
        }
        if (dir) {
          const dirId = fileKey(section, dir.path);
          return h_flex().id(`hgc-dir-${dirId}`).h(28).flex_none().pl(8 + depth * 16).pr(8).gap(8).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx2) => { if (this.collapsed.has(dirId)) this.collapsed.delete(dirId); else this.collapsed.add(dirId); cx2.notify(); })
            .child(div().w(14).flex_none().text_color(t.dim).child(this.collapsed.has(dirId) ? "▸" : "▾"))
            .child(div().flex_1().min_w(0).truncate().font_medium().child(dir.name));
        }
        return fileRow(f, name, depth, section);
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? tr("loadingChanges") : this.root ? tr("noChanges") : tr("noFolder"))))))
        .child(Scrollbar.vertical("hgc-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child(tr("changedLimited"))))
      .when(Boolean(discardFile), (e) => e.child(h_flex().px(10).py(8).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(discardFile.fresh ? tr("discardRemoveFile", { path: discardFile.path }) : tr("discardChangesConfirm", { path: discardFile.path })))
        .child(this.smallButton("hgc-discard-cancel", tr("cancel"), t, true, (c) => { this.pendingDiscard = null; c.notify(); }))
        .child(div().id("hgc-discard-confirm").px(8).py(2).rounded(5).bg(t.ansi1).text_color("#ffffff").text_size(11).cursor_pointer()
          .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
          .on_click((_e, cx2) => { cx2.stop_propagation(); this.confirmDiscard(cx2); }).child(tr("discard")))))
      .when(Boolean(this.error || this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note || this.error)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("hgc-commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx2) => cx2.stop_propagation()).child(this.input ? Input.new(this.input).h_full().text_size(12).text_color(t.foreground) : div().text_size(12).text_color(t.dim).child(tr("commitPlaceholder"))))
        .child(div().id("hgc-commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx2) => this.commit(cx2)).child(this.busy ? tr("committing") : tr("commit"))));
  }
}
