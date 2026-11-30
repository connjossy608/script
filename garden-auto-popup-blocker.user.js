// ==UserScript==
// @name         自动推广弹窗屏蔽
// @namespace    local.garden.popup-blocker
// @version      1.0.7
// @updateURL    https://raw.githubusercontent.com/connjossy608/script/main/garden-auto-popup-blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/connjossy608/script/main/garden-auto-popup-blocker.user.js
// @description  根据已分析的 game.js，阻止首页活动公告、每日卡包、首充及礼包促销自动弹出。
// @match        https://www.wanyiwan.top/game/xjskp*
// @match        https://www.wanyiwan.top/gameIframe*
// @match        https://www.wanyiwan.top/web/*
// @match        https://www.wanyiwan.top/
// @match        https://www.wanyiwan.top/render/p/yuyan_npm/@alipay_pc-game-render/*/dist/native-game.worker.min.js*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const pathname = location.pathname;
  const NATIVE_GAME_PATH = /^\/render\/p\/yuyan_npm\/@alipay_pc-game-render\/[^/]+\/dist\/native-game\.worker\.min\.js$/;
  const isNativeGameFrame = NATIVE_GAME_PATH.test(pathname);
  if (pathname.startsWith('/render/') && !isNativeGameFrame) return;

  // 游戏容器也服务其他游戏，通过外层地址确认。
  if (isNativeGameFrame || pathname === '/' || pathname.startsWith('/web/')) {
    if (window.top === window) return;

    try {
      const topLocation = window.top.location;
      if (topLocation.origin !== location.origin || topLocation.pathname !== '/game/xjskp') return;
    } catch {
      // 跨域框架无法确认属于本游戏。
      return;
    }
  }

  const STATE_KEY = '__gardenAutoPopupBlocker';
  if (Object.prototype.hasOwnProperty.call(window, STATE_KEY)) return;

  const state = {
    version: '1.0.7',
    status: '等待游戏代码加载',
    patchedMethods: [],
    skippedMethods: [],
    compileCount: 0,
    runtimePatched: false,
    giftQueuePatched: false,
    blockedGiftPopups: 0,
    error: null
  };
  Object.defineProperty(window, STATE_KEY, {
    value: state,
    configurable: true
  });

  // 首页中已确认的自动推广入口。
  const METHODS = [
    '_checkActNotice',
    '_checkActIPNotice',
    '_checkRealUnion',
    '_checkRealMilkTea',
    '_checkTtCouponNotice',
    '_checkCjHmGiftNotice',
    '_checkShowHotSaleOnLogin',
    '_checkShowHotSaleOnOpen',
    '_checkShowHolidayGift',
    '_checkFirstRchg',
    '_checkSpringGift',
    '_checkQQCouponGift',
    '_getLvlGift',
    '_showRecommend',
    '_showEvaluate',
    '_checkVipService'
  ];

  const HOME_START = 'function(t){var e=function(e){function i()';
  const HOME_END = 't.PHomeUI=e,__reflect(e.prototype,"G.PHomeUI")';
  const log = console.info.bind(console);
  const warn = console.warn.bind(console);

  const queueWrappers = new WeakSet();
  const suppressAutoPromotion = () => false;

  function patchGiftQueue(manager) {
    const original = manager?.pushDlg;
    if (typeof original !== 'function') return false;
    if (queueWrappers.has(original)) return true;

    function pushDlg(dialog, ...args) {
      // 登录时的鲜花礼包带有「今日不再提示」标记。
      if (dialog?.type === 'ActHotSalePopDlg' && dialog.dlgData?.showNoAgain === true) {
        state.blockedGiftPopups++;
        return;
      }
      return Reflect.apply(original, this, [dialog, ...args]);
    }
    if (!Reflect.set(manager, 'pushDlg', pushDlg) || manager.pushDlg !== pushDlg) return false;
    queueWrappers.add(pushDlg);
    return true;
  }

  function patchHomeMethods(home) {
    const matched = [];
    const skipped = [];
    for (const name of METHODS) {
      const method = home && Object.getOwnPropertyDescriptor(home, name);
      if (typeof method?.value !== 'function' || !method.writable) {
        skipped.push(name);
        continue;
      }
      if (method.value !== suppressAutoPromotion) home[name] = suppressAutoPromotion;
      matched.push(name);
    }
    return { matched, skipped };
  }

  function findGameWindow() {
    if (pathname === '/web/') return document.getElementById('paladinx')?.contentWindow;

    // 部分账号从外层直接打开 /gameIframe，游戏逻辑就在该框架中。
    for (const frame of document.querySelectorAll('iframe')) {
      const child = frame.contentWindow;
      try {
        if (child?.location.origin === location.origin && child.location.pathname === '/gameIframe') return child;
      } catch {
        // 外层页面也包含其它来源的统计框架。
      }
    }
    return null;
  }

  function patchEmbeddedGame() {
    try {
      const gameWindow = findGameWindow();
      const game = gameWindow?.location.origin === location.origin ? gameWindow.G : null;
      const queuePatched = patchGiftQueue(game?.popUpMgr);
      const { matched, skipped } = patchHomeMethods(game?.PHomeUI?.prototype);
      const patched = queuePatched || matched.length > 0;
      if (patched && (!state.runtimePatched || queuePatched !== state.giftQueuePatched ||
          matched.length !== state.patchedMethods.length)) {
        log(`[花园弹窗屏蔽] 已接入游戏框架，屏蔽 ${matched.length} 个推广入口，礼包队列：${queuePatched ? '已接入' : '等待加载'}。`);
      }
      state.runtimePatched = patched;
      state.giftQueuePatched = queuePatched;
      state.patchedMethods = matched;
      state.skippedMethods = skipped;
      state.status = patched ? '已接入游戏推广入口' : '等待游戏框架加载';
    } catch {
      // 框架正在导航时可能暂时无法访问，下次扫描再接入。
      state.runtimePatched = false;
      state.giftQueuePatched = false;
      state.status = '等待游戏框架加载';
    }
  }

  // 框架可能延迟创建、重载，或在运行中重新初始化弹窗管理器。
  if (pathname === '/web/' || (pathname === '/game/xjskp' && window === window.top)) {
    patchEmbeddedGame();
    setInterval(patchEmbeddedGame, 50);
  }

  function patchGameSource(source) {
    if (typeof source !== 'string' ||
        !source.includes('_card_notice_') ||
        !source.includes(HOME_END)) return source;

    const end = source.indexOf(HOME_END);
    const start = source.lastIndexOf(HOME_START, end);
    if (start < 0) {
      state.error = '游戏代码结构变化，未修改源代码';
      warn('[花园弹窗屏蔽]', state.error);
      return source;
    }

    let home = source.slice(start, end);
    const matched = [];
    const skipped = [];
    for (const name of METHODS) {
      const needle = `i.prototype.${name}=function(){`;
      const at = home.indexOf(needle);
      if (at < 0 || home.indexOf(needle, at + needle.length) >= 0) {
        skipped.push(name);
        continue;
      }
      home = home.replace(needle, `${needle}return false;`);
      matched.push(name);
    }
    if (matched.length === 0) return source;

    return {
      source: source.slice(0, start) + home + source.slice(end),
      matched,
      skipped
    };
  }

  // 平台在 iframe 内使用 Function(...参数名, 游戏代码)(...虚拟窗口参数)。
  // 在编译前修改已确认的入口，因此无需从外层网页访问沙箱中的 G。
  const NativeFunction = window.Function;
  function prepare(args) {
    if (!args.length || typeof args[args.length - 1] !== 'string') return { args };
    const result = patchGameSource(args[args.length - 1]);
    if (typeof result === 'string' || !result || !result.matched) return { args };
    const next = Array.from(args);
    next[next.length - 1] = result.source;
    return { args: next, matched: result.matched, skipped: result.skipped };
  }

  function compiled(prepared) {
    if (!prepared.matched) return;
    state.status = '游戏代码已接入';
    state.patchedMethods = prepared.matched.slice();
    state.skippedMethods = prepared.skipped.slice();
    state.compileCount += 1;
    state.error = null;
    log(`[花园弹窗屏蔽] 已修改 ${prepared.matched.length} 个自动推广入口。`);
  }

  window.Function = new Proxy(NativeFunction, {
    apply(target, thisArg, args) {
      const prepared = prepare(args);
      const result = Reflect.apply(target, thisArg, prepared.args);
      compiled(prepared);
      return result;
    },
    construct(target, args, newTarget) {
      const prepared = prepare(args);
      const result = Reflect.construct(target, prepared.args, newTarget);
      compiled(prepared);
      return result;
    }
  });
})();
