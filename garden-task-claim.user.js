// ==UserScript==
// @name         编号接取任务
// @namespace    local.garden.numbered-task-claim
// @version      1.2.4
// @updateURL    https://raw.githubusercontent.com/connjossy608/script/main/garden-task-claim.user.js
// @downloadURL  https://raw.githubusercontent.com/connjossy608/script/main/garden-task-claim.user.js
// @description  等待指定竞赛任务格开放，开放前静默倒计时（不浪费请求），开放瞬间按接口限流配额精准接取：3 连发 + 冷却后每 2.45 秒续试，最长 15 秒。自动定位/打开任务列表 + 前台防节流。
// @match        https://www.wanyiwan.top/game/xjskp*
// @run-at       document-idle
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const ORIGIN = 'https://www.wanyiwan.top';
  if (window !== window.top || location.origin !== ORIGIN || !/^\/game\/xjskp\/?$/.test(location.pathname)) return;

  // 抢任务节奏参数
  const POLL_MS = 20;               // 兜底轮询间隔（精确 setTimeout 未命中时作为后备）
  const LOCATE_TIMEOUT_MS = 120000; // 等待游戏加载/自动打开任务列表的最长时间（任务最长可能提前 90 分钟等待）
  const RAPID_POLL_MS = 5;          // 开放后的高频轮询间隔（毫秒）

  // 服务端对「接取任务」接口（gs.fmlRace.takeTask）有滑动窗口限流：
  // 实测约 7 秒内请求超过 3 次，就会返回 221「操作频繁，请稍后再试」；
  // 被拒绝的请求同样占名额，所以 50ms 连发会瞬间把配额打满、整个抢取窗口都被锁死，
  // 开放前提前触发也只会得到「任务冷却中」，白白消耗配额。
  // 策略：开放前不发送任何接取请求；开放瞬间按配额发车——先 3 连发覆盖时钟误差，
  // 之后退避到限流窗口外，每 2.45 秒再试一次，直到成功或超时。
  // 第 2、3 次尝试相对前一次实际触发时刻的间隔（累计即开放后 0 / 300 / 800ms 三连发）
  const SHOT_BURST_AFTER_MS = [300, 500];
  const SHOT_RETRY_START_MS = 7400;    // 第 4 次尝试相对第 1 次的间隔（等第一批请求离开限流窗口）
  const SHOT_RETRY_GAP_MS = 2450;      // 之后每次尝试的间隔（保证任意 7.5 秒内不超过 3 次请求）
  const RETRY_UNTIL_MS = 15000;        // 开放后持续尝试的总时长
  const CONFIRM_GRACE_MS = 1500;       // 最后一次尝试后等待游戏确认的时间
  const SUBMIT_TIMEOUT = 10000;        // 迟到提交（任务早已开放）后等待确认的超时
  const RATE_WINDOW_MS = 7500;         // 客户端自保限流窗口（略大于实测的 ~7 秒）
  const RATE_LIMIT_MAX = 3;            // 限流窗口内最多请求次数
  const RATE_COOLDOWN_MS = 8000;       // 万一仍收到「操作频繁」，额外退避这么久

  // 游戏运行在多层 iframe 里，直接按运行时特征识别游戏窗口，不再依赖固定资源路径。
  // 注意：游戏窗口可能是 about:blank iframe（location.origin 为 "null"），所以不能校验 origin。
  function isGameWindow(win) {
    try {
      return !!win && !!win.cc?.director &&
        typeof win.mo?.CC?.Wgt === 'function' && typeof win.G?.PFmlRaceTaskPanel === 'function';
    } catch {
      return false;
    }
  }

  function collectWindows(rootWin, depth, out, seen) {
    if (!rootWin || depth > 4 || seen.has(rootWin)) return out;
    seen.add(rootWin);
    out.push(rootWin);
    let doc = null;
    try { doc = rootWin.document; } catch { return out; }
    if (!doc) return out;
    for (const frame of doc.querySelectorAll('iframe')) {
      try {
        collectWindows(frame.contentWindow, depth + 1, out, seen);
      } catch {
        // 页面上的其他框架可能属于不同的站点。
      }
    }
    return out;
  }

  function getGame() {
    // 优先按常见页面结构快速定位（/web/ iframe 里的 #paladinx，或直接承载游戏的 about:blank iframe）
    for (const frame of document.querySelectorAll('iframe')) {
      try {
        const container = frame.contentDocument;
        if (!container) continue;
        if (container.location?.pathname === '/web/') {
          const game = container.getElementById('paladinx')?.contentWindow;
          if (isGameWindow(game)) return game;
        }
        const direct = frame.contentWindow;
        if (direct && isGameWindow(direct)) return direct;
      } catch {
        // 忽略跨域框架
      }
    }
    // 兜底：递归遍历所有同源 iframe，按运行时特征找到游戏窗口
    const all = collectWindows(window, 0, [], new Set());
    for (const win of all) {
      if (win !== window && isGameWindow(win)) return win;
    }
    return null;
  }

  function activeWidgets(game) {
    try {
      const scene = game?.cc?.director?.getScene();
      const Widget = game?.mo?.CC?.Wgt;
      if (!scene || typeof Widget !== 'function') return [];
      return scene.getComponentsInChildren(Widget).filter(({ node }) => node?.activeInHierarchy) || [];
    } catch {
      return [];
    }
  }

  function findWidget(game, predicate) {
    for (const entry of activeWidgets(game)) {
      const { proxy, node } = entry;
      if (!proxy || !node) continue;
      try {
        if (predicate(proxy, node, entry)) return entry;
      } catch {
        // 某些组件在切换期间读取属性会抛错，跳过即可
      }
    }
    return null;
  }

  function findWidgetByMethod(game, methodName) {
    return findWidget(game, (proxy) => typeof proxy[methodName] === 'function');
  }

  function findPanel(game) {
    const scene = game?.cc?.director?.getScene();
    const Widget = game?.mo?.CC?.Wgt;
    const TaskPanel = game?.G?.PFmlRaceTaskPanel;
    if (!scene || typeof Widget !== 'function' || typeof TaskPanel !== 'function') return null;

    const widgets = activeWidgets(game).filter(({ proxy, node }) => {
      if (!proxy || !node) return false;
      if (!(proxy instanceof TaskPanel)) return false;
      if (proxy.entered !== true) return false;
      if (typeof proxy.valid === 'function' && !proxy.valid()) return false;
      if (!proxy.d || !proxy._gridLogic) return false;
      return true;
    });
    if (!widgets.length) return null;
    // 极端情况下可能短暂出现多个实例，优先取已进入且带任务数据的最后一个
    const chosen = [...widgets].reverse().find(({ proxy }) => Array.isArray(proxy.d?._taskList)) || widgets[widgets.length - 1];
    return { game, scene, widget: chosen, panel: chosen.proxy };
  }

  function taskStatus(panel) {
    if (panel._myTask) return '你已有进行中的任务。';
    if (!Number.isFinite(Number(panel.d?._value)) || Number(panel.d._value) <= 0) {
      return '没有可用接取次数，已停止。';
    }
    if (panel.d._state !== 1) return '当前任务列表未处于可接取状态。';
    return null;
  }

  function sameTask(task, id) {
    return task?.msId != null && String(task.msId) === id;
  }

  function compareGameTime(clock, first, second) {
    if (first == null || second == null || first === '' || second === '') return null;
    const before = clock.isBefore(first, second);
    const after = clock.isBefore(second, first);
    if (before === true && after === false) return -1;
    if (before === false && after === true) return 1;
    if (before === false && after === false) return 0;
    return null;
  }

  function timeInMilliseconds(value) {
    if (typeof value?.getTime === 'function') return value.getTime();
    if (value && typeof value === 'object' && value.seconds != null) {
      return Number(value.seconds) * 1000 + Number(value.nanos ?? 0) / 1e6;
    }
    const primitive = value?.valueOf();
    if (typeof primitive === 'string' && primitive.trim() && !Number.isFinite(Number(primitive))) {
      return Date.parse(primitive);
    }
    if (typeof primitive !== 'number' && typeof primitive !== 'bigint' &&
        !(typeof primitive === 'string' && primitive.trim())) return NaN;
    const timestamp = Number(primitive);
    // Unix 秒和毫秒都可能来自游戏时钟。
    return Math.abs(timestamp) >= 1e9 && Math.abs(timestamp) < 1e11 ? timestamp * 1000 : timestamp;
  }

  function visibleCountdown(run, now) {
    if (run.countdownReadAt != null && now - run.countdownReadAt < 250) return run.visibleCountdown;
    run.countdownReadAt = now;
    run.visibleCountdown = null;
    const { game, scene, number, id } = run;
    const Cell = game.G?.PFmlRaceTaskCell;
    const Label = game.cc?.Label;
    if (typeof Cell !== 'function' || typeof Label !== 'function') return null;

    try {
      const cell = scene.getComponentsInChildren(game.mo.CC.Wgt).find(({ node, proxy }) =>
        node?.activeInHierarchy && proxy instanceof Cell && Number(proxy.d?.taskIdx) === number &&
        sameTask(proxy.d?.taskInfo, id));
      const label = cell?.node.getComponentsInChildren(Label).find(({ node, string }) =>
        node?.activeInHierarchy && /^\d{2,}:[0-5]\d:[0-5]\d$/.test(String(string).trim()));
      run.visibleCountdown = label ? label.string.trim() : null;
    } catch {
      // 渲染组件不可读时仍可通过游戏时钟显示剩余时间。
    }
    return run.visibleCountdown;
  }

  function waitMessage(run, now, gameNow, opens) {
    const rendered = visibleCountdown(run, now);
    if (rendered && rendered !== '00:00:00') return `任务格 ${run.number} · 剩余 ${rendered}`;
    const remaining = timeInMilliseconds(opens) - timeInMilliseconds(gameNow);
    if (!Number.isFinite(remaining) || remaining <= 0) {
      return `任务格 ${run.number} 尚未开放，暂无法读取剩余时间。`;
    }
    const seconds = Math.ceil(remaining / 1000);
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    return `任务格 ${run.number} · 剩余 ${parts.map((part) => String(part).padStart(2, '0')).join(':')}`;
  }

  // 计算距离任务开放的精确剩余毫秒数（用游戏时钟，避免本机与服务器时钟偏差）。
  function remainingMs(gameNow, opens) {
    const a = timeInMilliseconds(gameNow);
    const b = timeInMilliseconds(opens);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return b - a;
  }

  function startRun(number, now) {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('请输入任务格左上角的正整数编号。');
    return {
      number,
      phase: 'locating',
      locateDeadline: now + LOCATE_TIMEOUT_MS,
      lastNavAt: 0,
      taskTapCount: 0,
      raceTapCount: 0,
      gameEnterTapCount: 0,
      autoOpenedRace: false,
      deadline: 0,
      unclearSince: null,
      shotCount: 0,          // 已发出的接取请求次数
      shots: [],             // 已发出的接取请求（记录相对开放时间的毫秒数，用于限流自检）
      firstFireAt: 0,        // 首次提交的本机时间（performance.now）
      fireErrors: 0,
      lateSubmit: false,     // 开始时任务早已开放：只提交一次并等待确认
      msgSeq: 0,             // 已处理到的游戏提示序号
      lastTip: '',           // 最近一条与接取相关的游戏提示
      fatalTip: '',          // 明确不可接取的提示（次数不足/公会不符等）
      earlyHits: 0,          // 收到「任务冷却中」的次数（说明本地时钟略快于服务器）
      rateHits: 0,           // 收到「操作频繁」的次数
      rateCooldownUntil: -1, // 收到限流提示后的额外退避截止（相对开放时间毫秒）
    };
  }

  // 把定位到的任务面板绑定到本次运行，并校验任务格是否可接取。
  function bindPanel(run, context) {
    const { panel } = context;
    const number = run.number;
    const data = panel.d;
    if (!data || !Array.isArray(data._taskList) || !data._taskList.length) return null; // 任务数据尚未返回，继续等待
    if (!Number.isFinite(Number(data._value)) || (data._state !== 1 && data._state !== 2)) return null; // 面板刚打开，数据还在初始化

    const problem = taskStatus(panel);
    if (problem) return problem;

    const list = data._taskList;
    const entry = list.find(({ taskIdx }) => Number(taskIdx) === number);
    if (!entry?.taskInfo) return `找不到任务格 ${number}。`;
    if (entry.taskInfo.uid) return `任务格 ${number} 已有人接取。`;
    if (entry.taskInfo.msId == null || entry.taskInfo.msId === '') return '当前任务数据尚未就绪。';

    run.game = context.game;
    run.scene = context.scene;
    run.widget = context.widget;
    run.panel = panel;
    run.id = String(entry.taskInfo.msId);
    run.opens = entry.taskInfo.appearTime;
    run.phase = 'waiting';
    run.deadline = 0;
    run.unclearSince = null;
    return null;
  }

  // 有些页面（例如刷新后）会停在游戏入口界面，需要先点「进入游戏」才能看到竞赛/任务入口。
  function findGameEntry(game) {
    return findWidget(game, (proxy) =>
      typeof proxy._tap_btn_enter === 'function' &&
      (typeof proxy._tap_btn_chgAcc === 'function' || typeof proxy._tap_btn_kefu === 'function'));
  }

  // 查找任务面板；如果还没打开，会尝试自动进入游戏并打开竞赛里的「任务」列表。
  function locateStep(run, now) {
    const game = getGame();
    if (!game) {
      if (now >= run.locateDeadline) return { stopped: '未找到游戏页面，请确认游戏已加载完成后重试。' };
      return { waiting: '正在等待游戏页面加载…' };
    }
    run.game = game;

    const context = findPanel(game);
    if (context) {
      const problem = bindPanel(run, context);
      if (problem) return { stopped: problem };
      if (run.phase === 'waiting') return { done: true };
      return { waiting: '正在读取任务列表数据…' };
    }

    // 面板还没出现：在竞赛界面里点开「任务」列表；若在花园主界面则先进入竞赛界面；若在入口界面则先进入游戏。
    if (now - run.lastNavAt >= 1200) {
      const layer = findWidgetByMethod(game, '_tap_btn_task');
      if (layer && run.taskTapCount < 3) {
        try { layer.proxy._tap_btn_task(); } catch { /* 由后续轮询继续处理 */ }
        run.taskTapCount += 1;
        run.lastNavAt = now;
        return { waiting: '正在自动打开游戏里的「任务」列表…' };
      }
      if (!layer && run.raceTapCount < 1) {
        const enter = findWidgetByMethod(game, '_tap_btn_fmlrace');
        if (enter) {
          try { enter.proxy._tap_btn_fmlrace(); } catch { /* 由后续轮询继续处理 */ }
          run.raceTapCount = 1;
          run.autoOpenedRace = true;
          run.lastNavAt = now;
          return { waiting: '正在自动进入游戏里的竞赛界面…' };
        }
      }
      if (!layer && run.raceTapCount === 0 && run.gameEnterTapCount < 2) {
        const entry = findGameEntry(game);
        if (entry) {
          try { entry.proxy._tap_btn_enter(); } catch { /* 由后续轮询继续处理 */ }
          run.gameEnterTapCount += 1;
          run.lastNavAt = now;
          return { waiting: '正在自动进入游戏…' };
        }
      }
    }

    if (now >= run.locateDeadline) {
      if (findWidgetByMethod(game, '_tap_btn_task')) {
        return { stopped: '已定位到竞赛界面，但「任务」列表没有打开，请手动打开后再试。' };
      }
      if (run.autoOpenedRace) {
        return { stopped: '进入竞赛界面后等待任务列表超时，请手动打开游戏里的「任务」列表后重试。' };
      }
      return { stopped: '未检测到竞赛任务列表：请先进入游戏里的竞赛玩法并打开「任务」列表，再开始等待。' };
    }
    return { waiting: '正在等待游戏里的竞赛「任务」列表…' };
  }

  // 监听游戏内的提示消息（mo.MSG.mgr.show），用来识别「操作频繁」「任务冷却中」「接取任务成功」等结果。
  // 只包一层转发，不改变游戏原有行为；每个游戏窗口只挂一次。
  function watchMessages(game) {
    try {
      const mgr = game?.mo?.MSG?.mgr;
      if (!mgr || typeof mgr.show !== 'function' || mgr.__gardenClaimHook) return;
      mgr.__gardenClaimRaw = [];
      mgr.__gardenClaimSeq = 0;
      const original = mgr.show;
      mgr.show = function () {
        const result = original.apply(this, arguments);
        try {
          const first = arguments[0];
          let code = null;
          let text = '';
          if (first && typeof first === 'object') {
            code = first.code ?? null;
            text = String(first.msg ?? first.message ?? '');
            if (!text && result && typeof result === 'object' && result.msg) text = String(result.msg);
          } else {
            code = first;
            if (result && typeof result === 'object' && result.msg) text = String(result.msg);
            if (!text && code != null && /^\d+$/.test(String(code))) text = translateMessage(mgr, code);
          }
          mgr.__gardenClaimSeq += 1;
          mgr.__gardenClaimRaw.push({ seq: mgr.__gardenClaimSeq, at: Date.now(), code, text });
          if (mgr.__gardenClaimRaw.length > 60) mgr.__gardenClaimRaw.shift();
        } catch {
          // 提示解析失败不影响游戏
        }
        return result;
      };
      mgr.__gardenClaimHook = true;
    } catch {
      // 游戏消息模块结构变化时退化为不监听提示，仍可正常抢取
    }
  }

  function translateMessage(mgr, code) {
    try {
      const translated = mgr._onTranslate?.call(mgr._onTranslateCtx, code);
      if (translated && translated.msg) return String(translated.msg);
    } catch {
      // 忽略
    }
    return '';
  }

  // 读取本次提交之后游戏弹出的提示，更新限流/致命拒绝等状态。
  function readMessages(run, elapsed) {
    const raw = run.game?.mo?.MSG?.mgr?.__gardenClaimRaw;
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (item.seq <= run.msgSeq) continue;
      run.msgSeq = item.seq;
      if (run.shotCount === 0) continue; // 还没提交过接取，不把其它提示当成接取结果
      const text = String(item.text || '');
      const code = item.code == null ? '' : String(item.code);
      if (code === '2530' || /接取任务成功/.test(text)) {
        run.lastTip = text || '接取任务成功';
      } else if (code === '221' || /操作频繁/.test(text)) {
        run.rateHits += 1;
        run.lastTip = text || '操作频繁，请稍后再试';
        run.rateCooldownUntil = Math.max(run.rateCooldownUntil, elapsed + RATE_COOLDOWN_MS);
      } else if (/冷却/.test(text)) {
        run.earlyHits += 1;
        run.lastTip = text;
      } else if (/次数|公会|已有人|已被|已过期|时间已过/.test(text)) {
        run.fatalTip = text;
        run.lastTip = text;
      } else if (text) {
        run.lastTip = text;
      }
    }
  }

  // 下一次尝试相对开放时间的计划时刻（毫秒）；超出总时长返回 null。
  // 以「上一次实际触发时刻」为基准排程：即使中途被限流冷却整体后移，节奏仍是 0/300/800 三连发 + 每 2.45 秒补试，
  // 不会因为计划时刻早已过期而在冷却结束时把好几次尝试挤在同一瞬间发出。
  function plannedShotAt(run) {
    const index = run.shotCount;
    if (index === 0) return 0;
    const prev = run.shots[index - 1];
    if (prev == null) return null;
    let time = index <= SHOT_BURST_AFTER_MS.length ? prev + SHOT_BURST_AFTER_MS[index - 1] : prev + SHOT_RETRY_GAP_MS;
    if (index === SHOT_BURST_AFTER_MS.length + 1) time = Math.max(time, run.shots[0] + SHOT_RETRY_START_MS);
    return time <= RETRY_UNTIL_MS ? time : null;
  }

  // 客户端自检：任意 RATE_WINDOW_MS 内不超过 RATE_LIMIT_MAX 次请求；收到过 221 则再额外退避。
  function quotaReady(run, elapsed) {
    if (run.rateCooldownUntil >= 0 && elapsed < run.rateCooldownUntil) return false;
    let recent = 0;
    for (const shot of run.shots) {
      if (elapsed - shot < RATE_WINDOW_MS) recent += 1;
    }
    return recent < RATE_LIMIT_MAX;
  }

  function tipSuffix(run) {
    return run.lastTip ? `（游戏提示：${run.lastTip}）` : '';
  }

  // 选中目标格并调用一次游戏原生接取按钮。elapsed 为相对开放时间的毫秒数（仅开放后调用）。
  // 返回：{stopped} 停止 / {fired} 已触发 / {selected:true} 正在选中 / {retry:true} 调用异常稍后再试
  function fireAttempt(run, now, elapsed) {
    const { panel, game, number, id } = run;
    const list = panel.d._taskList;
    const index = list?.findIndex(({ taskIdx }) => Number(taskIdx) === number) ?? -1;
    if (index < 0) return { stopped: `找不到任务格 ${number}。` };
    const latest = list[index]?.taskInfo;
    if (!sameTask(latest, id)) return { stopped: `任务格 ${number} 的内容已变更，请确认后重新开始。` };
    if (latest.uid) return { stopped: `任务格 ${number} 已有人接取。` };

    const unavailable = taskStatus(panel);
    if (unavailable) return { stopped: unavailable };

    let selected = sameTask(panel._selectTask, id) && panel.d._selectTask === true;
    if (!selected && typeof panel._gridLogic?.clickIdx === 'function') {
      // 已开放：优先走游戏正常点选流程
      try {
        panel._gridLogic.clickIdx(index);
      } catch {
        // 点选失败时退回下方直接写入选中状态
      }
      selected = sameTask(panel._selectTask, id) && panel.d._selectTask === true;
    }
    if (!selected) {
      // 直接写入面板选中状态，保证接取按钮有目标可提交
      panel._selectTask = latest;
      panel.d._selectTask = true;
      panel._taskIndex = index;
      if (!sameTask(panel._selectTask, id)) return { selected: true };
    }
    // 列表定时刷新可能替换选中对象，每次触发前重新指向最新的任务对象
    if (panel._selectTask !== latest) panel._selectTask = latest;
    if (panel.d._selectTask !== true) panel.d._selectTask = true;

    const clock = game.mo?.DATE;
    const gameNow = clock?.date();
    if (gameNow == null) return { stopped: '游戏时钟还未就绪。' };
    if (compareGameTime(clock, run.opens, latest.appearTime) !== 0) {
      return { stopped: '任务开放时间已变化，请重新开始。' };
    }

    const record = panel._getTaskCtrl?.()?.d;
    const guild = game.G?.fmlCtrl?.d?.id;
    if (typeof panel._tap_btn_get !== 'function') return { stopped: '找不到游戏的接取按钮。' };
    if (!record || (record.fid && guild != null && record.fid !== guild)) {
      return { stopped: '当前不满足游戏的接取条件。' };
    }

    // 以当前提示序号为基线，只关注本次提交之后游戏弹出的提示
    run.msgSeq = Number(game.mo?.MSG?.mgr?.__gardenClaimSeq || 0);
    try {
      panel._tap_btn_get();
    } catch (error) {
      run.fireErrors += 1;
      if (run.fireErrors >= 5) return { stopped: `提交接取失败：${error?.message || error}` };
      return { retry: true };
    }
    run.fireErrors = 0;
    run.shots.push(elapsed);
    run.shotCount += 1;
    if (!run.firstFireAt) run.firstFireAt = now;
    run.phase = 'submitted';
    return { fired: true };
  }

  function advance(run, now) {
    if (run.phase === 'locating') {
      const step = locateStep(run, now);
      if (step.stopped) return { phase: 'stopped', message: step.stopped };
      if (step.waiting) return { phase: 'locating', message: step.waiting };
    }

    const { game, scene, widget, panel, number, id } = run;
    const stopped = (message) => ({ phase: 'stopped', message });

    // 已抢中：立即确认成功，不再重复。
    if (sameTask(panel._myTask, id)) {
      return { phase: 'success', message: `已接取任务格 ${number}。` };
    }

    if (game.cc.director.getScene() !== scene || !widget.node?.activeInHierarchy || !panel.entered || !panel.valid()) {
      return stopped(run.shotCount > 0 ? '已触发接取，离开列表后无法确认结果。' : '任务列表已关闭，已停止。');
    }

    watchMessages(game);

    const problem = taskStatus(panel);
    if (problem) return stopped(problem);

    const list = panel.d._taskList;
    const index = list?.findIndex(({ taskIdx }) => Number(taskIdx) === number) ?? -1;
    const task = list?.[index]?.taskInfo;
    if (!sameTask(task, id)) return stopped(`任务格 ${number} 的内容已变更，请确认后重新开始。`);
    if (task.uid) return stopped(`任务格 ${number} 已有人接取。`);

    const opens = task.appearTime;
    const clock = game.mo?.DATE;
    const gameNow = clock?.date();
    if (gameNow == null) return stopped('游戏时钟还未就绪。');
    const timeOrder = compareGameTime(clock, gameNow, opens);
    if (timeOrder === null) return stopped('无法读取任务开放时间，已停止。');
    if (timeOrder === 0) {
      run.unclearSince ??= now;
      if (now - run.unclearSince >= 2000) return stopped('游戏时钟未确认任务开放，已停止。');
      return { phase: run.phase, message: `任务格 ${number} · 正在确认是否开放…` };
    }
    run.unclearSince = null;

    const remain = remainingMs(gameNow, opens);
    const opened = timeOrder > 0;
    // 相对开放时间经过的毫秒数（未开放为负）
    const elapsed = remain == null ? (opened ? 0 : -1) : -remain;

    // —— 开放前：只显示倒计时，不发送任何接取请求（提前发只会得到「任务冷却中」并白占限流配额）——
    if (!opened) {
      return { phase: 'waiting', message: waitMessage(run, now, gameNow, opens) };
    }

    readMessages(run, elapsed);

    if (run.fatalTip) {
      return stopped(`接取任务格 ${number} 被游戏拒绝：${run.fatalTip}`);
    }

    // 迟到提交（开始时任务早已开放）：只提交一次，等游戏确认
    if (run.lateSubmit) {
      if (now - run.firstFireAt >= SUBMIT_TIMEOUT) {
        return stopped(`已触发接取，但未收到游戏确认${tipSuffix(run)}，请到游戏里查看任务状态。`);
      }
      return { phase: 'submitted', message: '已触发接取，等待游戏确认…' };
    }
    if (run.shotCount === 0 && elapsed > RETRY_UNTIL_MS) {
      run.lateSubmit = true;
      const late = fireAttempt(run, now, elapsed);
      if (late?.stopped) return stopped(late.stopped);
      if (late?.fired) {
        return { phase: 'submitted', message: `已触发任务格 ${number} 的接取，等待游戏确认…` };
      }
      return { phase: 'waiting', message: `正在选中任务格 ${number}…` };
    }

    // 尝试时段结束：给最后一次提交留出确认时间后收尾
    if (elapsed > RETRY_UNTIL_MS + CONFIRM_GRACE_MS) {
      return stopped(`任务格 ${number} 开放后 ${Math.round(RETRY_UNTIL_MS / 1000)} 秒内共尝试 ${run.shotCount} 次接取，仍未抢到${tipSuffix(run)}。`);
    }

    // 按计划发车：开放瞬间 3 连发覆盖时钟误差，之后退避出限流窗口，每 2.45 秒再试一次
    const planned = plannedShotAt(run);
    if (planned != null && elapsed >= planned) {
      if (!quotaReady(run, elapsed)) {
        return {
          phase: 'submitted',
          message: `任务格 ${number} · 已尝试 ${run.shotCount} 次${tipSuffix(run)}，等待接口限流冷却…`,
        };
      }
      const attempt = fireAttempt(run, now, elapsed);
      if (attempt?.stopped) return stopped(attempt.stopped);
      if (attempt?.fired) {
        const suffix = run.rateHits > 0 ? '（曾收到操作频繁提示，已自动退避）' : '';
        return {
          phase: 'submitted',
          message: `任务格 ${number} 已开放，已发起第 ${run.shotCount} 次接取${suffix}，等待游戏结果…`,
        };
      }
      return { phase: 'submitted', message: `任务格 ${number} · 正在选中并提交接取…` };
    }

    if (run.shotCount === 0) {
      return { phase: 'waiting', message: `任务格 ${number} 已开放，即将发起接取…` };
    }
    const waitTo = Math.max(planned ?? elapsed, run.rateCooldownUntil);
    const next = planned == null ? '' : `，约 ${(Math.max(0, waitTo - elapsed) / 1000).toFixed(1)} 秒后再试`;
    return {
      phase: 'submitted',
      message: `任务格 ${number} · 已尝试 ${run.shotCount} 次${tipSuffix(run)}，接取中${next}…`,
    };
  }

  const host = document.createElement('div');
  if (document.getElementById('garden-numbered-task-claim')) return;
  host.id = 'garden-numbered-task-claim';
  host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483646';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { font: 14px/1.45 system-ui, "Microsoft YaHei", sans-serif; color: #f8fafc; }
      [hidden] { display: none !important; }
      #toggle, button { font: inherit; color: inherit; cursor: pointer; border: 1px solid #55677d;
        border-radius: 7px; background: #26374b; padding: 7px 12px; }
      button:disabled { opacity: .5; cursor: default; }
      #toggle { display: block; margin-left: auto; }
      section { width: min(310px, calc(100vw - 28px)); margin-bottom: 8px; background: #182435;
        border: 1px solid #55677d; border-radius: 12px; box-shadow: 0 8px 24px #0007; }
      header { font-weight: 650; padding: 12px 14px; border-bottom: 1px solid #3a4b61; }
      form { display: grid; gap: 10px; padding: 13px 14px; }
      label { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      input { font: inherit; width: 78px; color: inherit; background: #101a28;
        border: 1px solid #60738b; border-radius: 6px; padding: 6px 8px; }
      .actions { display: flex; gap: 8px; }
      #start { background: #176448; border-color: #36a57d; }
      p { margin: 0; }
      .help { color: #c6d3e3; font-size: 12px; }
      #status { color: #e1edff; background: #101a28; padding: 9px; border-radius: 6px; overflow-wrap: anywhere; }
    </style>
    <section id="settings" hidden aria-label="任务接取设置">
      <header>任务接取设置</header>
      <form id="form">
        <label>任务格编号 <input id="number" type="number" inputmode="numeric" min="1" step="1" placeholder="如 58" required></label>
        <p class="help">输入任务格左上角的编号并点「开始等待」。脚本会自动定位/打开竞赛「任务」列表并倒计时。游戏对接取接口有限流（约 7 秒内最多 3 次，超了只会提示「操作频繁」且抢不到），所以开放前不再提前刷请求，而是在开放瞬间自动接取：先 3 连发，之后每 2.45 秒补试一次，持续 15 秒，抢中即停。</p>
        <div class="actions">
          <button id="start" type="submit">开始等待</button>
          <button id="cancel" type="button" disabled>取消等待</button>
        </div>
        <p id="status" role="status">未运行</p>
      </form>
    </section>
    <button id="toggle" type="button" aria-expanded="false" aria-controls="settings">任务接取</button>
  `;
  document.documentElement.append(host);

  const element = (id) => root.getElementById(id);
  const settings = element('settings');
  const toggle = element('toggle');
  let run = null;
  let timer = null;
  let timerMs = 0;
  let preciseTimer = null;

  function showStatus(message) {
    const status = element('status');
    if (status.textContent !== message) status.textContent = message;
    toggle.title = message;
  }

  function setControls() {
    element('number').disabled = Boolean(run);
    element('start').disabled = Boolean(run);
    element('cancel').disabled = !run;
    toggle.textContent = run ? `任务接取 · ${run.number}` : '任务接取';
  }

  function clearTimer() {
    if (timer != null) window.clearInterval(timer);
    if (preciseTimer != null) window.clearTimeout(preciseTimer);
    timer = null;
    timerMs = 0;
    preciseTimer = null;
  }

  function setTimer(ms) {
    if (timer != null && timerMs === ms) return;
    if (timer != null) window.clearInterval(timer);
    timer = window.setInterval(tick, ms);
    timerMs = ms;
  }

  function finish(message) {
    clearTimer();
    run = null;
    setControls();
    showStatus(message);
  }

  // 精确卡点：按游戏时钟算剩余毫秒，在任务刚开放时用 setTimeout 唤醒；页面切走时靠轮询兜底。
  // 任务最长可等待 90 分钟，这里只挂一个长定时，不随每轮 tick 反复清掉重建。
  function schedulePrecise(current, gameNow, opens) {
    if (preciseTimer != null) return;
    const remain = remainingMs(gameNow, opens);
    if (remain == null || remain <= 0) return; // 已到点或算不出，交给轮询兜底。
    const wait = Math.max(0, remain);
    preciseTimer = window.setTimeout(() => {
      preciseTimer = null;
      tick();
    }, wait);
  }

  function tick() {
    if (!run) return;
    const current = run;
    try {
      const now = window.performance.now();
      const result = advance(current, now);
      if (result.phase === 'stopped' || result.phase === 'success') {
        finish(result.message);
        return;
      }
      showStatus(result.message);
      setControls();

      if (result.phase === 'locating') {
        setTimer(80);
        return;
      }

      const clock = current.game?.mo?.DATE;
      const gameNow = clock?.date();
      const list = current.panel?.d?._taskList;
      const entry = list?.find(({ taskIdx }) => Number(taskIdx) === current.number);
      const opens = entry?.taskInfo?.appearTime;
      const remain = gameNow != null && opens != null ? remainingMs(gameNow, opens) : null;
      const rapid = result.phase === 'submitted' ||
        (remain != null && remain <= 0 && remain >= -(RETRY_UNTIL_MS + CONFIRM_GRACE_MS));
      setTimer(rapid ? RAPID_POLL_MS : POLL_MS);
      if (!rapid && remain != null && remain > 0) {
        schedulePrecise(current, gameNow, opens);
      }
    } catch (error) {
      const prefix = current?.shotCount > 0 ? '已触发接取，请在游戏内确认' : '已停止';
      finish(`${prefix}：${error?.message || '当前游戏界面不兼容'}`);
    }
  }

  // 页面切回前台时立即补一次 tick，避免后台节流导致的空档。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && run) tick();
  });

  toggle.addEventListener('click', () => {
    settings.hidden = !settings.hidden;
    toggle.setAttribute('aria-expanded', String(!settings.hidden));
  });
  element('form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (run) return;
    try {
      run = startRun(Number(element('number').value), window.performance.now());
      setControls();
      tick();
    } catch (error) {
      finish(error.message || '无法读取当前任务列表。');
    }
  });
  element('cancel').addEventListener('click', () => {
    if (run) finish('已取消等待。');
  });
  window.addEventListener('pagehide', () => {
    if (run) finish('已离开游戏页面。');
  });
})();
