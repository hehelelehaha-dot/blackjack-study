/* Blackjack 学习app — static PWA. No build step. */
(function () {
  "use strict";

  const KEY = "bj-study-progress-v1";
  const app = document.getElementById("app");

  const state = loadState();
  let DB = null;
  let audioById = {};
  let audioIds = new Set();
  let timingIds = new Set();
  let currentAudio = null;
  let speakingId = null;
  let karaokeWords = null;
  let saveTimer = null;
  let toastTimer = null;
  let mountedVideo = null;
  let loopOn = false;
  let loopStart = 0;
  let loopEnd = 0;
  let quizRun = null;
  let session = null;
  let englishCat = "all";
  let timesPlay = null;
  let timesTimer = 0;
  let timesTick = 0;

  function loadState() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        parsed.videos = parsed.videos || {};
        parsed.notes = parsed.notes || {};
        parsed.drills = parsed.drills || {};
        parsed.ui = parsed.ui || {};
        parsed.youtube = parsed.youtube || {};
        return parsed;
      }
    } catch (err) {
      /* ignore broken storage */
    }
    return { videos: {}, notes: {}, drills: {}, ui: {}, youtube: {}, last: null };
  }

  function save() {
    localStorage.setItem(KEY, JSON.stringify(state));
  }

  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 350);
  }

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[ch]));
  }

  function vstat(id) {
    if (!state.videos[id]) {
      state.videos[id] = { maxRatio: 0, lastTime: 0, passed: false, best: 0, attempts: 0 };
    }
    return state.videos[id];
  }

  function passLine() { return Number(DB.videos.pass_line) || 0.8; }
  function watchLine() { return Number(DB.videos.watch_line) || 0.8; }
  function neededCorrect(total) { return Math.ceil(total * passLine() - 1e-9); }

  function videosInModule(mid) {
    return DB.videos.videos
      .filter((video) => video.module_id === mid)
      .sort((a, b) => a.order - b.order);
  }

  function videoById(id) {
    return DB.videos.videos.find((video) => video.id === id) || null;
  }

  function moduleById(id) {
    return DB.videos.modules.find((mod) => mod.id === id) || null;
  }

  function nextInModule(video) {
    const list = videosInModule(video.module_id);
    const index = list.findIndex((item) => item.id === video.id);
    return list[index + 1] || null;
  }

  function lineText(id) {
    return audioById[id] ? audioById[id].text : "";
  }

  function fmt(sec) {
    const whole = Math.max(0, Math.floor(Number(sec) || 0));
    return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
  }

  // One absolute URL, used both by the in-app player and by the
  // "直接打开视频文件" link, so the two can never differ.
  function srcOf(video) {
    return new URL("./videos/" + video.path, document.baseURI).href;
  }

  function subsMode() {
    const mode = state.ui && state.ui.subs;
    return mode === "en" || mode === "off" ? mode : "both";
  }

  // YouTube supplements can go quiet for 30s+; a cue stays up at most
  // ~8s there (longer only for very long sentences). School videos keep
  // their cue until the next one, because their cues summarise long talk.
  const CUE_CAP = 8;

  function cueAt(video, time) {
    const cues = video.cues || [];
    let current = null;
    cues.forEach((cue) => {
      if (Number(cue.t) <= time + 0.05) current = cue;
    });
    if (current && video.capCues) {
      const cap = Math.max(CUE_CAP, String(current.en || "").length / 14);
      if (time - Number(current.t) > cap) return null;
    }
    return current;
  }

  function subsButton(mode, label) {
    const on = subsMode() === mode;
    return `<button type="button" data-subs="${mode}" aria-pressed="${on ? "true" : "false"}" class="${on ? "on" : ""}">${label}</button>`;
  }


  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function activeWrap() {
    return document.getElementById("player-wrap") || document.getElementById("yt-wrap");
  }

  function wrapFullscreen() {
    const wrap = activeWrap();
    if (!wrap) return false;
    return fullscreenElement() === wrap || wrap.classList.contains("pseudo-fs");
  }

  // If the phone refuses a video, say what it reported and offer the raw
  // file, so we can tell "this file" apart from "this app / this phone".
  function showPlayError(player, video) {
    const box = document.getElementById("play-err");
    if (!box) return;
    const err = player.error;
    const names = { 1: "中止 ABORTED", 2: "网络 NETWORK", 3: "解码 DECODE", 4: "格式/地址不支持 SRC_NOT_SUPPORTED" };
    const code = err && err.code ? err.code : 0;
    const label = names[code] || "未知";
    const href = srcOf(video);
    const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    const swInfo = sw ? "SW " + (new URL(sw.scriptURL).search || sw.scriptURL.split("/").pop()) : "SW 无";
    box.hidden = false;
    box.innerHTML = `<p>这台设备没能播放这个视频（错误 ${code}：${esc(label)}${err && err.message ? " · " + esc(err.message) : ""}）。</p>
      <p class="small">先点：<button type="button" class="btn" data-force-update>强制更新（修复播放）</button></p>
      <p class="small">还不行：<a href="${esc(href)}" target="_blank" rel="noopener">直接打开视频文件</a>（用系统播放器播放），并截图这条提示。</p>
      <p class="small muted">app ${esc(BUILD)} / 服务器 ${esc(META.v || "?")} · ${esc(swInfo)} · ${esc(video.id)} · ${esc(player.currentSrc || player.getAttribute("src") || "")}</p>`;
  }

  function captionHtml(cue, mode) {
    if (!cue) return "";
    const en = cue.en ? `<span class="sub-en" lang="en">${esc(cue.en)}</span>` : "";
    const zh = mode === "both" && cue.zh ? `<span class="sub-zh">${esc(cue.zh)}</span>` : "";
    return en + zh;
  }

  function paintSubs(time, video) {
    const box = document.getElementById("subs");
    const mode = subsMode();
    if (box) {
      if (mode === "off") {
        box.hidden = true;
        box.innerHTML = "";
      } else {
        box.hidden = false;
        box.innerHTML = captionHtml(cueAt(video, time), mode);
      }
    }
    paintFs(time, video);
  }

  function paintFs(time, video) {
    const box = document.getElementById("fs-subs");
    if (!box) return;
    const mode = subsMode();
    if (!wrapFullscreen() || mode === "off") {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = captionHtml(cueAt(video, time), mode);
  }

  function syncFullscreen() {
    if (document.getElementById("yt-wrap")) {
      paintYtSubs();
      return;
    }
    const player = document.getElementById("player");
    if (!player) return;
    const route = parseRoute();
    if (route.name === "video") {
      const video = videoById(route.id);
      if (video) paintSubs(player.currentTime || 0, video);
    }
  }

  async function toggleWrapFullscreen() {
    const wrap = document.getElementById("player-wrap");
    const player = document.getElementById("player");
    if (!wrap || !player) return;
    if (wrap.classList.contains("pseudo-fs")) {
      wrap.classList.remove("pseudo-fs");
      document.documentElement.classList.remove("pseudo-fs-on");
      syncFullscreen();
      return;
    }
    if (fullscreenElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) {
        try { await exit.call(document); } catch (err) { /* already leaving */ }
      }
      return;
    }
    const req = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    if (req) {
      try {
        await req.call(wrap);
        return;
      } catch (err) { /* iPhone cannot fullscreen a div */ }
    }
    // iPhone: fill the screen with CSS and keep playing inline, so our own
    // subtitles stay on top (native video fullscreen would hide them).
    wrap.classList.add("pseudo-fs");
    document.documentElement.classList.add("pseudo-fs-on");
    syncFullscreen();
  }

  function markSubsButtons() {
    const mode = subsMode();
    document.querySelectorAll(".subs-toggle [data-subs]").forEach((button) => {
      const on = button.dataset.subs === mode;
      button.classList.toggle("on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function parseRoute() {
    const parts = (location.hash.replace(/^#/, "") || "/").split("/").filter(Boolean);
    if (!parts.length) return { name: "home" };
    if (parts[0] === "class") return { name: "class" };
    if (parts[0] === "m") return { name: "module", id: decodeURIComponent(parts[1] || "") };
    if (parts[0] === "v") {
      const id = decodeURIComponent(parts[1] || "");
      if (parts[2] === "quiz") return { name: "quiz", id: id };
      return { name: "video", id: id, tab: parts[2] || "overview" };
    }
    if (parts[0] === "en") return { name: "english" };
    if (parts[0] === "rules") {
      return parts[1] ? { name: "rule", id: decodeURIComponent(parts[1]) } : { name: "rules" };
    }
    if (parts[0] === "notes") return { name: "notes" };
    if (parts[0] === "practice") {
      return parts[1] ? { name: "drill", id: decodeURIComponent(parts[1]) } : { name: "practice" };
    }
    if (parts[0] === "settings") return { name: "settings" };
    if (parts[0] === "yt") return { name: "youtube", id: decodeURIComponent(parts[1] || "") };
    if (parts[0] === "game") {
      let mode = "auto";
      if (parts[2] === "quiz") mode = "quiz";
      else if (parts[2] === "wrongs") mode = "wrongs";
      return { name: "times", mode: mode };
    }
    return { name: "home" };
  }

  function paintNav(name) {
    const map = {
      home: "home",
      class: "class",
      module: "class",
      video: "class",
      quiz: "class",
      youtube: "class",
      english: "english",
      rules: "rules",
      rule: "rules",
      notes: "notes",
      practice: "practice",
      drill: "practice",
      times: "practice",
      settings: "home"
    };
    const key = map[name] || "home";
    document.querySelectorAll("#tabbar a").forEach((link) => {
      if (link.dataset.nav === key) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
  }

  function toast(message) {
    const el = document.getElementById("toast");
    el.hidden = false;
    el.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function speakBtn(id) {
    const text = lineText(id);
    if (!text) return "";
    return `<button type="button" class="speak" data-speak="${esc(id)}" aria-label="朗读"><span class="mark" aria-hidden="true">▶</span><span class="speak-text" lang="en" data-karaoke="${esc(id)}">${esc(text)}</span></button>`;
  }


  function pill(video) {
    const st = vstat(video.id);
    if (st.passed) return '<span class="pill ok">已过关</span>';
    if (st.maxRatio >= watchLine()) return '<span class="pill wait">待听懂题</span>';
    if (st.maxRatio > 0.02) return '<span class="pill">在看</span>';
    return '<span class="pill">未看</span>';
  }

  function videoRow(video) {
    return `<a class="vrow" href="#/v/${encodeURIComponent(video.id)}" data-video="${esc(video.id)}"><span class="vmeta"><span lang="en">${esc(video.title)}</span> <span class="muted">${esc(video.duration || "")}</span><br><span class="muted">${esc(video.note)}</span></span>${pill(video)}</a>`;
  }

  function bar(title, href) {
    return `<header class="bar"><a class="back" href="${href}">返回</a><h1>${esc(title)}</h1></header>`;
  }

  function render() {
    const route = parseRoute();
    if (route.name === "video" && mountedVideo === route.id && document.getElementById("player")) {
      setTab(route.tab || "overview");
      paintNav(route.name);
      return;
    }
    stopYt();
    stopTimes(route.name !== "times");
    document.documentElement.classList.remove("pseudo-fs-on");
    mountedVideo = route.name === "video" ? route.id : null;
    if (route.name !== "quiz") quizRun = null;
    if (route.name !== "drill") session = null;
    if (route.name !== "times") timesPlay = null;
    loopOn = false;
    app.innerHTML = view(route);
    app.dataset.ready = "1";
    paintNav(route.name);
    bind(route);
    window.scrollTo(0, 0);
  }

  function view(route) {
    if (route.name === "home") return homeView();
    if (route.name === "class") return classView();
    if (route.name === "module") return moduleView(route.id);
    if (route.name === "video") return videoView(route.id, route.tab || "overview");
    if (route.name === "quiz") return quizView(route.id);
    if (route.name === "english") return englishView();
    if (route.name === "rules") return rulesView();
    if (route.name === "rule") return ruleView(route.id);
    if (route.name === "notes") return notesView();
    if (route.name === "practice") return practiceView();
    if (route.name === "drill") return drillView(route.id);
    if (route.name === "times") return timesView(route.mode);
    if (route.name === "settings") return settingsView();
    if (route.name === "youtube") return youtubeView(route.id);
    return homeView();
  }

  function homeView() {
    const videos = DB.videos.videos;
    const passed = videos.filter((video) => vstat(video.id).passed).length;
    const ratio = videos.length ? Math.round((passed / videos.length) * 100) : 0;
    let cont = "";
    if (state.last && videoById(state.last.videoId)) {
      const video = videoById(state.last.videoId);
      const st = vstat(video.id);
      const pct = Math.round((st.maxRatio || 0) * 100);
      const next = st.passed ? nextInModule(video) : null;
      cont = `<a class="card gold" href="#/v/${encodeURIComponent(video.id)}/${esc(state.last.tab || "overview")}" style="text-decoration:none">
        <div class="muted">继续上次</div>
        <h2 lang="en">${esc(video.title)}</h2>
        <div class="muted">${esc(video.note)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        <div class="small">${st.passed ? "听懂题已过关" : "看到 " + pct + "%"}</div>
      </a>${next ? `<a class="card" href="#/v/${encodeURIComponent(next.id)}" style="text-decoration:none"><div class="muted">同模块下一条</div><strong lang="en">${esc(next.title)}</strong></a>` : ""}`;
    }
    return `<div data-screen="home">
      <header class="hero">
        <div class="hero-row">
          <div>
            <p class="kicker">BLACKJACK · TRAINING</p>
            <h1>Blackjack 学习app</h1>
          </div>
          <a class="icon-btn" href="#/settings" aria-label="设置">⚙</a>
        </div>
        <input id="q" class="search" type="search" placeholder="搜索视频、喊话、规则" autocomplete="off" enterkeyhint="search">
      </header>
      <div class="page">
        <div id="search-out"></div>
        ${cont}
        <a class="card gold" href="#/game/times" style="text-decoration:none" data-game-entry>
          <div class="muted">小游戏</div>
          <h2>九九心算</h2>
          <div class="muted">先读题目，隔两秒报答案，锁屏也能听。还有错题本。</div>
        </a>
        <div class="grid">
          <a class="area" href="#/class"><strong>课堂</strong><span>按台面顺序看视频</span></a>
          <a class="area" href="#/en"><strong>荷官英语</strong><span>喊话，点一下听</span></a>
          <a class="area" href="#/rules"><strong>游戏规则</strong><span>以讲义为准</span></a>
          <a class="area" href="#/notes"><strong>学习笔记</strong><span>只存在这台手机</span></a>
          <a class="area wide" href="#/practice"><strong>练习与复习</strong><span>赔付、点数、切筹、听懂题、综合模拟</span></a>
        </div>
        <div class="card" data-privacy-notice="home">
          <p>学习记录只保存在本机，清除浏览器数据会一起清掉。</p>
          <p class="small" lang="en">Study records stay on this device only. Clearing browser data deletes them.</p>
        </div>
        <div class="card">
          <div class="muted">听懂题进度</div>
          <strong>${passed} / ${videos.length} 条已过关</strong>
          <div class="bar-track"><div class="bar-fill" style="width:${ratio}%"></div></div>
          <p class="small muted">过关线 80%。进度保存在这台手机的浏览器里，清网站数据会丢。请加到主屏幕，并用笔记页导出备份。</p>
        </div>
      </div>
    </div>`;
  }

  function ytFor(moduleId) {
    return ((DB.youtube && DB.youtube.picks) || [])
      .filter((pick) => pick.module === moduleId)
      .sort((a, b) => a.order - b.order);
  }

  function ytWatched(id) {
    return !!(state.youtube[id] && state.youtube[id].watched);
  }

  function ytRow(pick) {
    const warn = pick.notice ? '<span class="pill wait">桌规不同</span>' : "";
    const seen = ytWatched(pick.video_id) ? '<span class="pill ok">已看</span>' : '<span class="pill">补充课</span>';
    return `<a class="vrow" href="#/yt/${encodeURIComponent(pick.video_id)}" data-youtube="${esc(pick.video_id)}"><span class="vmeta"><span class="muted">补充课</span> <span lang="en">${esc(pick.title)}</span><br><span class="muted">${esc(pick.note_zh)}</span></span>${warn}${seen}</a>`;
  }

  function extraBlock(moduleId) {
    const picks = ytFor(moduleId);
    if (!picks.length) return "";
    return `<p class="vrow extra-label"><span>补充课</span></p>${picks.map(ytRow).join("")}`;
  }

  function playlistBlock() {
    const lists = (DB.youtube && DB.youtube.playlists) || [];
    if (!lists.length) return "";
    const rows = lists.map((list) => `<a class="hit" href="${esc(list.url)}" target="_blank" rel="noopener noreferrer"><span lang="en">${esc(list.title)}</span><div class="muted">${esc(list.channel)} · ${esc(String(list.video_count))} 集 · 在 YouTube 打开</div><div class="small">${esc(list.note_zh)}</div></a>`).join("");
    return `<h2 class="sec">更多</h2><div class="card">${rows}</div>`;
  }

  function classView() {
    const mods = DB.videos.modules.slice().sort((a, b) => a.order - b.order);
    const blocks = mods.map((mod) => {
      const vids = videosInModule(mod.id);
      const extra = extraBlock(mod.id);
      let rows = "";
      if (vids.length) rows = vids.map(videoRow).join("") + extra;
      else if (extra) rows = extra;
      else rows = '<p class="vrow"><span>视频即将到来</span></p>';
      const extraCount = ytFor(mod.id).length;
      const count = vids.length
        ? `${vids.length} 条视频${extraCount ? " · " + extraCount + " 条补充课" : ""}`
        : (extraCount ? extraCount + " 条补充课" : "还没有视频");
      return `<article class="mod" data-module="${esc(mod.id)}">
        <a class="mod-head" href="#/m/${esc(mod.id)}">
          <strong><span class="ord">${String(mod.order).padStart(2, "0")}</span> ${esc(mod.title_zh)}</strong>
          <div class="muted" lang="en">${esc(mod.title_en)} · ${count}</div>
        </a>
        ${rows}
      </article>`;
    }).join("");
    return `<div data-screen="class">
      ${bar("课堂", "#/")}
      <div class="page">
        <p class="callout">${esc(DB.videos.gate_zh)}</p>
        ${blocks}
        ${playlistBlock()}
      </div>
    </div>`;
  }

  function moduleView(id) {
    const mod = moduleById(id);
    if (!mod) return missing("没有这个模块");
    const cur = (DB.curriculum.modules && DB.curriculum.modules[id]) || {};
    const vids = videosInModule(id);
    const extra = extraBlock(id);
    let videoBlock = "";
    if (vids.length) videoBlock = vids.map(videoRow).join("") + extra;
    else if (extra) videoBlock = `<p class="vrow"><span class="muted">学校视频还没有。下面是补充课，不挡进度。</span></p>${extra}`;
    else videoBlock = '<div class="card"><strong>视频即将到来</strong><p class="muted">这个步骤先按下面的讲义和家中练习走。视频到了会排在这一模块里。</p></div>';
    const sections = (cur.sections || []).map((section) => `<h2 class="sec">${esc(section.h)}</h2><p>${esc(section.body)}</p>`).join("");
    const phrases = (cur.phrase_ids || []).map((pid) => {
      const phrase = DB.english.phrases.find((item) => item.audio_id === pid);
      return `<div class="card">${speakBtn(pid)}<p class="small">${esc(phrase ? phrase.zh : "")}</p><p class="muted small">${esc(phrase ? phrase.when_zh : "")}</p></div>`;
    }).join("");
    const patterns = (cur.pattern_ids || []).map((pid) => {
      const pattern = DB.english.patterns.find((item) => item.id === pid);
      return pattern ? patternCard(pattern) : "";
    }).join("");
    const checks = (cur.checks || []).map((item) => `<div class="card"><p>${esc(item.q)}</p><button type="button" class="btn" data-reveal>看答案</button><p class="answer" hidden><strong>${esc(item.a)}</strong></p></div>`).join("");
    const links = []
      .concat((cur.rule_ids || []).map((rid) => {
        const rule = DB.rules.sections.find((item) => item.id === rid);
        return rule ? `<a class="btn" href="#/rules/${esc(rid)}">${esc(rule.title_zh)}</a>` : "";
      }))
      .concat((cur.drill_ids || []).map((did) => {
        const drill = DB.drills.drills.find((item) => item.id === did);
        return drill ? `<a class="btn" href="#/practice/${esc(did)}">${esc(drill.title_zh)}</a>` : "";
      })).join("");
    return `<div data-screen="module">
      ${bar(mod.title_zh, "#/class")}
      <div class="page">
        <p class="muted" lang="en">${esc(mod.title_en)}</p>
        <p class="callout">${esc(cur.handout_zh || "")}</p>
        <h2 class="sec">视频</h2>
        <div class="mod">${videoBlock}</div>
        <h2 class="sec">学习目标</h2>
        <p>${esc(cur.goal_zh || "")}</p>
        ${sections}
        ${phrases ? `<h2 class="sec">这一步要听懂的英语</h2>${phrases}` : ""}
        ${patterns ? `<h2 class="sec">句型</h2>${patterns}` : ""}
        ${checks ? `<h2 class="sec">自测（不挡视频）</h2>${checks}` : ""}
        ${cur.retell_zh ? `<div class="card"><h3>30 秒复述</h3><p>${esc(cur.retell_zh)}</p><p class="muted small">辅线，不计入过关。</p></div>` : ""}
        ${links ? `<h2 class="sec">相关规则和练习</h2><div class="row-btns" style="flex-wrap:wrap">${links}</div>` : ""}
      </div>
    </div>`;
  }

  function patternCard(pattern) {
    const opts = pattern.options.map((opt) => `<button type="button" class="opt" data-speak="${esc(opt.audio_id)}" data-pattern="${esc(pattern.id)}">${esc(opt.label)}</button>`).join("");
    return `<div class="card pattern" data-pattern-card="${esc(pattern.id)}">
      <p class="muted">${esc(pattern.title_zh || "点一个词，听完整句")}</p>
      <p lang="en">${esc(pattern.template)}</p>
      <div class="pattern-opts">${opts}</div>
      <p class="pattern-full muted" lang="en" data-pattern-full="${esc(pattern.id)}"></p>
    </div>`;
  }

  function videoView(id, tab) {
    const video = videoById(id);
    if (!video) return missing("没有这条视频");
    state.last = { videoId: video.id, tab: tab };
    saveSoon();
    const tabs = [
      ["overview", "概要"],
      ["transcript", "字幕"],
      ["english", "英语"],
      ["rules", "规则"],
      ["notes", "笔记"]
    ];
    const tabLinks = tabs.map(([key, label]) => `<a href="#/v/${encodeURIComponent(video.id)}/${key}" data-tab="${key}" class="${key === tab ? "on" : ""}">${label}</a>`).join("");
    const hide = `${state.ui.hideZh ? "hide-zh" : ""} ${state.ui.hideEn ? "hide-en" : ""}`;
    return `<div data-screen="video">
      <header class="bar"><a class="back" href="#/m/${esc(video.module_id)}">返回</a><h1 lang="en">${esc(video.title)}</h1></header>
      <div class="stage">
        <div class="player-wrap" id="player-wrap">
          <video id="player" class="player" playsinline webkit-playsinline controls preload="metadata" src="${esc(srcOf(video))}"></video>
          <div id="fs-subs" class="fs-subs" hidden></div>
          <button type="button" id="fs-exit" class="fs-exit">退出全屏</button>
        </div>
        <div id="subs" class="subs" aria-live="polite"></div>
        <div class="subs-toggle" role="group" aria-label="字幕">
          ${subsButton("both", "中英双语")}
          ${subsButton("en", "纯英文")}
          ${subsButton("off", "关")}
        </div>
        <div class="transport">
          <button type="button" data-rate="0.75">0.75×</button>
          <button type="button" data-rate="1" class="on">1×</button>
          <button type="button" data-rate="1.25">1.25×</button>
          <button type="button" id="loop-btn">单句循环</button>
          <button type="button" id="fs-btn">全屏</button>
        </div>
        <div id="play-err" class="callout" data-play-err hidden></div>
      </div>
      <div class="vtitle">
        <h2 lang="en">${esc(video.title)}</h2>
        <p class="muted">${esc(video.note)}</p>
      </div>
      <div class="tabs" role="tablist">${tabLinks}</div>
      <div id="panels" class="${hide}">
        <section class="panel" data-panel="overview" ${tab === "overview" ? "" : "hidden"}>${overviewPanel(video)}</section>
        <section class="panel" data-panel="transcript" ${tab === "transcript" ? "" : "hidden"}>${transcriptPanel(video)}</section>
        <section class="panel" data-panel="english" ${tab === "english" ? "" : "hidden"}>${englishPanel(video)}</section>
        <section class="panel" data-panel="rules" ${tab === "rules" ? "" : "hidden"}>${rulesPanel(video)}</section>
        <section class="panel" data-panel="notes" ${tab === "notes" ? "" : "hidden"}>${notesPanel(video)}</section>
      </div>
      <div class="quiz-bar">
        <p id="watch-note" class="small muted"></p>
        <a class="btn primary" id="quiz-link" href="#/v/${encodeURIComponent(video.id)}/quiz">做听懂题</a>
      </div>
    </div>`;
  }

  function ytNotice(pick) {
    if (!pick.notice) {
      return pick.house_rule_differences ? `<p class="small muted">${esc(pick.house_rule_differences)}</p>` : "";
    }
    const kind = pick.notice.kind === "skip" ? "skip" : "remind";
    return `<div class="callout ${kind === "remind" ? "felt" : ""}" data-warn="${kind}">${esc(pick.notice.text_zh)}</div>`;
  }

  function youtubeView(id) {
    const pick = ((DB.youtube && DB.youtube.picks) || []).find((item) => item.video_id === id);
    if (!pick) return missing("没有这条补充课");
    const online = navigator.onLine;
    const subs = ytSubsFor(pick.video_id);
    const hasSubs = !!(subs && subs.cues.length);
    const player = online
      ? `<div class="stage">
        <div class="player-wrap yt-wrap" id="yt-wrap">
          <div class="yt-frame"><div id="yt-mount"></div></div>
          <div id="fs-subs" class="fs-subs" hidden></div>
          <button type="button" id="fs-exit" class="fs-exit">退出全屏</button>
        </div>
        ${hasSubs ? `<div id="subs" class="subs" aria-live="polite"></div>
        <div class="subs-toggle" role="group" aria-label="字幕">
          ${subsButton("both", "中英双语")}
          ${subsButton("en", "纯英文")}
          ${subsButton("off", "关")}
        </div>` : ""}
        <div class="transport">
          <button type="button" id="yt-fs-btn">全屏</button>
        </div>
      </div>`
      : `<div class="card" data-offline="youtube"><p>需要联网才能播放这条补充课。</p><p lang="en">needs internet</p></div>`;
    const subsNote = hasSubs
      ? "播放器下面是我们自己的中英双语字幕，和学校视频用同一个开关（中英双语 / 纯英文 / 关）。要看字幕全屏，请点这里的「全屏」。"
      : "这条还没有我们自己的字幕。可在 YouTube 播放器里打开英文字幕。";
    const cueList = hasSubs
      ? `<h2 class="sec">字幕</h2>
        ${subs.note_zh ? `<p class="small muted">${esc(subs.note_zh)}</p>` : ""}
        <div id="yt-cues">${subs.cues.map((cue, index) => `<button type="button" class="cue" data-yt-seek="${Number(cue.t)}" data-cue="${index}"><time>${fmt(cue.t)}</time><span class="en" lang="en">${esc(cue.en)}</span><span class="zh">${esc(cue.zh)}</span></button>`).join("")}</div>`
      : "";
    const watched = ytWatched(pick.video_id);
    const level = pick.english_difficulty === "easy" ? "英语 easy" : "英语 medium";
    const notice = ytNotice(pick);
    return `<div data-screen="youtube" data-yt-id="${esc(pick.video_id)}">
      ${bar("补充课", "#/m/" + esc(pick.module))}
      ${notice ? `<div class="page" style="padding-bottom:0">${notice}</div>` : ""}
      ${player}
      <div class="page">
        <p class="muted">补充课 · 不计入过关</p>
        <p class="small" data-yt-subs>${subsNote}</p>
        <h2 lang="en">${esc(pick.title)}</h2>
        <p class="small muted">${esc(pick.channel)} · ${esc(pick.duration)} · ${level}</p>
        <p>${esc(pick.note_zh)}</p>
        ${pick.start ? `<p class="small">这条从 ${fmt(pick.start)} 开始播。${esc(pick.start_note_zh || "")}</p>` : ""}
        <button type="button" class="btn" data-yt-toggle="${esc(pick.video_id)}">${watched ? "取消已看" : "标为已看"}</button>
        <a class="btn" href="${esc(pick.url)}" target="_blank" rel="noopener noreferrer">在 YouTube 打开</a>
        ${cueList}
      </div>
    </div>`;
  }

  let ytPlayer = null;
  let ytTimer = null;
  let ytApiPromise = null;
  let ytSubsTimer = null;
  let ytSubs = null;
  let ytLastTime = 0;

  function ytSubsFor(id) {
    const entry = DB.ytCues && DB.ytCues.videos && DB.ytCues.videos[id];
    if (!entry || !Array.isArray(entry.cues)) return null;
    return { cues: entry.cues, note_zh: entry.note_zh || "", capCues: true };
  }

  function ytTime() {
    if (ytPlayer && typeof ytPlayer.getCurrentTime === "function") {
      try {
        const time = Number(ytPlayer.getCurrentTime());
        if (Number.isFinite(time)) ytLastTime = time;
      } catch (err) { /* player not ready */ }
    }
    return ytLastTime;
  }

  function paintYtSubs() {
    if (!ytSubs) {
      paintFs(0, { cues: [] });
      return;
    }
    const time = ytTime();
    paintSubs(time, ytSubs);
    highlightCue(time, ytSubs);
  }

  function clearYtSubs() {
    if (ytSubsTimer) clearInterval(ytSubsTimer);
    ytSubsTimer = null;
  }

  function armYtSubs() {
    if (!ytSubs || ytSubsTimer) return;
    ytSubsTimer = setInterval(() => {
      if (!document.getElementById("yt-wrap")) {
        clearYtSubs();
        return;
      }
      paintYtSubs();
    }, 250);
  }

  function exitPseudoFs() {
    const wrap = document.getElementById("yt-wrap");
    if (wrap) wrap.classList.remove("pseudo-fs");
    document.documentElement.classList.remove("pseudo-fs-on");
  }

  async function toggleYtFullscreen() {
    const wrap = document.getElementById("yt-wrap");
    if (!wrap) return;
    if (wrap.classList.contains("pseudo-fs")) {
      exitPseudoFs();
      paintYtSubs();
      return;
    }
    if (fullscreenElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) {
        try { await exit.call(document); } catch (err) { /* already leaving */ }
      }
      return;
    }
    const req = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    if (req) {
      try {
        await req.call(wrap);
        return;
      } catch (err) { /* iPhone cannot fullscreen a div */ }
    }
    // iPhone: fill the screen with CSS so our subtitles stay on top.
    wrap.classList.add("pseudo-fs");
    document.documentElement.classList.add("pseudo-fs-on");
    paintYtSubs();
  }

  function stopYt() {
    clearYtSubs();
    ytSubs = null;
    ytLastTime = 0;
    exitPseudoFs();
    if (ytTimer) clearInterval(ytTimer);
    ytTimer = null;
    if (ytPlayer && ytPlayer.destroy) {
      try { ytPlayer.destroy(); } catch (err) { /* player already gone */ }
    }
    ytPlayer = null;
  }

  function loadYtApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof previous === "function") previous();
        resolve();
      };
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.onerror = () => reject(new Error("youtube api"));
      document.head.appendChild(script);
      setTimeout(() => reject(new Error("youtube api timeout")), 8000);
    });
    return ytApiPromise;
  }

  function armSkip(ranges) {
    if (!ranges.length || ytTimer) return;
    ytTimer = setInterval(() => {
      if (!ytPlayer || typeof ytPlayer.getCurrentTime !== "function") return;
      let time = 0;
      try { time = ytPlayer.getCurrentTime(); } catch (err) { return; }
      ranges.forEach((range) => {
        if (time >= range.start && time < range.end - 0.2) {
          try { ytPlayer.seekTo(range.end, true); } catch (err) { /* seek unavailable until play starts */ }
        }
      });
    }, 400);
  }

  function bindYt(pick) {
    ytSubs = ytSubsFor(pick.video_id);
    ytLastTime = Number(pick.start) || 0;
    markSubsButtons();
    document.querySelectorAll(".subs-toggle [data-subs]").forEach((button) => {
      button.addEventListener("click", () => {
        state.ui.subs = button.dataset.subs;
        save();
        markSubsButtons();
        paintYtSubs();
      });
    });
    const fsBtn = document.getElementById("yt-fs-btn");
    if (fsBtn) fsBtn.addEventListener("click", () => { toggleYtFullscreen(); });
    const fsExit = document.getElementById("fs-exit");
    if (fsExit) fsExit.addEventListener("click", () => { toggleYtFullscreen(); });
    paintYtSubs();
  }

  function mountYt(pick) {
    if (!navigator.onLine || !document.getElementById("yt-mount")) return;
    bindYt(pick);
    const ranges = Array.isArray(pick.skip) ? pick.skip : [];
    loadYtApi().then(() => {
      if (!document.getElementById("yt-mount")) return;
      ytPlayer = new window.YT.Player("yt-mount", {
        videoId: pick.video_id,
        host: "https://www.youtube-nocookie.com",
        width: "100%",
        height: "100%",
        playerVars: {
          playsinline: 1,
          rel: 0,
          fs: 0,
          start: pick.start || 0,
          origin: location.origin
        },
        events: {
          onReady: () => {
            armSkip(ranges);
            armYtSubs();
            paintYtSubs();
          },
          onStateChange: (event) => {
            armSkip(ranges);
            const S = window.YT && window.YT.PlayerState;
            if (S && event && event.data === S.ENDED) {
              clearYtSubs();
              paintSubs(Infinity, { cues: [] });
              return;
            }
            armYtSubs();
            paintYtSubs();
          }
        }
      });
    }).catch(() => {
      const mount = document.getElementById("yt-mount");
      if (!mount) return;
      const start = pick.start ? "&start=" + Number(pick.start) : "";
      mount.outerHTML = `<iframe title="${esc(pick.title)}" src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(pick.video_id)}?playsinline=1&rel=0&cc_load_policy=1&cc_lang_pref=en${start}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>`;
      // Without the API we cannot read the time, so our subtitles cannot follow.
      clearYtSubs();
      ytSubs = null;
      const box = document.getElementById("subs");
      if (box) { box.hidden = true; box.innerHTML = ""; }
      const note = document.querySelector("[data-yt-subs]");
      if (note) note.textContent = "YouTube 播放接口没加载上，我们的字幕暂时跟不上；已打开 YouTube 自带英文字幕。";
    });
  }

  function overviewPanel(video) {
    const ov = video.overview || {};
    const points = (ov.points || []).map((point) => `<button type="button" class="cue" data-seek="${Number(point.t)}"><time>${fmt(point.t)}</time><span>${esc(point.zh)}</span></button>`).join("");
    const mistakes = (ov.mistakes_zh || []).map((item) => `<li>${esc(item)}</li>`).join("");
    return `<p>${esc(ov.summary_zh || "")}</p>
      ${points ? `<h2 class="sec">讲师强调</h2>${points}` : ""}
      ${mistakes ? `<h2 class="sec">易错</h2><ul class="clean">${mistakes}</ul>` : ""}
      ${video.transcript_note ? `<p class="callout">${esc(video.transcript_note)}</p>` : ""}`;
  }

  function transcriptPanel(video) {
    const cues = (video.cues || []).map((cue, index) => `<button type="button" class="cue" data-seek="${Number(cue.t)}" data-cue="${index}"><time>${fmt(cue.t)}</time><span class="en" lang="en">${esc(cue.en)}</span><span class="zh">${esc(cue.zh)}</span></button>`).join("");
    return `<div class="toggles">
        <button type="button" id="hide-en" class="btn">隐藏英文</button>
        <button type="button" id="hide-zh" class="btn">隐藏中文</button>
      </div>
      ${video.transcript_note ? `<p class="callout">${esc(video.transcript_note)}</p>` : ""}
      ${cues}`;
  }

  function englishPanel(video) {
    const gloss = (video.glossary || []).map((item) => `<div class="card">
        <strong lang="en">${esc(item.term_en)}</strong>
        <p>${esc(item.term_zh)}</p>
        <p class="muted small">听到的说法：<span lang="en">${esc(item.heard_as || "")}</span></p>
        ${speakBtn(item.audio_id)}
      </div>`).join("");
    const dict = (video.dictation_lines || []).map((item) => `<div class="card">${speakBtn(item.audio_id)}<p class="zh">${esc(item.zh)}</p></div>`).join("");
    return `${gloss}<h2 class="sec">听写句</h2>${dict}<p class="muted small"><a href="#/en">去荷官英语看全部喊话</a></p>`;
  }

  function rulesPanel(video) {
    const blocks = (video.rules || []).map((rule) => `<div class="card"><div class="muted">${esc(rule.source_zh)}</div><p>${esc(rule.text_zh)}</p></div>`).join("");
    const links = (video.rule_ids || []).map((rid) => {
      const rule = DB.rules.sections.find((item) => item.id === rid);
      return rule ? `<a class="btn" href="#/rules/${esc(rid)}">${esc(rule.title_zh)}</a>` : "";
    }).join("");
    return `${blocks}${links ? `<div class="row-btns" style="flex-wrap:wrap">${links}</div>` : ""}`;
  }

  function notesPanel(video) {
    return `<p class="muted small">写在这台手机上。换浏览器或清除网站数据会丢。</p>
      <textarea class="note-box" id="note-box" placeholder="这一条我要记住…"></textarea>
      <div class="row-btns">
        <button type="button" class="btn" id="copy-note">复制这条笔记</button>
        <a class="btn" href="#/notes">全部笔记</a>
      </div>`;
  }

  function setTab(tab) {
    document.querySelectorAll("[data-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
    document.querySelectorAll("[data-tab]").forEach((link) => {
      link.classList.toggle("on", link.dataset.tab === tab);
    });
    if (state.last) {
      state.last.tab = tab;
      saveSoon();
    }
  }

  function bindVideo(video) {
    const player = document.getElementById("player");
    if (!player) return;
    player.playsInline = true;
    const st = vstat(video.id);
    const mark = () => {
      if (!player.duration || !isFinite(player.duration)) return;
      const ratio = Math.min(1, player.currentTime / player.duration);
      if (ratio > st.maxRatio) st.maxRatio = ratio;
      st.lastTime = player.currentTime;
      state.last = { videoId: video.id, tab: (parseRoute().tab) || "overview" };
      saveSoon();
      updateWatchUI(video);
      highlightCue(player.currentTime, video);
      paintSubs(player.currentTime, video);
      if (loopOn && loopEnd && player.currentTime >= loopEnd - 0.08) player.currentTime = loopStart;
    };
    player.addEventListener("timeupdate", mark);
    player.addEventListener("seeked", mark);
    player.addEventListener("ended", () => {
      st.maxRatio = 1;
      save();
      updateWatchUI(video);
    });
    player.addEventListener("loadedmetadata", () => {
      if (st.lastTime > 1 && st.lastTime < player.duration - 0.5) player.currentTime = st.lastTime;
      updateWatchUI(video);
      paintSubs(player.currentTime || 0, video);
    });
    let retried = false;
    player.addEventListener("error", () => {
      // One automatic retry with a never-seen URL, so no media or HTTP cache
      // entry on the phone can be reused. Only then show the error card.
      if (!retried) {
        retried = true;
        const fresh = srcOf(video) + "?r=" + Date.now();
        player.src = fresh;
        player.load();
        return;
      }
      showPlayError(player, video);
    });
    player.addEventListener("webkitendfullscreen", () => {
      paintSubs(player.currentTime || 0, video);
    });
    paintSubs(player.currentTime || 0, video);
    markSubsButtons();
    document.querySelectorAll(".subs-toggle [data-subs]").forEach((button) => {
      button.addEventListener("click", () => {
        state.ui.subs = button.dataset.subs;
        save();
        markSubsButtons();
        paintSubs(player.currentTime || 0, video);
      });
    });
    const fsBtn = document.getElementById("fs-btn");
    if (fsBtn) fsBtn.addEventListener("click", () => { toggleWrapFullscreen(); });
    const fsExit = document.getElementById("fs-exit");
    if (fsExit) fsExit.addEventListener("click", () => { toggleWrapFullscreen(); });
    document.querySelectorAll("[data-rate]").forEach((button) => {
      button.addEventListener("click", () => {
        player.playbackRate = Number(button.dataset.rate);
        document.querySelectorAll("[data-rate]").forEach((item) => item.classList.toggle("on", item === button));
      });
    });
    const loopBtn = document.getElementById("loop-btn");
    if (loopBtn) {
      loopBtn.addEventListener("click", () => {
        loopOn = !loopOn;
        loopBtn.classList.toggle("on", loopOn);
        if (loopOn) armLoop(player.currentTime, video);
      });
    }
    const hideEn = document.getElementById("hide-en");
    const hideZh = document.getElementById("hide-zh");
    if (hideEn) hideEn.addEventListener("click", () => toggleHide("hideEn"));
    if (hideZh) hideZh.addEventListener("click", () => toggleHide("hideZh"));
    const box = document.getElementById("note-box");
    if (box) {
      box.value = state.notes[video.id] || "";
      box.addEventListener("input", () => {
        state.notes[video.id] = box.value;
        saveSoon();
      });
    }
    const copy = document.getElementById("copy-note");
    if (copy) copy.addEventListener("click", () => copyText(state.notes[video.id] || ""));
    updateWatchUI(video);
    applyHide();
  }

  function toggleHide(key) {
    state.ui[key] = !state.ui[key];
    saveSoon();
    applyHide();
  }

  function applyHide() {
    const panels = document.getElementById("panels");
    if (!panels) return;
    panels.classList.toggle("hide-zh", !!state.ui.hideZh);
    panels.classList.toggle("hide-en", !!state.ui.hideEn);
  }

  function updateWatchUI(video) {
    const note = document.getElementById("watch-note");
    if (!note) return;
    const st = vstat(video.id);
    const pct = Math.round((st.maxRatio || 0) * 100);
    note.textContent = `已看到 ${pct}%。听懂题随时可以做。`;
  }

  function highlightCue(time, video) {
    const cues = video.cues || [];
    let active = -1;
    cues.forEach((cue, index) => {
      if (cue.t <= time + 0.05) active = index;
    });
    document.querySelectorAll("[data-cue]").forEach((el) => {
      el.classList.toggle("on", Number(el.dataset.cue) === active);
    });
  }

  function armLoop(time, video) {
    const cues = video.cues || [];
    let index = 0;
    cues.forEach((cue, i) => { if (cue.t <= time + 0.2) index = i; });
    const cue = cues[index];
    if (!cue) return;
    loopStart = cue.t;
    loopEnd = cues[index + 1] ? cues[index + 1].t : cue.t + 5;
  }

  function quizView(id) {
    const video = videoById(id);
    if (!video) return missing("没有这条视频");
    quizRun = { id: video.id, i: 0, picks: [], done: false, result: null };
    return `<div data-screen="quiz">${bar("听懂题", `#/v/${encodeURIComponent(id)}`)}<div class="page" id="quiz-body"></div></div>`;
  }

  function paintQuiz() {
    const body = document.getElementById("quiz-body");
    if (!body || !quizRun) return;
    const video = videoById(quizRun.id);
    const questions = video.listening_questions || [];
    if (quizRun.done) {
      body.innerHTML = quizResult(video, questions);
      const again = document.getElementById("quiz-again");
      if (again) again.addEventListener("click", () => {
        quizRun = { id: video.id, i: 0, picks: [], done: false, result: null };
        paintQuiz();
      });
      return;
    }
    const q = questions[quizRun.i];
    const choices = q.choices.map((choice, index) => {
      const on = quizRun.picks[quizRun.i] === index ? " on" : "";
      return `<button type="button" class="choice${on}" data-choice="${index}"><span class="en" lang="en">${esc(choice.en)}</span><span class="zh">${esc(choice.zh)}</span></button>`;
    }).join("");
    const last = quizRun.i === questions.length - 1;
    body.innerHTML = `<p class="muted">第 ${quizRun.i + 1} / ${questions.length} 题 · 通过线 ${Math.round(passLine() * 100)}%（至少 ${neededCorrect(questions.length)} 题）</p>
      <h2>${esc(q.q_zh)}</h2>
      <p lang="en">${esc(q.q_en)}</p>
      ${choices}
      <button type="button" class="btn primary" id="quiz-next">${last ? "提交" : "下一题"}</button>`;
    document.getElementById("quiz-next").addEventListener("click", () => {
      if (quizRun.picks[quizRun.i] == null) {
        toast("先选一个答案");
        return;
      }
      if (quizRun.i < questions.length - 1) {
        quizRun.i += 1;
        paintQuiz();
        return;
      }
      gradeQuiz(video, questions);
      paintQuiz();
    });
  }

  function gradeQuiz(video, questions) {
    let correct = 0;
    const detail = questions.map((q, index) => {
      const pick = quizRun.picks[index];
      const right = q.choices.findIndex((choice) => choice.en === q.answer_en);
      const ok = pick === right;
      if (ok) correct += 1;
      return { ok, pick, right, q };
    });
    const ratio = correct / questions.length;
    const passed = ratio + 1e-9 >= passLine();
    const st = vstat(video.id);
    st.attempts += 1;
    st.best = Math.max(st.best || 0, ratio);
    if (passed) st.passed = true;
    st.lastQuiz = {
      correct: correct,
      total: questions.length,
      ratio: ratio,
      passed: passed,
      wrong: detail.filter((item) => !item.ok).map((item) => ({
        q_zh: item.q.q_zh,
        q_en: item.q.q_en,
        picked_zh: item.q.choices[item.pick] ? item.q.choices[item.pick].zh : "",
        answer_zh: item.q.answer_zh,
        answer_en: item.q.answer_en
      }))
    };
    save();
    quizRun.done = true;
    quizRun.result = { correct, total: questions.length, ratio, passed, detail };
  }

  function quizResult(video, questions) {
    const result = quizRun.result;
    const next = nextInModule(video);
    const lines = result.detail.map((item, index) => {
      if (item.ok) return "";
      return `<div class="card"><p>第 ${index + 1} 题</p><p>${esc(item.q.answer_zh)}</p><p class="muted" lang="en">${esc(item.q.answer_en)}</p></div>`;
    }).join("");
    const nextLink = result.passed && next
      ? `<a class="btn primary" href="#/v/${encodeURIComponent(next.id)}">下一条</a>`
      : `<a class="btn" href="#/class">返回课堂</a>`;
    return `<p class="pass-mark" data-result="${result.passed ? "pass" : "fail"}">${result.passed ? "过关" : "还没过"}</p>
      <p>${result.correct} / ${result.total} · ${Math.round(result.ratio * 100)}%（通过线 ${Math.round(passLine() * 100)}%）</p>
      ${result.passed ? "<p>成绩会留在这台手机上。</p>" : "<p>再看一遍讲师原话，然后重做。已经过关的不会被这次取消。</p>"}
      ${lines}
      <button type="button" class="btn" id="quiz-again">再做一次</button>
      ${nextLink}`;
  }

  function englishView() {
    const cats = [{ id: "all", title_zh: "全部" }].concat(DB.english.categories);
    const chips = cats.map((cat) => `<button type="button" class="opt ${englishCat === cat.id ? "on" : ""}" data-cat="${esc(cat.id)}">${esc(cat.title_zh)}</button>`).join("");
    const phrases = DB.english.phrases.map((phrase) => `<div class="card phrase" data-cat="${esc(phrase.cat)}">
        ${speakBtn(phrase.audio_id)}
        <p>${esc(phrase.zh)}</p>
        <p class="muted small">${esc(phrase.when_zh)}</p>
        <p class="muted small">${esc(phrase.source_zh)}</p>
      </div>`).join("");
    const patterns = DB.english.patterns.map((pattern) => `<div data-cat="${esc(pattern.cat)}" class="phrase">${patternCard(pattern)}</div>`).join("");
    return `<div data-screen="english">${bar("荷官英语", "#/")}
      <div class="page">
        <p class="muted">点一下听。有 mp3 就播录音，没有就暂时用浏览器的美式英语。</p>
        <div class="chips" id="cats">${chips}</div>
        <h2 class="sec">句型</h2>
        ${patterns}
        <h2 class="sec">喊话和短语</h2>
        ${phrases}
      </div>
    </div>`;
  }

  function applyEnglishFilter() {
    document.querySelectorAll("#cats .opt").forEach((button) => {
      button.classList.toggle("on", button.dataset.cat === englishCat);
    });
    document.querySelectorAll(".phrase").forEach((el) => {
      el.hidden = englishCat !== "all" && el.dataset.cat !== englishCat;
    });
  }

  function rulesView() {
    const items = DB.rules.sections.map((section) => `<a class="card" style="text-decoration:none" href="#/rules/${esc(section.id)}">
      <strong>${esc(section.title_zh)}</strong>
      <div class="muted" lang="en">${esc(section.title_en)}</div>
      <div class="small muted">${esc(section.source_zh)}</div>
    </a>`).join("");
    return `<div data-screen="rules">${bar("游戏规则", "#/")}
      <div class="page">
        <p class="callout">数字和程序以这版讲义为准。讲义没写的会标明。Turning Stone 考试日期、笔试还是上桌：没记录。</p>
        <a class="btn primary" id="download-pdf" href="./handouts/Blackjack_Training_Exact.pdf" download="Blackjack_Training_Exact.pdf">下载讲义 PDF</a>
        ${items}
      </div>
    </div>`;
  }

  function ruleView(id) {
    const section = DB.rules.sections.find((item) => item.id === id);
    if (!section) return missing("没有这一节");
    const blocks = (section.blocks || []).map(renderBlock).join("");
    return `<div data-screen="rule">${bar(section.title_zh, "#/rules")}
      <div class="page">
        <p class="muted" lang="en">${esc(section.title_en)}</p>
        <p class="small muted">${esc(section.source_zh)}</p>
        ${blocks}
      </div>
    </div>`;
  }

  function renderBlock(block) {
    if (block.type === "p") return `<p>${esc(block.text)}</p>`;
    if (block.type === "quote") {
      return `<blockquote class="quote" lang="en">${esc(block.en)}</blockquote>${block.zh ? `<p class="muted">${esc(block.zh)}</p>` : ""}`;
    }
    if (block.type === "callout") return `<div class="callout ${esc(block.tone || "")}">${esc(block.text)}</div>`;
    if (block.type === "image") {
      return `<button type="button" class="shot" data-full="${esc(block.src)}"><img src="${esc(block.src)}" alt="${esc(block.alt || "讲义")}">点开看原件</button>`;
    }
    if (block.type === "table") {
      const head = "<tr>" + block.headers.map((cell) => `<th>${esc(cell)}</th>`).join("") + "</tr>";
      const rows = block.rows.map((row) => "<tr>" + row.map((cell) => `<td>${esc(cell)}</td>`).join("") + "</tr>").join("");
      return `<div class="hscroll"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
    }
    if (block.type === "paycards") {
      return block.cards.map((card) => `<div class="paycard"><strong>${esc(card.title)}</strong>${card.lines.map((line) => `<div>${esc(line)}</div>`).join("")}</div>`).join("");
    }
    if (block.type === "calls") return (block.audio_ids || []).map(speakBtn).join("");
    return "";
  }

  function notesView() {
    const cards = DB.videos.videos.map((video) => `<div class="card">
      <h3 lang="en">${esc(video.title)}</h3>
      <textarea class="note-box" data-note="${esc(video.id)}" placeholder="还没有笔记">${esc(state.notes[video.id] || "")}</textarea>
    </div>`).join("");
    return `<div data-screen="notes">${bar("学习笔记", "#/")}
      <div class="page">
        <p class="muted">每条视频一份。保存在这台手机。</p>
        <div class="row-btns">
          <button type="button" class="btn" id="copy-all">复制全部</button>
          <button type="button" class="btn" id="export-notes">导出文本</button>
        </div>
        <pre id="export-preview" class="card" hidden></pre>
        ${cards}
      </div>
    </div>`;
  }

  function notesText() {
    const lines = ["Blackjack 学习app 笔记", ""];
    DB.videos.videos.forEach((video) => {
      lines.push("## " + video.title);
      lines.push((state.notes[video.id] || "").trim() || "（空）");
      lines.push("");
    });
    return lines.join("\n");
  }

  function practiceView() {
    const game = `<a class="card gold" style="text-decoration:none" href="#/game/times" data-game-entry>
        <strong>小游戏 · 九九心算</strong>
        <div class="muted">先读题目，隔两秒报答案，锁屏也能听</div>
        <p class="small">也可以自己答题，错题会收进错题本。</p>
      </a>`;
    const cards = DB.drills.drills.map((drill) => {
      const stat = state.drills[drill.id];
      const best = stat ? `最好 ${Math.round(stat.best * 100)}%` : "";
      return `<a class="card" style="text-decoration:none" href="#/practice/${esc(drill.id)}">
        <strong>${esc(drill.title_zh)}</strong>
        <div class="muted" lang="en">${esc(drill.title_en || "")}</div>
        <p class="small">${esc(drill.blurb_zh || "")}</p>
        ${best ? `<p class="small muted">${best}</p>` : ""}
      </a>`;
    }).join("");
    return `<div data-screen="practice">${bar("练习与复习", "#/")}<div class="page">${game}${cards}</div></div>`;
  }

  function drillView(id) {
    const drill = DB.drills.drills.find((item) => item.id === id);
    if (!drill) return missing("没有这个练习");
    if (drill.kind === "listening") return listeningView(drill);
    session = {
      id: drill.id,
      i: 0,
      order: drill.questions.map((_, index) => index),
      correct: 0,
      checked: false,
      finished: false
    };
    return `<div data-screen="drill">${bar(drill.title_zh, "#/practice")}<div class="page" id="drill-body"></div></div>`;
  }

  function listeningView(drill) {
    const passed = DB.videos.videos.filter((video) => vstat(video.id).passed);
    const list = passed.length
      ? passed.map((video) => `<a class="hit" href="#/v/${encodeURIComponent(video.id)}/quiz"><span lang="en">${esc(video.title)}</span><div class="muted">再做一遍听懂题</div></a>`).join("")
      : "<p>还没有过关的视频。看完一条并通过听懂题之后，可以在这里重做。</p>";
    return `<div data-screen="drill">${bar(drill.title_zh, "#/practice")}<div class="page"><p>${esc(drill.blurb_zh || "")}</p>${list}</div></div>`;
  }

  function paintDrill() {
    const body = document.getElementById("drill-body");
    if (!body || !session) return;
    const drill = DB.drills.drills.find((item) => item.id === session.id);
    const total = session.order.length;
    if (session.finished) {
      const ratio = total ? session.correct / total : 0;
      const stat = state.drills[drill.id] || { best: 0, last: 0 };
      stat.last = ratio;
      stat.best = Math.max(stat.best || 0, ratio);
      state.drills[drill.id] = stat;
      save();
      body.innerHTML = `<p class="pass-mark" data-drill-result="done">${session.correct} / ${total}</p>
        <p>${Math.round(ratio * 100)}%。这组成绩存在这台手机上。最好 ${Math.round(stat.best * 100)}%。</p>
        <p class="muted">练习不代替听懂题。</p>
        <button type="button" class="btn primary" id="drill-restart">再来一组</button>
        <a class="btn" href="#/practice">返回练习</a>`;
      document.getElementById("drill-restart").addEventListener("click", () => {
        session.i = 0;
        session.correct = 0;
        session.checked = false;
        session.finished = false;
        session.order = session.order.slice().reverse();
        paintDrill();
      });
      return;
    }
    const q = drill.questions[session.order[session.i]];
    body.innerHTML = `<p class="muted">${esc(drill.blurb_zh || "")}</p>
      <p class="small muted">第 ${session.i + 1} / ${total}</p>
      ${questionHTML(q)}
      <div id="explain"></div>
      <button type="button" class="btn primary" id="drill-check">${session.checked ? (session.i === total - 1 ? "看成绩" : "下一题") : "核对"}</button>`;
    const box = document.getElementById("note-box");
    if (box && q.prefill) box.value = "";
    document.getElementById("drill-check").addEventListener("click", () => onDrillCheck(drill, q, total));
    document.querySelectorAll("[data-choice]").forEach((button) => {
      button.addEventListener("click", () => {
        if (session.checked) return;
        session.pick = Number(button.dataset.choice);
        document.querySelectorAll("[data-choice]").forEach((item) => item.classList.toggle("on", item === button));
      });
    });
    document.querySelectorAll("[data-kind]").forEach((button) => {
      button.addEventListener("click", () => {
        if (session.checked) return;
        session.kind = button.dataset.kind;
        document.querySelectorAll("[data-kind]").forEach((item) => item.classList.toggle("on", item === button));
      });
    });
  }

  function questionHTML(q) {
    const spoken = q.audio_id ? speakBtn(q.audio_id) : "";
    if (q.type === "choice") {
      const choices = q.choices.map((choice, index) => `<button type="button" class="choice" data-choice="${index}">${esc(choice)}</button>`).join("");
      return `<h2>${esc(q.prompt_zh)}</h2>${q.prompt_en ? `<p lang="en">${esc(q.prompt_en)}</p>` : ""}${spoken}${choices}`;
    }
    if (q.type === "hand") {
      return `<h2>这手牌是多少？</h2><p class="pass-mark" lang="en">${esc(q.cards)}</p>${spoken}
        <div class="kinds">
          <button type="button" data-kind="soft">软牌</button>
          <button type="button" data-kind="hard">硬牌</button>
          <button type="button" data-kind="bust">爆牌</button>
        </div>
        <label class="small">总数<input id="total-box" class="field" inputmode="numeric" autocomplete="off"></label>`;
    }
    return `<h2>${esc(q.prompt_zh)}</h2>${q.prompt_en ? `<p lang="en">${esc(q.prompt_en)}</p>` : ""}${spoken}
      <input id="total-box" class="field" inputmode="decimal" autocomplete="off" placeholder="数字">`;
  }

  function onDrillCheck(drill, q, total) {
    if (!session.checked) {
      const verdict = judge(q);
      session.checked = true;
      if (verdict.ok) session.correct += 1;
      const explain = document.getElementById("explain");
      explain.innerHTML = `<div class="callout ${verdict.ok ? "felt" : ""}">${verdict.ok ? "对。" : "不对。"} ${esc(q.explain_zh || "")}</div>`;
      document.getElementById("drill-check").textContent = session.i === total - 1 ? "看成绩" : "下一题";
      return;
    }
    if (session.i === total - 1) {
      session.finished = true;
      paintDrill();
      return;
    }
    session.i += 1;
    session.checked = false;
    session.pick = null;
    session.kind = null;
    paintDrill();
  }

  function judge(q) {
    if (q.type === "choice") return { ok: session.pick === q.answer };
    if (q.type === "hand") {
      const raw = (document.getElementById("total-box") || {}).value || "";
      const total = Number(String(raw).replace(/[^0-9.]/g, ""));
      return { ok: session.kind === q.kind && total === Number(q.total) };
    }
    const raw = (document.getElementById("total-box") || {}).value || "";
    const num = Number(String(raw).replace(/[$,\s]/g, ""));
    return { ok: Number.isFinite(num) && Math.abs(num - Number(q.answer)) < 0.001 };
  }


  const ZH_DIG = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  const TIMES_PAUSE = 1500;
  const TIMES_TAIL = 1.2;
  const TIMES_HEAD = 0.3;
  let timesCueFile = null;
  let timesClipFile = null;
  let timesLastT = 0;
  let timesLoops = 0;
  let timesReviewUrl = null;
  let timesMarkTimer = 0;
  let timesCtx = null;

  function timesPrefs() {
    if (!state.ui.times || typeof state.ui.times !== "object") {
      state.ui.times = {};
    }
    const prefs = state.ui.times;
    if (typeof prefs.muted !== "boolean") prefs.muted = false;
    const sec = Number(prefs.thinkSec);
    prefs.thinkSec = [1, 2, 3, 4, 5].includes(sec) ? sec : 2;
    if (!prefs.wrongs || typeof prefs.wrongs !== "object") prefs.wrongs = {};
    return prefs;
  }

  function timesThinkSec() {
    return timesPrefs().thinkSec;
  }

  function timesRhyme(a, b) {
    const x = Math.min(a, b);
    const y = Math.max(a, b);
    const product = a * b;
    const left = ZH_DIG[x] + ZH_DIG[y];
    if (product < 10) return left + "得" + ZH_DIG[product];
    if (product === 10) return left + "一十";
    if (product < 20) return left + "十" + ZH_DIG[product - 10];
    if (product % 10 === 0) return left + ZH_DIG[product / 10] + "十";
    return left + ZH_DIG[Math.floor(product / 10)] + "十" + ZH_DIG[product % 10];
  }

  function timesZhNum(n) {
    if (n < 10) return ZH_DIG[n];
    if (n === 10) return "十";
    if (n < 20) return "十" + ZH_DIG[n - 10];
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    if (ones === 0) return ZH_DIG[tens] + "十";
    return ZH_DIG[tens] + "十" + ZH_DIG[ones];
  }

  function timesQuestionText(a, b) {
    return timesZhNum(a) + "乘" + timesZhNum(b);
  }

  function timesAnswerText(a, b) {
    return timesZhNum(a * b);
  }

  function allTimesPairs() {
    const list = [];
    for (let a = 1; a <= 9; a += 1) {
      for (let b = 1; b <= 9; b += 1) list.push([a, b]);
    }
    return list;
  }

  function shuffleTimes(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function freshTimesDeck(last) {
    const deck = shuffleTimes(allTimesPairs());
    if (last && deck.length > 1 && deck[0][0] === last[0] && deck[0][1] === last[1]) {
      const swap = deck[0];
      deck[0] = deck[1];
      deck[1] = swap;
    }
    return deck;
  }

  function localDateKey(date) {
    const d = date || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function shiftDateKey(key, delta) {
    const parts = String(key || "").split("-").map(Number);
    const d = new Date(parts[0], (parts[1] || 1) - 1, parts[2] || 1);
    d.setDate(d.getDate() + delta);
    return localDateKey(d);
  }

  function timesDateLabel(key) {
    const today = localDateKey();
    if (key === "all") return "全部错题";
    if (key === today) return "今天";
    if (key === shiftDateKey(today, -1)) return "昨天";
    const parts = String(key).split("-");
    if (parts.length === 3) return Number(parts[1]) + "月" + Number(parts[2]) + "日";
    return key;
  }

  function timesWrongStore() {
    return timesPrefs().wrongs;
  }

  function timesFactsFor(dayKey) {
    const store = timesWrongStore();
    const map = {};
    const add = (entry) => {
      if (!entry) return;
      const k = entry.a + "x" + entry.b;
      if (!map[k]) map[k] = { a: entry.a, b: entry.b, n: 0 };
      map[k].n += Number(entry.n) || 1;
    };
    if (dayKey === "all") {
      Object.keys(store).forEach((day) => {
        Object.keys(store[day] || {}).forEach((k) => add(store[day][k]));
      });
    } else {
      Object.keys(store[dayKey] || {}).forEach((k) => add(store[dayKey][k]));
    }
    return Object.keys(map).map((k) => map[k]).sort((x, y) => y.n - x.n || x.a - y.a || x.b - y.b);
  }

  function logTimesWrong(a, b) {
    const aa = Number(a);
    const bb = Number(b);
    if (!(aa >= 1 && aa <= 9 && bb >= 1 && bb <= 9)) return;
    const store = timesWrongStore();
    const day = localDateKey();
    if (!store[day] || typeof store[day] !== "object") store[day] = {};
    const key = aa + "x" + bb;
    const cur = store[day][key] || { a: aa, b: bb, n: 0 };
    cur.a = aa;
    cur.b = bb;
    cur.n = (Number(cur.n) || 0) + 1;
    cur.last = Date.now();
    store[day][key] = cur;
    saveSoon();
  }

  function timesAudioEl() {
    return document.getElementById("times-audio");
  }

  function clearTimesReviewUrl() {
    if (timesReviewUrl) {
      try { URL.revokeObjectURL(timesReviewUrl); } catch (err) { /* ignore */ }
      timesReviewUrl = null;
    }
  }

  function clearTimesSession() {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.metadata = null;
      ["play", "pause", "stop", "nexttrack", "previoustrack", "seekbackward", "seekforward"].forEach((action) => {
        try { navigator.mediaSession.setActionHandler(action, null); } catch (err) { /* unsupported */ }
      });
    } catch (err) { /* no media session */ }
  }

  function stopTimes(clear) {
    if (timesTimer) {
      clearTimeout(timesTimer);
      timesTimer = 0;
    }
    if (timesTick) {
      clearInterval(timesTick);
      timesTick = 0;
    }
    try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (err) { /* no speech */ }
    const audio = timesAudioEl();
    if (audio) {
      audio.ontimeupdate = null;
      audio.onended = null;
      try { audio.pause(); } catch (err) { /* ignore */ }
      if (clear) {
        try {
          audio.removeAttribute("src");
          audio.load();
        } catch (err) { /* ignore */ }
        clearTimesReviewUrl();
        clearTimesSession();
      }
    }
    if (clear && timesPlay) timesPlay.running = false;
  }

  async function loadTimesCues() {
    if (timesCueFile) return timesCueFile;
    const res = await fetch("./audio/times/cues.json");
    if (!res.ok) throw new Error("cues");
    timesCueFile = await res.json();
    return timesCueFile;
  }

  async function loadTimesClips() {
    if (timesClipFile) return timesClipFile;
    const res = await fetch("./audio/times/clips.json");
    if (!res.ok) throw new Error("clips");
    timesClipFile = await res.json();
    return timesClipFile;
  }

  function timesView(mode) {
    const autoOn = mode === "quiz" || mode === "wrongs" ? "" : " on";
    const quizOn = mode === "quiz" ? " on" : "";
    const wrongOn = mode === "wrongs" ? " on" : "";
    return `<div data-screen="times">${bar("九九心算", "#/")}
      <div class="page times-page">
        <div class="toggles times-modes">
          <a class="btn${autoOn}" href="#/game/times">听算</a>
          <a class="btn${quizOn}" href="#/game/times/quiz">自己答题</a>
          <a class="btn${wrongOn}" href="#/game/times/wrongs">错题本</a>
        </div>
        <audio id="times-audio" playsinline webkit-playsinline preload="auto"></audio>
        <div id="times-body"></div>
      </div>
    </div>`;
  }

  function bindTimes(mode) {
    const keep = timesPlay
      && timesPlay.mode === mode
      && !timesPlay.review
      && (timesPlay.running || (!timesPlay.finished && timesPlay.mode !== "wrongs"));
    if (!keep) {
      stopTimes(true);
      timesPlay = { mode: mode, running: false, finished: false, asked: 0 };
    }
    paintTimes();
    loadTimesCues().catch(() => {});
    loadTimesClips().catch(() => {});
    const audio = timesAudioEl();
    const pack = timesCueFile && timesCueFile.gaps && timesCueFile.gaps[String(timesThinkSec())];
    if (audio && pack && mode === "auto" && !timesPlay.running) {
      audio.preload = "auto";
      if (!audio.getAttribute("src")) audio.src = pack.src;
    }
  }

  function paintTimes() {
    const body = document.getElementById("times-body");
    if (!body || !timesPlay) return;
    if (timesPlay.running && (timesPlay.mode === "auto" || (timesPlay.review && timesPlay.review.kind === "listen"))) {
      paintTimesAuto(body);
      return;
    }
    if (timesPlay.mode === "quiz" || (timesPlay.review && timesPlay.review.kind === "quiz" && (timesPlay.running || timesPlay.finished))) {
      paintTimesQuiz(body);
      return;
    }
    if (timesPlay.mode === "wrongs") {
      paintTimesWrongs(body);
      return;
    }
    if (timesPlay.mode === "quiz") paintTimesQuiz(body);
    else paintTimesAuto(body);
  }

  function timesSecButtons() {
    const cur = timesThinkSec();
    return [1, 2, 3, 4, 5].map((sec) => {
      const on = sec === cur ? " on" : "";
      return `<button type="button" class="btn${on}" data-times-sec="${sec}" aria-pressed="${sec === cur ? "true" : "false"}">${sec}秒</button>`;
    }).join("");
  }

  function timesMuteButton(extra) {
    const muted = timesPrefs().muted;
    const label = muted ? "已静音，点此开启" : "正在朗读，点此静音";
    const cls = muted ? "quiet times-mute is-muted" : "quiet times-mute";
    return `<button type="button" class="${cls}${extra ? " " + extra : ""}" data-times-mute aria-pressed="${muted ? "true" : "false"}">${label}</button>`;
  }

  function fmtMs(ms) {
    const sec = Math.max(0, Number(ms) || 0) / 1000;
    return (Math.round(sec * 10) / 10).toFixed(1) + " 秒";
  }

  function paintTimesAuto(body) {
    const prefs = timesPrefs();
    if (!timesPlay.running) {
      const last = timesPlay.asked ? `<p class="times-count">刚才听了 ${timesPlay.asked} 题</p>` : "";
      const reviewNote = "";
      body.innerHTML = `<p class="muted">先读「几乘几」，隔一会儿再报答案。开始后可以锁屏或把手机放进口袋听，不必看屏幕。</p>
        <div class="card">
          <div class="muted">题目和答案之间的间隔</div>
          <div class="row-btns times-secs">${timesSecButtons()}</div>
        </div>
        ${timesMuteButton()}
        <button type="button" class="btn primary times-start" data-times-start>开始</button>
        ${last}`;
      bindTimesChrome();
      return;
    }
    const a = timesPlay.a;
    const b = timesPlay.b;
    const asked = timesPlay.asked;
    const review = timesPlay.review;
    const block = review ? (timesPlay.items ? timesPlay.items.length : 0) : 81;
    const round = block ? ((asked - 1) % block) + 1 : asked;
    const countLabel = review
      ? `巩固 · ${esc(review.label)} · 已练 ${asked} 题 · 这组 ${round} / ${block}`
      : `已练 ${asked} 题 · 本组 ${round} / 81`;
    const count = `<p class="times-count" id="times-count">${countLabel}</p>`;
    const problem = `<p class="times-q" id="times-q" data-times-fact="${a}x${b}">${a} × ${b}</p>`;
    let mid = "";
    if (timesPlay.phase === "answer") {
      mid = `<p class="times-ans" id="times-ans">${a * b}</p>
        <p class="times-rhyme" id="times-rhyme">${esc(timesAnswerText(a, b))}</p>`;
    } else {
      mid = `<p class="times-spoken" id="times-spoken">${esc(timesQuestionText(a, b))}</p>
        <p class="times-tick" id="times-tick"></p>
        <div class="times-meter" aria-hidden="true"><div class="times-meter-fill" id="times-fill" style="width:100%"></div></div>`;
    }
    const pauseLabel = timesPlay.paused ? "继续" : "暂停";
    const pauseAttr = timesPlay.paused ? "data-times-resume" : "data-times-pause";
    const pausedNote = timesPlay.paused ? `<p class="times-paused">已暂停</p>` : "";
    const back = review ? `<button type="button" class="btn" data-times-back-wrongs>返回错题本</button>` : "";
    body.innerHTML = `${count}${problem}${mid}${pausedNote}
      <div class="times-phase" data-times-phase="${esc(timesPlay.phase || "question")}" hidden></div>
      <button type="button" class="times-mark" id="times-mark" data-times-mark>刚才那题我错了</button>
      <div class="row-btns">
        <button type="button" class="btn primary" ${pauseAttr}>${pauseLabel}</button>
        <button type="button" class="btn" data-times-stop>结束</button>
      </div>
      ${timesMuteButton()}
      ${back}`;
    bindTimesChrome();
    paintTimesTick();
  }

  function bindTimesChrome() {
    const body = document.getElementById("times-body");
    if (!body) return;
    body.querySelectorAll("[data-times-sec]").forEach((button) => {
      button.addEventListener("click", () => {
        timesPrefs().thinkSec = Number(button.dataset.timesSec);
        saveSoon();
        const audio = timesAudioEl();
        if (audio && !timesPlay.running && timesCueFile && timesCueFile.gaps) {
          const pack = timesCueFile.gaps[String(timesThinkSec())];
          if (pack) audio.src = pack.src;
        }
        paintTimes();
      });
    });
    const mute = body.querySelector("[data-times-mute]");
    if (mute) {
      mute.addEventListener("click", () => {
        timesPrefs().muted = !timesPrefs().muted;
        saveSoon();
        const audio = timesAudioEl();
        if (audio) audio.muted = timesPrefs().muted;
        paintTimes();
      });
    }
    const start = body.querySelector("[data-times-start]");
    if (start) start.addEventListener("click", () => startTimesAuto());
    const pause = body.querySelector("[data-times-pause]");
    if (pause) pause.addEventListener("click", () => pauseTimesAuto());
    const resume = body.querySelector("[data-times-resume]");
    if (resume) resume.addEventListener("click", () => resumeTimesAuto());
    const stop = body.querySelector("[data-times-stop]");
    if (stop) {
      stop.addEventListener("click", () => {
        if (timesPlay && timesPlay.mode === "quiz") finishTimesQuiz();
        else if (timesPlay && timesPlay.review && timesPlay.review.kind === "quiz") finishTimesQuiz();
        else stopTimesAuto();
      });
    }
    const mark = body.querySelector("[data-times-mark]");
    if (mark) mark.addEventListener("click", () => markTimesWrong());
    const back = body.querySelector("[data-times-back-wrongs]");
    if (back) back.addEventListener("click", () => backToTimesWrongs());
    const quiz20 = body.querySelector("[data-times-quiz='20']");
    if (quiz20) quiz20.addEventListener("click", () => startTimesQuiz("20"));
    const quiz60 = body.querySelector("[data-times-quiz='60']");
    if (quiz60) quiz60.addEventListener("click", () => startTimesQuiz("60"));
    const again = body.querySelector("[data-times-again]");
    if (again) {
      again.addEventListener("click", () => {
        if (timesPlay && timesPlay.review) startTimesReviewQuiz(timesPlay.review.key);
        else startTimesQuiz(timesPlay.kind || "20");
      });
    }
    body.querySelectorAll("[data-times-key]").forEach((button) => {
      button.addEventListener("click", () => onTimesKey(button.dataset.timesKey));
    });
    body.querySelectorAll("[data-times-review]").forEach((button) => {
      button.addEventListener("click", () => {
        const day = button.dataset.timesReview;
        const kind = button.dataset.timesKind || "listen";
        if (kind === "quiz") startTimesReviewQuiz(day);
        else startTimesReviewListen(day);
      });
    });
  }

  function wavBlob(float32, sampleRate) {
    const n = float32.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const view = new DataView(buf);
    const write = (offset, text) => {
      for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, "RIFF");
    view.setUint32(4, 36 + n * 2, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, n * 2, true);
    const out = new Int16Array(buf, 44);
    for (let i = 0; i < n; i += 1) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  function monoAtRate(buf, sr) {
    const data = buf.getChannelData(0);
    if (buf.sampleRate === sr) return data;
    const ratio = buf.sampleRate / sr;
    const n = Math.max(1, Math.round(buf.length / ratio));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      out[i] = data[Math.min(buf.length - 1, Math.floor(i * ratio))];
    }
    return out;
  }

  async function stitchTimesFacts(facts, gapSec) {
    const clips = await loadTimesClips();
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error("no AudioContext");
    if (!timesCtx) timesCtx = new AC();
    if (timesCtx.state === "suspended") {
      try { await timesCtx.resume(); } catch (err) { /* ignore */ }
    }
    const sr = timesCtx.sampleRate;
    const decode = async (url) => {
      const res = await fetch(url);
      const raw = await res.arrayBuffer();
      return await timesCtx.decodeAudioData(raw.slice(0));
    };
    const silence = (sec) => new Float32Array(Math.round(sr * sec));
    const qCache = {};
    const aCache = {};
    const parts = [silence(TIMES_HEAD)];
    const items = [];
    let t = TIMES_HEAD;
    for (let i = 0; i < facts.length; i += 1) {
      const a = facts[i].a;
      const b = facts[i].b;
      const qk = a + "x" + b;
      const pk = String(a * b);
      if (!clips.questions[qk] || !clips.answers[pk]) continue;
      if (!qCache[qk]) qCache[qk] = monoAtRate(await decode(clips.questions[qk].src), sr);
      if (!aCache[pk]) aCache[pk] = monoAtRate(await decode(clips.answers[pk].src), sr);
      const qArr = qCache[qk];
      const aArr = aCache[pk];
      const qStart = t;
      parts.push(qArr);
      t += qArr.length / sr;
      const qEnd = t;
      parts.push(silence(gapSec));
      t += gapSec;
      const aStart = t;
      parts.push(aArr);
      t += aArr.length / sr;
      const aEnd = t;
      parts.push(silence(TIMES_TAIL));
      t += TIMES_TAIL;
      items.push({
        a: a,
        b: b,
        product: a * b,
        q: clips.questions[qk].text,
        ans: clips.answers[pk].text,
        qStart: Math.round(qStart * 1000) / 1000,
        qEnd: Math.round(qEnd * 1000) / 1000,
        aStart: Math.round(aStart * 1000) / 1000,
        aEnd: Math.round(aEnd * 1000) / 1000,
        end: Math.round(t * 1000) / 1000
      });
    }
    if (!items.length) throw new Error("empty stitch");
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const pcm = new Float32Array(total);
    let offset = 0;
    parts.forEach((part) => {
      pcm.set(part, offset);
      offset += part.length;
    });
    const url = URL.createObjectURL(wavBlob(pcm, sr));
    return { url: url, items: items, duration: t };
  }

  async function unlockTimesAudio(audio) {
    if (!audio) return;
    try {
      const clips = timesClipFile || await loadTimesClips();
      const src = (clips.silence && clips.silence.src) || "./audio/times/clips/silence.mp3";
      audio.src = src;
      audio.muted = false;
      await audio.play();
      audio.pause();
    } catch (err) { /* unlock best-effort */ }
  }

  function armTimesSession(label) {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: label || "九九心算 · 听算",
        artist: "Blackjack 学习app",
        album: "听算",
        artwork: [
          { src: new URL("./icons/icon-192.png", document.baseURI).href, sizes: "192x192", type: "image/png" },
          { src: new URL("./icons/icon-512.png", document.baseURI).href, sizes: "512x512", type: "image/png" }
        ]
      });
      navigator.mediaSession.setActionHandler("play", () => { resumeTimesAuto(); });
      navigator.mediaSession.setActionHandler("pause", () => { pauseTimesAuto(); });
      navigator.mediaSession.setActionHandler("stop", () => { stopTimesAuto(); });
      // nexttrack is not mapped to 记错题: iOS lock-screen next is unreliable
      // and usually means skip, not "I got it wrong".
    } catch (err) { /* media session optional */ }
  }

  function updateTimesSessionTitle(item, phase) {
    if (!navigator.mediaSession || !item) return;
    const q = timesQuestionText(item.a, item.b);
    const title = phase === "answer" ? q + "，" + timesAnswerText(item.a, item.b) : q;
    try {
      const review = timesPlay && timesPlay.review ? "巩固 · " + timesPlay.review.label : "听算";
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title,
        artist: "九九心算 · " + review,
        album: "听算",
        artwork: [
          { src: new URL("./icons/icon-192.png", document.baseURI).href, sizes: "192x192", type: "image/png" },
          { src: new URL("./icons/icon-512.png", document.baseURI).href, sizes: "512x512", type: "image/png" }
        ]
      });
    } catch (err) { /* ignore */ }
  }

  function armTimesAudio() {
    const audio = timesAudioEl();
    if (!audio) return;
    audio.ontimeupdate = () => syncTimesFromAudio();
    audio.onended = () => {
      if (!timesPlay || !timesPlay.running) return;
      try {
        audio.currentTime = 0;
        audio.play();
      } catch (err) { /* loop fallback */ }
    };
    if (timesTick) clearInterval(timesTick);
    timesTick = setInterval(() => {
      if (timesPlay && timesPlay.running && !timesPlay.paused) syncTimesFromAudio();
    }, 200);
  }

  function syncTimesFromAudio() {
    if (!timesPlay || !timesPlay.running || !timesPlay.items || !timesPlay.items.length) return;
    const audio = timesAudioEl();
    if (!audio) return;
    const t = audio.currentTime || 0;
    if (t + 1 < timesLastT) timesLoops += 1;
    timesLastT = t;
    const items = timesPlay.items;
    let idx = 0;
    for (let i = 0; i < items.length; i += 1) {
      if (t >= items[i].qStart) idx = i;
      else break;
    }
    const item = items[idx];
    const phase = t >= item.aStart ? "answer" : "question";
    if (phase === "answer") {
      const last = timesPlay.lastRevealed;
      if (!last || last.a !== item.a || last.b !== item.b) {
        timesPlay.prevRevealed = last || null;
        timesPlay.lastRevealed = { a: item.a, b: item.b, at: Date.now() };
      }
    }
    const changed = timesPlay.a !== item.a || timesPlay.b !== item.b || timesPlay.phase !== phase;
    timesPlay.a = item.a;
    timesPlay.b = item.b;
    timesPlay.phase = phase;
    timesPlay.itemIndex = idx;
    timesPlay.deadline = (timesPlay.itemStart = item.qEnd, item.aStart);
    timesPlay.asked = timesLoops * items.length + idx + 1;
    if (changed) {
      paintTimes();
      updateTimesSessionTitle(item, phase);
    } else if (phase === "question") {
      paintTimesTick();
    }
  }

  function paintTimesTick() {
    if (!timesPlay || timesPlay.phase !== "question" || !timesPlay.items) return;
    const audio = timesAudioEl();
    const item = timesPlay.items[timesPlay.itemIndex || 0];
    if (!item) return;
    const now = audio ? audio.currentTime : 0;
    const left = Math.max(0, item.aStart - now);
    const total = Math.max(0.01, item.aStart - item.qEnd);
    const tick = document.getElementById("times-tick");
    const fill = document.getElementById("times-fill");
    if (tick) tick.textContent = left > 0.05 ? String(Math.max(1, Math.ceil(left))) : "";
    if (fill) fill.style.width = (Math.max(0, Math.min(100, (left / total) * 100))) + "%";
  }

  async function startTimesAuto() {
    try {
      const cues = await loadTimesCues();
      const gap = timesThinkSec();
      const pack = cues.gaps && cues.gaps[String(gap)];
      if (!pack || !pack.items || !pack.items.length) {
        toast("听算音频还没有准备好");
        return;
      }
      const audio = timesAudioEl();
      if (!audio) return;
      stopTimes(false);
      timesPlay = {
        mode: "auto",
        running: true,
        paused: false,
        finished: false,
        asked: 0,
        gap: gap,
        items: pack.items,
        a: pack.items[0].a,
        b: pack.items[0].b,
        phase: "question",
        lastRevealed: null,
        prevRevealed: null,
        review: null
      };
      timesLoops = 0;
      timesLastT = 0;
      audio.loop = true;
      audio.muted = timesPrefs().muted;
      audio.src = pack.src;
      audio.currentTime = 0;
      await audio.play();
      armTimesSession("九九心算 · 听算");
      armTimesAudio();
      syncTimesFromAudio();
      paintTimes();
    } catch (err) {
      toast("这一次没能开始播放，请再点一次开始");
    }
  }

  async function startTimesReviewListen(dayKey) {
    const rows = timesFactsFor(dayKey);
    if (!rows.length) {
      toast(timesDateLabel(dayKey) + "还没有错题");
      return;
    }
    const audio = timesAudioEl();
    if (!audio) return;
    try { await unlockTimesAudio(audio); } catch (err) { /* continue */ }
    toast("正在准备这组听算…");
    let facts = shuffleTimes(rows.map((row) => ({ a: row.a, b: row.b })));
    if (facts.length > 1 && timesPlay && timesPlay.last && facts[0].a === timesPlay.last.a && facts[0].b === timesPlay.last.b) {
      const tmp = facts[0];
      facts[0] = facts[1];
      facts[1] = tmp;
    }
    let stitched = null;
    try {
      stitched = await stitchTimesFacts(facts, timesThinkSec());
    } catch (err) {
      toast("这组听算准备失败，请稍后再试");
      return;
    }
    stopTimes(false);
    clearTimesReviewUrl();
    timesReviewUrl = stitched.url;
    timesPlay = {
      mode: "auto",
      running: true,
      paused: false,
      finished: false,
      asked: 0,
      gap: timesThinkSec(),
      items: stitched.items,
      a: stitched.items[0].a,
      b: stitched.items[0].b,
      phase: "question",
      lastRevealed: null,
      prevRevealed: null,
      review: { key: dayKey, label: timesDateLabel(dayKey), kind: "listen" }
    };
    timesLoops = 0;
    timesLastT = 0;
    audio.loop = true;
    audio.muted = timesPrefs().muted;
    audio.src = stitched.url;
    audio.currentTime = 0;
    try {
      await audio.play();
    } catch (err) {
      toast("请再点一次开始听算");
      return;
    }
    armTimesSession("巩固 · " + timesDateLabel(dayKey));
    armTimesAudio();
    syncTimesFromAudio();
    paintTimes();
  }

  function startTimesReviewQuiz(dayKey) {
    const rows = timesFactsFor(dayKey);
    if (!rows.length) {
      toast(timesDateLabel(dayKey) + "还没有错题");
      return;
    }
    const facts = shuffleTimes(rows.map((row) => [row.a, row.b]));
    startTimesQuiz("review", facts, { key: dayKey, label: timesDateLabel(dayKey), kind: "quiz" });
  }

  function backToTimesWrongs() {
    const asked = timesPlay ? timesPlay.asked : 0;
    stopTimes(true);
    timesPlay = { mode: "wrongs", running: false, finished: false, asked: asked };
    paintTimes();
  }

  function pauseTimesAuto() {
    if (!timesPlay || timesPlay.paused || !timesPlay.running) return;
    timesPlay.paused = true;
    const audio = timesAudioEl();
    if (audio) try { audio.pause(); } catch (err) { /* ignore */ }
    if (navigator.mediaSession) {
      try { navigator.mediaSession.playbackState = "paused"; } catch (err) { /* ignore */ }
    }
    paintTimes();
  }

  function resumeTimesAuto() {
    if (!timesPlay || !timesPlay.paused || !timesPlay.running) return;
    const audio = timesAudioEl();
    const go = async () => {
      try { if (audio) await audio.play(); } catch (err) { toast("请再点一次继续"); return; }
      timesPlay.paused = false;
      if (navigator.mediaSession) {
        try { navigator.mediaSession.playbackState = "playing"; } catch (e2) { /* ignore */ }
      }
      paintTimes();
    };
    go();
  }

  function stopTimesAuto() {
    const asked = timesPlay ? timesPlay.asked : 0;
    const review = timesPlay && timesPlay.review;
    stopTimes(true);
    if (review) {
      timesPlay = { mode: "wrongs", running: false, finished: false, asked: asked };
    } else {
      timesPlay = { mode: "auto", running: false, finished: false, asked: asked };
    }
    paintTimes();
  }

  function markTimesWrong() {
    if (!timesPlay || !timesPlay.running) return;
    const now = Date.now();
    let target = timesPlay.lastRevealed;
    const audio = timesAudioEl();
    const item = timesPlay.items && timesPlay.items[timesPlay.itemIndex || 0];
    if (item && timesPlay.phase === "question" && audio) {
      const into = audio.currentTime - item.qStart;
      if (into < 1 && timesPlay.prevRevealed) target = timesPlay.prevRevealed;
    }
    if (!target) {
      flashTimesMark("还没报答案");
      return;
    }
    if (timesPlay.markAt && now - timesPlay.markAt < 1200 && timesPlay.marked && timesPlay.marked.a === target.a && timesPlay.marked.b === target.b) {
      flashTimesMark("已记下");
      return;
    }
    logTimesWrong(target.a, target.b);
    timesPlay.marked = target;
    timesPlay.markAt = now;
    flashTimesMark("已记下");
  }

  function flashTimesMark(text) {
    const btn = document.getElementById("times-mark");
    if (!btn) return;
    btn.classList.add("flash");
    btn.textContent = text;
    clearTimeout(timesMarkTimer);
    timesMarkTimer = setTimeout(() => {
      if (!btn.isConnected) return;
      btn.classList.remove("flash");
      btn.textContent = "刚才那题我错了";
    }, 1100);
  }

  function paintTimesWrongs(body) {
    const today = localDateKey();
    const yesterday = shiftDateKey(today, -1);
    const todayN = timesFactsFor(today).length;
    const yestN = timesFactsFor(yesterday).length;
    const allN = timesFactsFor("all").length;
    const store = timesWrongStore();
    const days = Object.keys(store).filter((key) => key !== today && key !== yesterday && timesFactsFor(key).length).sort().reverse();
    const dayRow = (key, title, count) => {
      const disabled = count ? "" : " disabled";
      return `<div class="card times-wrong-day">
        <div><strong>${esc(title)}</strong><div class="muted">${count ? count + " 道错题" : "还没有记错题"}</div></div>
        <div class="row-btns">
          <button type="button" class="btn primary" data-times-review="${esc(key)}" data-times-kind="listen"${disabled}>听算巩固</button>
          <button type="button" class="btn" data-times-review="${esc(key)}" data-times-kind="quiz"${disabled}>答题巩固</button>
        </div>
        ${count ? timesWrongFactList(key) : ""}
      </div>`;
    };
    const earlier = days.map((key) => dayRow(key, timesDateLabel(key), timesFactsFor(key).length)).join("");
    body.innerHTML = `<p class="muted">自己答题时算错的，或听算时点「刚才那题我错了」的，都会按本机日期收在这里。只存在这台手机。</p>
      ${dayRow(today, "今天", todayN)}
      ${dayRow(yesterday, "昨天", yestN)}
      ${allN ? `<div class="card times-wrong-day">
        <div><strong>全部错题</strong><div class="muted">一共 ${allN} 道不同的题</div></div>
        <div class="row-btns">
          <button type="button" class="btn primary" data-times-review="all" data-times-kind="listen">听算巩固</button>
          <button type="button" class="btn" data-times-review="all" data-times-kind="quiz">答题巩固</button>
        </div>
      </div>` : ""}
      ${earlier ? `<h2 class="sec">更早</h2>${earlier}` : ""}`;
    bindTimesChrome();
  }

  function timesWrongFactList(dayKey) {
    const rows = timesFactsFor(dayKey);
    if (!rows.length) return "";
    const items = rows.map((row) => `<li>${row.a} × ${row.b}　${timesAnswerText(row.a, row.b)}　<span class="muted">错了 ${row.n} 次</span></li>`).join("");
    return `<ul class="clean times-wrong-list">${items}</ul>`;
  }

  function bestLine(kind) {
    const prefs = timesPrefs();
    const rec = kind === "60" ? prefs.best60 : prefs.best20;
    if (!rec || !rec.asked) return "";
    if (kind === "60") {
      return `最好：60 秒答对 ${rec.correct} 题，平均 ${fmtMs(rec.avgMs)}`;
    }
    return `最好：20 题答对 ${rec.correct} / ${rec.asked}，平均 ${fmtMs(rec.avgMs)}`;
  }

  function saveTimesBest(kind, rec) {
    const prefs = timesPrefs();
    const key = kind === "60" ? "best60" : "best20";
    const prev = prefs[key];
    const better = !prev
      || rec.correct > prev.correct
      || (rec.correct === prev.correct && rec.avgMs > 0 && rec.avgMs < (prev.avgMs || Infinity));
    if (better) {
      prefs[key] = rec;
      saveSoon();
    }
    return better;
  }

  function paintTimesQuiz(body) {
    if (timesPlay.finished) {
      const asked = timesPlay.asked || 0;
      const correct = timesPlay.correct || 0;
      const ratio = asked ? Math.round((correct / asked) * 100) : 0;
      const avg = timesPlay.times && timesPlay.times.length
        ? timesPlay.times.reduce((sum, item) => sum + item, 0) / timesPlay.times.length
        : 0;
      const kind = timesPlay.kind;
      const review = timesPlay.review;
      const rec = { correct: correct, asked: asked, avgMs: avg };
      const isBest = asked && kind !== "review" ? saveTimesBest(kind, rec) : false;
      const title = review ? "这组巩固完成" : (kind === "60" ? "60 秒到了" : "本组完成");
      const keep = review ? `<p class="muted">答对的题会打勾，但仍留在这天的错题里，方便再练。</p>` : "";
      const again = `<button type="button" class="btn primary" data-times-again>再来一组</button>`;
      const extra = review
        ? `<button type="button" class="btn" data-times-back-wrongs>返回错题本</button>`
        : `<div class="row-btns">
          <button type="button" class="btn" data-times-quiz="20">20 题</button>
          <button type="button" class="btn" data-times-quiz="60">60 秒</button>
        </div>`;
      body.innerHTML = `<p class="pass-mark" data-times-result>${correct} / ${asked}</p>
        <p>${esc(title)}。正确率 ${ratio}%。平均 ${fmtMs(avg)}。</p>
        ${keep}
        ${!review && isBest ? `<p class="times-best">这是目前最好成绩，已保存在这台手机。</p>` : (!review ? `<p class="muted">${esc(bestLine(kind) || "还没有最好成绩")}</p>` : "")}
        ${again}
        ${extra}`;
      bindTimesChrome();
      return;
    }
    if (!timesPlay.running) {
      body.innerHTML = `<p class="muted">自己心算，用下面的数字键作答。错了会看到正确答案，并记进今天的错题本，稍后再出一次。</p>
        <p class="small muted">${esc(bestLine("20"))}</p>
        <p class="small muted">${esc(bestLine("60"))}</p>
        <button type="button" class="btn primary times-start" data-times-quiz="20">20 题挑战</button>
        <button type="button" class="btn times-start" data-times-quiz="60">60 秒挑战</button>`;
      bindTimesChrome();
      return;
    }
    const a = timesPlay.a;
    const b = timesPlay.b;
    const review = timesPlay.review;
    const target = timesPlay.uniqueTarget || 20;
    const clock = timesPlay.kind === "60"
      ? `<p class="times-count" id="times-clock">还剩 ${fmtTimesLeft(timesPlay.endsAt)}</p>`
      : `<p class="times-count">${review ? "巩固 · " + esc(review.label) + " · " : ""}第 ${Math.min(timesPlay.uniqueDone + (timesPlay.currentUnique ? 1 : 0), target)} / ${target}</p>`;
    const fb = timesPlay.feedback;
    const fbHtml = fb
      ? `<p class="times-feedback ${fb.ok ? "ok" : "bad"}">${fb.ok ? (review ? "对 ✓" : "对") : "不对，答案是 " + fb.answer}</p>`
      : `<p class="times-entry" id="times-entry">${esc(timesPlay.entry || " ")}</p>`;
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0", "确定"].map((key) => {
      const code = key === "⌫" ? "back" : (key === "确定" ? "ok" : key);
      return `<button type="button" class="times-key" data-times-key="${code}">${key}</button>`;
    }).join("");
    const back = review ? `<button type="button" class="btn" data-times-back-wrongs>返回错题本</button>` : "";
    body.innerHTML = `${clock}
      <p class="small muted">已答 ${timesPlay.asked} · 对 ${timesPlay.correct}</p>
      <p class="times-q" data-times-fact="${a}x${b}">${a} × ${b}</p>
      ${fbHtml}
      <div class="times-pad">${keys}</div>
      <button type="button" class="btn" data-times-stop>结束</button>
      ${back}`;
    bindTimesChrome();
  }

  function fmtTimesLeft(endsAt) {
    const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    const m = Math.floor(left / 60);
    const s = left % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function startTimesQuiz(kind, facts, review) {
    stopTimes(false);
    let deck;
    let uniqueTarget = 20;
    if (kind === "review" && facts && facts.length) {
      deck = facts.slice();
      uniqueTarget = facts.length;
    } else {
      deck = freshTimesDeck(null);
    }
    timesPlay = {
      mode: "quiz",
      kind: kind,
      running: true,
      finished: false,
      paused: false,
      deck: deck,
      retry: [],
      untilRetry: 0,
      last: null,
      asked: 0,
      correct: 0,
      uniqueDone: 0,
      uniqueTarget: uniqueTarget,
      currentUnique: true,
      times: [],
      entry: "",
      feedback: null,
      a: 0,
      b: 0,
      locked: false,
      startedAt: Date.now(),
      endsAt: kind === "60" ? Date.now() + 60000 : 0,
      review: review || null
    };
    nextTimesQuiz();
    if (kind === "60") armTimesClock();
  }

  function armTimesClock() {
    if (timesTick) {
      clearInterval(timesTick);
      timesTick = 0;
    }
    timesTick = setInterval(() => {
      if (!timesPlay || timesPlay.mode !== "quiz" || timesPlay.kind !== "60" || timesPlay.finished) return;
      const clock = document.getElementById("times-clock");
      if (clock) clock.textContent = "还剩 " + fmtTimesLeft(timesPlay.endsAt);
      if (Date.now() >= timesPlay.endsAt) finishTimesQuiz();
    }, 200);
  }

  function takeTimesQuizPair() {
    const target = timesPlay.uniqueTarget || 20;
    const preferRetry = timesPlay.retry.length && (timesPlay.untilRetry <= 0 || (timesPlay.kind !== "60" && timesPlay.uniqueDone >= target));
    if (preferRetry) {
      timesPlay.untilRetry = 2;
      return { pair: timesPlay.retry.shift(), unique: false };
    }
    if (timesPlay.kind !== "60" && timesPlay.uniqueDone >= target) return null;
    if (!timesPlay.deck.length) {
      if (timesPlay.kind === "review") return null;
      timesPlay.deck = freshTimesDeck(timesPlay.last);
    }
    const pair = timesPlay.deck.shift();
    if (timesPlay.untilRetry > 0) timesPlay.untilRetry -= 1;
    return { pair: pair, unique: true };
  }

  function nextTimesQuiz() {
    if (!timesPlay || timesPlay.finished) return;
    if (timesPlay.kind === "60" && Date.now() >= timesPlay.endsAt) {
      finishTimesQuiz();
      return;
    }
    const next = takeTimesQuizPair();
    if (!next) {
      finishTimesQuiz();
      return;
    }
    timesPlay.a = next.pair[0];
    timesPlay.b = next.pair[1];
    timesPlay.last = next.pair;
    timesPlay.currentUnique = next.unique;
    timesPlay.entry = "";
    timesPlay.feedback = null;
    timesPlay.locked = false;
    timesPlay.qStarted = Date.now();
    paintTimes();
  }

  function onTimesKey(key) {
    if (!timesPlay || timesPlay.mode !== "quiz" || !timesPlay.running || timesPlay.finished || timesPlay.locked) return;
    if (key === "back") {
      timesPlay.entry = String(timesPlay.entry || "").slice(0, -1);
      const el = document.getElementById("times-entry");
      if (el) el.textContent = timesPlay.entry || " ";
      return;
    }
    if (key === "ok") {
      if (!timesPlay.entry) return;
      submitTimesQuiz();
      return;
    }
    if (!/^[0-9]$/.test(key)) return;
    if (String(timesPlay.entry || "").length >= 2) return;
    timesPlay.entry = String(timesPlay.entry || "") + key;
    const el = document.getElementById("times-entry");
    if (el) el.textContent = timesPlay.entry;
    if (String(timesPlay.entry).length >= 2) submitTimesQuiz();
  }

  function submitTimesQuiz() {
    if (!timesPlay || timesPlay.locked) return;
    const guess = Number(timesPlay.entry);
    if (!Number.isFinite(guess)) return;
    timesPlay.locked = true;
    const answer = timesPlay.a * timesPlay.b;
    const ok = guess === answer;
    const elapsed = Math.max(0, Date.now() - (timesPlay.qStarted || Date.now()));
    timesPlay.times.push(elapsed);
    timesPlay.asked += 1;
    if (ok) timesPlay.correct += 1;
    else {
      timesPlay.retry.push([timesPlay.a, timesPlay.b]);
      logTimesWrong(timesPlay.a, timesPlay.b);
    }
    if (timesPlay.currentUnique) timesPlay.uniqueDone += 1;
    timesPlay.feedback = { ok: ok, answer: answer };
    paintTimes();
    timesTimer = setTimeout(() => {
      timesTimer = 0;
      if (!timesPlay || timesPlay.finished) return;
      if (timesPlay.kind === "60" && Date.now() >= timesPlay.endsAt) {
        finishTimesQuiz();
        return;
      }
      nextTimesQuiz();
    }, ok ? 650 : 1100);
  }

  function finishTimesQuiz() {
    if (!timesPlay) return;
    stopTimes(false);
    timesPlay.running = false;
    timesPlay.finished = true;
    timesPlay.locked = true;
    paintTimes();
  }


  function settingsView() {
    const passed = DB.videos.videos.filter((video) => vstat(video.id).passed).length;
    return `<div data-screen="settings">${bar("设置", "#/")}
      <div class="page">
        <div class="card" data-update-card>
          <h2>更新 / 修复</h2>
          <p class="small">打开或回到这个页面时会自己检查。正在看视频、做听懂题或练习时不会打断。</p>
          <p class="small">视频放不了、页面不对劲：点「强制更新（修复播放）」。会清掉这个 app 的缓存和后台程序再重新打开，学习记录不会删。</p>
          <button type="button" class="btn" id="check-update">检查更新</button>
          <button type="button" class="btn primary" id="force-update">强制更新（修复播放）</button>
        </div>
        <div class="card" data-privacy-notice="settings">
          <h2>学习记录</h2>
          <p>学习记录只保存在本机，清除浏览器数据会一起清掉。</p>
          <p class="small" lang="en">Study records stay on this device only. Clearing browser data deletes them.</p>
          <p class="small">已过关 ${passed} / ${DB.videos.videos.length}。进度、听懂题、错题和笔记都只在这台设备上，不会上传。</p>
          <button type="button" class="btn" id="export-records">导出学习记录</button>
          <label class="btn file-btn">导入学习记录
            <input id="import-file" type="file" accept="application/json,.json">
          </label>
        </div>
        <div class="card">
          <h2>朗读</h2>
          <p>正式版用仓库里的 Fish Audio mp3（<span lang="en">audio/&lt;id&gt;.mp3</span>）。把 id 写进 <span lang="en">audio/index.json</span> 才会去播文件。有词时间戳的，再放 <span lang="en">audio/&lt;id&gt;.json</span>，并把 id 写进 timings。文件还没放进来时，点朗读会暂时用浏览器的 en-US 声音，方便先学。</p>
        </div>
        <div class="card">
          <h2>规则从哪来</h2>
          <p>讲义是权威。讲义没写的步骤标成「讲义未写，按常见做法；现场以主管/学校为准」。培训桌毡是 H17：软 17 要补，硬 17 停。只代表那张培训桌，不是已确认的 Turning Stone 实地规则。考试日期和形式：没记录。</p>
        </div>
        <p class="muted small">Blackjack 学习app</p>
        <button type="button" class="quiet" id="reset-progress">重置本机学习记录</button>
      </div>
    </div>`;
  }

  function missing(text) {
    return `<div data-screen="missing">${bar("返回", "#/")}<div class="page"><p>${esc(text)}</p></div></div>`;
  }

  function bind(route) {
    if (route.name === "home") {
      const input = document.getElementById("q");
      if (input) input.addEventListener("input", () => paintSearch(input.value));
    }
    if (route.name === "video") bindVideo(videoById(route.id));
    if (route.name === "quiz") paintQuiz();
    if (route.name === "youtube") {
      const pick = ((DB.youtube && DB.youtube.picks) || []).find((item) => item.video_id === route.id);
      if (pick) mountYt(pick);
    }
    if (route.name === "drill" && session) paintDrill();
    if (route.name === "times") bindTimes(route.mode);
    if (route.name === "english") applyEnglishFilter();
    if (route.name === "notes") {
      document.querySelectorAll("[data-note]").forEach((box) => {
        box.addEventListener("input", () => {
          state.notes[box.dataset.note] = box.value;
          saveSoon();
        });
      });
      document.getElementById("copy-all").addEventListener("click", () => copyText(notesText()));
      document.getElementById("export-notes").addEventListener("click", () => {
        const text = notesText();
        download("blackjack-notes.txt", text);
        const pre = document.getElementById("export-preview");
        pre.hidden = false;
        pre.textContent = text;
      });
    }
    if (route.name === "settings") {
      document.getElementById("check-update").addEventListener("click", () => { checkUpdate(true); });
      document.getElementById("force-update").addEventListener("click", () => { forceUpdate(); });
      document.getElementById("export-records").addEventListener("click", () => { exportRecords(); });
      document.getElementById("import-file").addEventListener("change", (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = "";
        if (file) importRecords(file);
      });
      document.getElementById("reset-progress").addEventListener("click", () => {
        if (!confirm("确定清除这台手机上的观看进度、听懂题成绩和笔记？不能撤销。")) return;
        localStorage.removeItem(KEY);
        location.hash = "#/";
        location.reload();
      });
    }
  }

  function paintSearch(raw) {
    const out = document.getElementById("search-out");
    if (!out) return;
    const q = raw.trim().toLowerCase();
    if (!q) {
      out.innerHTML = "";
      return;
    }
    const hits = [];
    DB.videos.videos.forEach((video) => {
      const blob = [video.title, video.note, video.transcript_en, video.transcript_zh].join("\n").toLowerCase();
      if (blob.includes(q)) hits.push({ href: "#/v/" + encodeURIComponent(video.id), title: video.title, zh: video.note });
    });
    DB.videos.modules.forEach((mod) => {
      if ((mod.title_zh + " " + mod.title_en).toLowerCase().includes(q)) {
        hits.push({ href: "#/m/" + mod.id, title: mod.title_zh, zh: mod.title_en });
      }
    });
    DB.english.phrases.forEach((phrase) => {
      const text = lineText(phrase.audio_id);
      if ((text + " " + phrase.zh + " " + phrase.when_zh).toLowerCase().includes(q)) {
        hits.push({ href: "#/en", title: text, zh: phrase.zh });
      }
    });
    const gameBlob = "小游戏 九九心算 乘法表 九九乘法 心算 听算 错题本 times";
    if (gameBlob.includes(q) || "九九心算".includes(q)) {
      hits.push({ href: "#/game/times", title: "九九心算", zh: "听算、自己答题、错题本" });
    }
    DB.rules.sections.forEach((section) => {
      if (JSON.stringify(section).toLowerCase().includes(q)) {
        hits.push({ href: "#/rules/" + section.id, title: section.title_zh, zh: section.title_en });
      }
    });
    out.innerHTML = hits.slice(0, 24).map((hit) => `<a class="hit" href="${esc(hit.href)}"><span lang="en">${esc(hit.title)}</span><div class="muted">${esc(hit.zh)}</div></a>`).join("") || '<p class="muted">没有匹配。</p>';
  }

  function recordsPayload() {
    return {
      app: "blackjack-study",
      format: 1,
      exportedAt: new Date().toISOString(),
      records: {
        videos: state.videos || {},
        notes: state.notes || {},
        drills: state.drills || {},
        ui: state.ui || {},
        youtube: state.youtube || {},
        last: state.last || null
      }
    };
  }

  function plainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function normalizeRecords(data) {
    if (!plainObject(data)) return null;
    let records = null;
    if (data.format === 1 && plainObject(data.records) && data.app === "blackjack-study") {
      records = data.records;
    } else if (plainObject(data.videos) || plainObject(data.notes)) {
      records = data;
    }
    if (!records) return null;
    const videos = plainObject(records.videos) ? records.videos : {};
    for (const entry of Object.values(videos)) {
      if (!plainObject(entry)) return null;
      if ("passed" in entry && typeof entry.passed !== "boolean") return null;
      if ("maxRatio" in entry && typeof entry.maxRatio !== "number") return null;
      if ("attempts" in entry && typeof entry.attempts !== "number") return null;
    }
    if ("notes" in records && !plainObject(records.notes)) return null;
    if ("drills" in records && !plainObject(records.drills)) return null;
    if ("ui" in records && !plainObject(records.ui)) return null;
    if ("youtube" in records && !plainObject(records.youtube)) return null;
    return {
      videos: videos,
      notes: plainObject(records.notes) ? records.notes : {},
      drills: plainObject(records.drills) ? records.drills : {},
      ui: plainObject(records.ui) ? records.ui : {},
      youtube: plainObject(records.youtube) ? records.youtube : {},
      last: records.last || null
    };
  }

  async function exportRecords() {
    const text = JSON.stringify(recordsPayload(), null, 2);
    const filename = "blackjack-study-records.json";
    const file = new File([text], filename, { type: "application/json" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: "Blackjack 学习记录" });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    download(filename, text);
    toast("已开始下载");
  }

  function importRecords(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let data = null;
      try {
        data = JSON.parse(String(reader.result || ""));
      } catch (err) {
        toast("这个文件不是有效的 JSON");
        return;
      }
      const records = normalizeRecords(data);
      if (!records) {
        toast("文件格式不对，没有导入");
        return;
      }
      if (!confirm("用这份记录覆盖这台手机上的进度、听懂题、错题和笔记？不能撤销。")) return;
      state.videos = records.videos;
      state.notes = records.notes;
      state.drills = records.drills;
      state.ui = records.ui;
      state.youtube = records.youtube;
      state.last = records.last;
      save();
      toast("已导入到这台手机");
      render();
    };
    reader.onerror = () => toast("读不到这个文件");
    reader.readAsText(file);
  }

  function download(filename, text) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制");
    } catch (err) {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      try { document.execCommand("copy"); toast("已复制"); }
      catch (e2) { toast("复制失败，请长按文本"); }
      area.remove();
    }
  }

  function stopSpeak() {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    if (window.speechSynthesis) speechSynthesis.cancel();
    speakingId = null;
    karaokeWords = null;
    document.querySelectorAll(".speak.playing").forEach((el) => el.classList.remove("playing"));
  }

  function clearSpeaking(id) {
    if (speakingId !== id) return;
    speakingId = null;
    document.querySelectorAll(".speak.playing").forEach((el) => el.classList.remove("playing"));
  }

  async function speak(id, host) {
    const item = audioById[id];
    if (!item) return;
    stopSpeak();
    speakingId = id;
    const safeId = (window.CSS && CSS.escape) ? CSS.escape(id) : id;
    document.querySelectorAll('[data-speak="' + safeId + '"]').forEach((el) => el.classList.add("playing"));
    if (audioIds.has(id)) {
      try {
        let words = null;
        if (timingIds.has(id)) {
          const res = await fetch("./audio/" + id + ".json");
          if (res.ok) {
            const data = await res.json();
            words = data.words || null;
          }
        }
        const audio = new Audio("./audio/" + id + ".mp3");
        currentAudio = audio;
        if (words && host) {
          karaokeWords = words;
          host.innerHTML = words.map((word, index) => `<span class="w" data-i="${index}">${esc(word.w)}</span>`).join(" ");
          audio.addEventListener("timeupdate", () => {
            if (!host) return;
            host.querySelectorAll(".w").forEach((span, index) => {
              const word = words[index];
              span.classList.toggle("on", audio.currentTime >= word.start && audio.currentTime < word.end);
            });
          });
        }
        audio.addEventListener("ended", () => clearSpeaking(id));
        await audio.play();
        return;
      } catch (err) {
        /* missing file: fall through to speech */
      }
    }
    speakWeb(item.text, id);
  }

  function speakWeb(text, id) {
    if (!window.speechSynthesis) {
      toast("这台浏览器没有朗读");
      return;
    }
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-US";
    const voices = speechSynthesis.getVoices();
    const voice = voices.find((item) => item.lang === "en-US") || voices.find((item) => /^en/i.test(item.lang));
    if (voice) utter.voice = voice;
    utter.onend = () => clearSpeaking(id);
    utter.onerror = () => clearSpeaking(id);
    window.setTimeout(() => {
      if (speakingId !== id) return;
      speechSynthesis.speak(utter);
    }, 40);
  }

  function onClick(event) {
    const speakEl = event.target.closest("[data-speak]");
    if (speakEl) {
      const host = speakEl.querySelector("[data-karaoke]");
      const pattern = speakEl.dataset.pattern;
      if (pattern) {
        const full = document.querySelector(`[data-pattern-full="${pattern}"]`);
        if (full) full.textContent = lineText(speakEl.dataset.speak);
        speakEl.parentElement.querySelectorAll(".opt").forEach((opt) => opt.classList.toggle("on", opt === speakEl));
      }
      speak(speakEl.dataset.speak, host);
      return;
    }
    if (event.target.closest("[data-force-update]")) {
      forceUpdate();
      return;
    }
    const ytSeek = event.target.closest("[data-yt-seek]");
    if (ytSeek) {
      const time = Number(ytSeek.dataset.ytSeek);
      if (ytPlayer && typeof ytPlayer.seekTo === "function") {
        try {
          ytPlayer.seekTo(time, true);
          ytLastTime = time;
          paintYtSubs();
          const wrap = document.getElementById("yt-wrap");
          if (wrap && wrap.scrollIntoView) wrap.scrollIntoView({ block: "start", behavior: "smooth" });
        } catch (err) { /* player not ready yet */ }
      }
      return;
    }
    const seek = event.target.closest("[data-seek]");
    if (seek && document.getElementById("player")) {
      const player = document.getElementById("player");
      const time = Number(seek.dataset.seek);
      player.currentTime = time;
      if (loopOn) {
        const route = parseRoute();
        armLoop(time, videoById(route.id));
      }
      return;
    }
    const reveal = event.target.closest("[data-reveal]");
    if (reveal) {
      const answer = reveal.nextElementSibling;
      if (answer) answer.hidden = !answer.hidden;
      return;
    }
    const cat = event.target.closest("[data-cat]");
    if (cat && document.getElementById("cats")) {
      englishCat = cat.dataset.cat;
      applyEnglishFilter();
      return;
    }
    const choice = event.target.closest("[data-choice]");
    if (choice && quizRun && !quizRun.done && choice.closest("#quiz-body")) {
      quizRun.picks[quizRun.i] = Number(choice.dataset.choice);
      choice.parentElement.querySelectorAll("[data-choice]").forEach((item) => item.classList.toggle("on", item === choice));
      return;
    }
    const toggle = event.target.closest("[data-yt-toggle]");
    if (toggle) {
      const id = toggle.dataset.ytToggle;
      if (!state.youtube[id]) state.youtube[id] = {};
      state.youtube[id].watched = !state.youtube[id].watched;
      save();
      render();
      return;
    }
    const shot = event.target.closest("[data-full]");
    if (shot) {
      const box = document.getElementById("lightbox");
      const img = document.getElementById("light-img");
      img.src = shot.dataset.full;
      img.alt = "讲义原件";
      box.hidden = false;
    }
  }

  async function init() {
    const files = ["videos", "curriculum", "rules", "english", "drills", "audio-lines"];
    const parts = await Promise.all(files.map(async (name) => {
      const res = await fetch("./data/" + name + ".json", { cache: "no-cache" });
      if (!res.ok) throw new Error(name);
      return res.json();
    }));
    DB = {
      videos: parts[0],
      curriculum: parts[1],
      rules: parts[2],
      english: parts[3],
      drills: parts[4]
    };
    parts[5].forEach((line) => { audioById[line.id] = line; });
    try {
      const yt = await fetch("./data/youtube.json", { cache: "no-cache" });
      DB.youtube = yt.ok ? await yt.json() : { picks: [], playlists: [] };
    } catch (err) {
      DB.youtube = { picks: [], playlists: [] };
    }
    try {
      const res = await fetch("./data/youtube-cues.json", { cache: "no-cache" });
      DB.ytCues = res.ok ? await res.json() : { videos: {} };
    } catch (err) {
      DB.ytCues = { videos: {} };
    }
    try {
      const res = await fetch("./audio/index.json", { cache: "no-cache" });
      if (res.ok) {
        const index = await res.json();
        audioIds = new Set(index.ids || []);
        timingIds = new Set(index.timings || []);
      }
    } catch (err) {
      audioIds = new Set();
      timingIds = new Set();
    }
    if (window.speechSynthesis) speechSynthesis.getVoices();
    document.body.addEventListener("click", onClick);
    document.getElementById("light-close").addEventListener("click", () => {
      document.getElementById("lightbox").hidden = true;
    });
    window.addEventListener("hashchange", render);
    const onFullscreen = () => { syncFullscreen(); };
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    window.addEventListener("pagehide", () => { clearYtSubs(); save(); });
    window.addEventListener("pageshow", () => { if (ytSubs && document.getElementById("yt-wrap")) armYtSubs(); });
    window.addEventListener("online", () => { if (parseRoute().name === "youtube") render(); });
    window.addEventListener("offline", () => { if (parseRoute().name === "youtube") render(); });
    render();
    await bootUpdate();
  }

  // The version this app.js was built as. If meta.json on the server says
  // something newer, this code came from a stale cache: reset and reload.
  const BUILD = "bj-v18";
  document.documentElement.dataset.build = BUILD;
  let META = {};
  let REG = null;
  let regP = null;
  let UPD_PEND = 0;
  let UPD_ACT = 0;

  function touchUpdate() { UPD_ACT = Date.now(); }

  function updBusy() {
    const playing = Array.from(document.querySelectorAll("audio,video")).some((el) => !el.paused && !el.ended);
    if (playing) return true;
    try { if (window.speechSynthesis && speechSynthesis.speaking) return true; } catch (err) { /* no speech */ }
    const active = document.activeElement;
    if (active && active.matches && active.matches("input:not([type=checkbox]):not([type=range]):not([type=file]):not([type=button]),textarea,select,[contenteditable]:not([contenteditable=false])")) return true;
    const pending = Array.from(document.querySelectorAll("input.field,textarea")).some((el) => {
      if (el.id === "note-box" || el.dataset.note || el.id === "q" || el.type === "search") return false;
      return !!(el.value && el.value.trim());
    });
    if (pending) return true;
    if (quizRun && !quizRun.done && quizRun.picks && quizRun.picks[quizRun.i] != null) return true;
    if (session && !session.finished && !session.checked && (session.pick != null || session.kind)) return true;
    if (timesPlay && timesPlay.running && !timesPlay.finished) return true;
    const light = document.getElementById("lightbox");
    if ((light && !light.hidden) || document.querySelector("dialog[open]")) return true;
    const route = parseRoute();
    if ((route.name === "quiz" || route.name === "drill" || route.name === "practice") && Date.now() - UPD_ACT < 60000) return true;
    return false;
  }

  function saveResume() {
    save();
    try {
      const open = Array.from(document.querySelectorAll("details[open]")).map((el) => el.id || el.dataset.fold || "");
      sessionStorage.setItem("bj_resume", JSON.stringify({
        h: location.hash || "#/",
        y: Math.round(window.scrollY),
        open: open,
        t: Date.now()
      }));
    } catch (err) { /* private mode */ }
  }

  function resumeView() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem("bj_resume") || "null");
      sessionStorage.removeItem("bj_resume");
    } catch (err) { return; }
    if (!saved || Date.now() - saved.t > 120000 || (saved.h || "#/") !== (location.hash || "#/")) return;
    (saved.open || []).forEach((id) => {
      if (!id) return;
      const el = document.getElementById(id) || document.querySelector('details[data-fold="' + id + '"]');
      if (el) el.open = true;
    });
    const y = saved.y || 0;
    if (!y) return;
    const started = Date.now();
    const retry = () => {
      const maxY = document.documentElement.scrollHeight - window.innerHeight;
      if (maxY >= y - 2) { window.scrollTo(0, y); return; }
      if (Date.now() - started < 2500) setTimeout(retry, 60);
      else window.scrollTo(0, Math.min(y, Math.max(0, maxY)));
    };
    retry();
  }

  function safeReload() {
    if (UPD_PEND) return;
    UPD_PEND = 1;
    const go = () => {
      if (updBusy()) { setTimeout(go, 3000); return; }
      saveResume();
      location.reload();
    };
    go();
  }

  async function checkUpdate(manual) {
    try {
      const next = await (await fetch("meta.json?t=" + Date.now(), { cache: "no-store" })).json();
      const newer = verNum(next.v) > verNum(BUILD) || !!(next.v && META.v && next.v !== META.v);
      if (REG) {
        try { await REG.update(); } catch (err) { /* offline */ }
      }
      if (newer) {
        if (!UPD_PEND) toast("发现新版本，正在更新…");
        setTimeout(safeReload, 1500);
      } else if (manual) toast("已经是最新版本 ✓");
      return next;
    } catch (err) {
      if (manual) toast("没有网络，稍后再试");
    }
  }

  // Full reset of this app's code and caches. Study records live in
  // localStorage and are never touched here. Only this app's own caches
  // (all named "bj-…") and service workers under this app's folder are
  // removed: other apps on the same github.io origin keep theirs.
  async function forceUpdate() {
    if (!confirm("强制更新：清掉这个 app 的全部缓存和后台程序，再重新打开。学习记录不会删。")) return;
    await hardReset();
  }

  async function hardReset() {
    toast("正在强制更新…");
    saveResume();
    save();
    const scope = new URL("./", location.href).href;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.filter((reg) => reg.scope.startsWith(scope)).map((reg) => reg.unregister()));
    } catch (err) { /* no service worker API */ }
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key.startsWith("bj-")).map((key) => caches.delete(key)));
    } catch (err) { /* cache API missing */ }
    // Also refresh the browser's own HTTP cache (GitHub Pages allows 10 min),
    // so the reload cannot pick up an old app.js or data file from there.
    try {
      await Promise.all(["./", "./index.html", "./app.js", "./styles.css", "./sw.js", "./meta.json", "./data/videos.json", "./data/youtube.json"]
        .map((url) => fetch(url, { cache: "reload" }).catch(() => null)));
    } catch (err) { /* offline */ }
    try { sessionStorage.setItem("bj_updated", "1"); } catch (err) { /* private mode */ }
    location.replace(location.pathname + "?fresh=" + Date.now() + (location.hash && location.hash !== "#/reset" ? location.hash : ""));
  }

  function verNum(v) {
    const m = /bj-v(\d+)/.exec(String(v || ""));
    return m ? Number(m[1]) : 0;
  }

  // Reset without reaching 设置: open the app with ?reset=1 or #/reset.
  function wantsReset() {
    try {
      if (new URLSearchParams(location.search).has("reset")) return true;
    } catch (err) { /* old browser */ }
    return location.hash === "#/reset";
  }

  // Stale code guard: the server says a newer version than this app.js.
  // Reset at most once per server version so it can never loop.
  function staleShell() {
    const server = verNum(META.v);
    if (!server || server <= verNum(BUILD)) return false;
    const key = "bj_autoreset";
    try {
      if (localStorage.getItem(key) === META.v) return false;
      localStorage.setItem(key, META.v);
    } catch (err) { return false; }
    return true;
  }

  function startSW() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (REG) return Promise.resolve(REG);
    if (!regP) {
      regP = navigator.serviceWorker.register("sw.js?v=" + encodeURIComponent(BUILD), { updateViaCache: "none" })
        .then((reg) => { REG = reg; reg.update().catch(() => {}); return reg; })
        .catch(() => { regP = null; return null; });
    }
    return regP;
  }

  async function bootUpdate() {
    try {
      META = await (await fetch("meta.json?t=" + Date.now(), { cache: "no-store" })).json();
    } catch (err) { META = {}; }
    if (wantsReset() || staleShell()) {
      await hardReset();
      return;
    }
    const last = localStorage.getItem("bj_v");
    let marked = false;
    try { marked = !!sessionStorage.getItem("bj_updated"); sessionStorage.removeItem("bj_updated"); } catch (err) { /* private mode */ }
    if (marked || (last && META.v && last !== META.v)) {
      setTimeout(() => toast("已更新 ✓ 版本 " + (META.v || "")), 600);
    }
    if (META.v) localStorage.setItem("bj_v", META.v);
    ["pointerdown", "keydown"].forEach((type) => {
      document.addEventListener(type, touchUpdate, { passive: true, capture: true });
    });
    if ("serviceWorker" in navigator) {
      const sw = navigator.serviceWorker;
      const had = !!sw.controller;
      let once = 0;
      sw.addEventListener("controllerchange", () => {
        if (had && !once) {
          once = 1;
          try { sessionStorage.setItem("bj_updated", "1"); } catch (err) { /* private mode */ }
          safeReload();
        }
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") checkUpdate(false);
      });
      window.addEventListener("pageshow", (event) => {
        if (event.persisted) checkUpdate(false);
      });
      setInterval(() => {
        if (document.visibilityState === "visible" && !UPD_PEND) checkUpdate(false);
      }, 90000);
      startSW();
    }
    resumeView();
  }

  init().catch(() => {
    app.innerHTML = '<p class="loading">资料没有载入。连上网络打开一次后再离线使用。</p>';
  });
})();
