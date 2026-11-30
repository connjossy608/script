// ==UserScript==
// @name         编号接取任务
// @namespace    local.garden.numbered-task-claim
// @version      1.0.2
// @updateURL    https://raw.githubusercontent.com/connjossy608/script/main/garden-task-claim.user.js
// @downloadURL  https://raw.githubusercontent.com/connjossy608/script/main/garden-task-claim.user.js
// @description  等待指定竞赛任务格开放，通过游戏原有接取动作提交一次。
// @match        https://www.wanyiwan.top/game/xjskp*
// @run-at       document-idle
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const ORIGIN = 'https://www.wanyiwan.top';
  const NATIVE_GAME = /^\/render\/p\/yuyan_npm\/@alipay_pc-game-render\/[^/]+\/dist\/native-game\.worker\.min\.js$/;
  if (window !== window.top || location.origin !== ORIGIN || location.pathname !== '/game/xjskp') return;

  function getGame() {
    for (const frame of document.querySelectorAll('iframe')) {
      try {
        const container = frame.contentDocument;
        if (!container || container.location?.pathname !== '/web/') continue;
        const game = container.getElementById('paladinx')?.contentWindow;
        if (game?.location.origin === ORIGIN && NATIVE_GAME.test(game.location.pathname)) return game;
      } catch {
        // 页面上的其他框架可能属于不同的站点。
      }
    }
    return null;
  }

  function findPanel(game) {
    const scene = game?.cc?.director?.getScene();
    const Widget = game?.mo?.CC?.Wgt;
    const TaskPanel = game?.G?.PFmlRaceTaskPanel;
    if (!scene || typeof Widget !== 'function' || typeof TaskPanel !== 'function') return null;

    const widgets = scene.getComponentsInChildren(Widget).filter(({ proxy, node }) =>
      node?.activeInHierarchy && proxy instanceof TaskPanel && proxy.entered && proxy.valid());
    if (widgets.length !== 1) return null;
    return { game, scene, widget: widgets[0], panel: widgets[0].proxy };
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

  function arm(context, number) {
    if (!context) throw new Error('请先打开游戏里的「任务」列表。');
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('请输入任务格左上角的正整数编号。');
    const problem = taskStatus(context.panel);
    if (problem) throw new Error(problem);

    const entry = context.panel.d._taskList?.find(({ taskIdx }) => Number(taskIdx) === number);
    if (!entry?.taskInfo) throw new Error(`找不到任务格 ${number}。`);
    if (entry.taskInfo.uid) throw new Error(`任务格 ${number} 已有人接取。`);
    if (entry.taskInfo.msId == null || entry.taskInfo.msId === '') throw new Error('当前任务数据尚未就绪。');
    return { ...context, number, id: String(entry.taskInfo.msId), phase: 'waiting', deadline: 0, unclearSince: null };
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

  function advance(run, now) {
    const { game, scene, widget, panel, number, id } = run;
    const stopped = (message) => ({ phase: 'stopped', message });
    if (run.phase === 'submitted' && sameTask(panel._myTask, id)) {
      return { phase: 'success', message: `已接取任务格 ${number}。` };
    }
    if (game.cc.director.getScene() !== scene || !widget.node?.activeInHierarchy || !panel.entered || !panel.valid()) {
      return stopped(run.phase === 'submitted' ? '已触发接取，离开列表后无法确认结果。' : '任务列表已关闭，已停止。');
    }
    if (run.phase === 'submitted') {
      if (now >= run.deadline) return stopped('已触发一次接取，未确认成功。请查看游戏里的提示。');
      return { phase: 'submitted', message: `已触发任务格 ${number} 的接取，等待游戏结果…` };
    }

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
    if (timeOrder < 0) {
      if (run.phase === 'selecting') return stopped('任务开放时间已变更，请重新开始。');
      return { phase: 'waiting', message: waitMessage(run, now, gameNow, opens) };
    }

    if (run.phase === 'waiting') {
      if (typeof panel._gridLogic?.clickIdx !== 'function') return stopped('找不到游戏的任务选择控件。');
      run.phase = 'selecting';
      run.deadline = now + 1500;
      panel._gridLogic.clickIdx(index);
    }
    if (!sameTask(panel._selectTask, id) || panel.d._selectTask !== true) {
      if (now >= run.deadline) return stopped('未能选中目标任务格，请把它滚动到可见区域后重试。');
      return { phase: 'selecting', message: `正在选中任务格 ${number}…` };
    }

    const unavailable = taskStatus(panel);
    if (unavailable) return stopped(unavailable);
    const latest = panel.d._taskList?.[index]?.taskInfo;
    if (!sameTask(latest, id) || latest.uid ||
        compareGameTime(clock, gameNow, latest.appearTime) !== 1 ||
        compareGameTime(clock, opens, latest.appearTime) !== 0) {
      return stopped('选中后任务状态已变化，已停止。');
    }
    const record = panel._getTaskCtrl?.()?.d;
    const guild = game.G?.fmlCtrl?.d?.id;
    if (!record || (record.fid && record.fid !== guild) || typeof panel._tap_btn_get !== 'function') {
      return stopped('当前不满足游戏的接取条件。');
    }

    run.phase = 'submitted';
    run.deadline = now + 10000;
    panel._tap_btn_get();
    return { phase: 'submitted', message: `已触发任务格 ${number} 的接取，等待游戏结果…` };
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
        <p class="help">输入任务格左上角的编号，并保持游戏的任务列表打开。</p>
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

  function showStatus(message) {
    const status = element('status');
    if (status.textContent !== message) status.textContent = message;
    toggle.title = message;
  }

  function setControls() {
    element('number').disabled = Boolean(run);
    element('start').disabled = Boolean(run);
    element('cancel').disabled = !run || run.phase === 'submitted';
    toggle.textContent = run ? `任务接取 · ${run.number}` : '任务接取';
  }

  function finish(message) {
    window.clearInterval(timer);
    timer = null;
    run = null;
    setControls();
    showStatus(message);
  }

  function tick() {
    if (!run) return;
    try {
      const result = advance(run, window.performance.now());
      if (result.phase === 'stopped' || result.phase === 'success') {
        finish(result.message);
        return;
      }
      showStatus(result.message);
      setControls();
    } catch (error) {
      const prefix = run.phase === 'submitted' ? '已触发接取，请在游戏内确认' : '已停止';
      finish(`${prefix}：${error.message || '当前游戏界面不兼容'}`);
    }
  }

  toggle.addEventListener('click', () => {
    settings.hidden = !settings.hidden;
    toggle.setAttribute('aria-expanded', String(!settings.hidden));
  });
  element('form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (run) return;
    try {
      run = arm(findPanel(getGame()), Number(element('number').value));
      setControls();
      tick();
      if (run) timer = window.setInterval(tick, 80);
    } catch (error) {
      finish(error.message || '无法读取当前任务列表。');
    }
  });
  element('cancel').addEventListener('click', () => {
    if (run?.phase !== 'submitted') finish('已取消等待。');
  });
  window.addEventListener('pagehide', () => {
    if (run) finish('已离开游戏页面。');
  });
})();
