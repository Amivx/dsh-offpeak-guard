/**
 * dsh-tui 适配：底栏字段。
 *
 * TUI 宿主挂载 `tuiStatus` 服务时，把峰/谷、距切换和暂停/挂起计数放到底栏；
 * Web 端没有该服务，`ctx.inject` 不会执行。工具本身在 TUI 里已经可用，这里
 * 只补一个一眼可见的状态字段。
 */

/**
 * 注册底栏字段。
 * @param {object} ctx Cordis 上下文。
 * @param {object} guard createGuard 返回的守卫实例。
 */
export function installTuiStatus(ctx, guard) {
  if (typeof ctx.inject !== 'function') return;
  ctx.inject(['tuiStatus'], (tuiCtx) => {
    tuiCtx.effect(() => {
      let disposed = false;
      let timer = null;
      let fieldDispose = null;
      const render = async () => {
        try {
          const { desc, snapshot } = await guard.status();
          if (disposed) return;
          const phase = desc.phase === 'peak' ? 'peak' : 'offpeak';
          const remaining = Math.max(0, Number(snapshot.next?.at ?? 0) - Date.now());
          const text =
            phase === 'peak'
              ? `峰 · 距谷 ${tuiDuration(remaining)}`
              : `谷 · 距峰 ${tuiDuration(remaining)}`;
          const counts = snapshot.counts ?? {};
          const detail =
            `${phase === 'peak' ? '峰时计价' : '谷价时段'} · 距切换 ${tuiDuration(remaining)}` +
            ` · 暂停 ${counts.interrupted ?? 0} · 挂起 ${counts.held ?? 0} · 规划 ${counts.plans ?? 0}`;
          fieldDispose?.();
          fieldDispose = tuiCtx.tuiStatus.setField('offpeak-guard', text, {
            slot: 'right-tail',
            tone: phase === 'peak' ? 'warning' : 'success',
            maxCells: 20,
            minColumns: 60,
            detail,
          });
        } catch {
          /* 底栏状态是尽力而为，不打断 TUI */
        }
      };
      void render();
      timer = setInterval(() => void render(), 15000);
      if (typeof timer.unref === 'function') timer.unref();
      return () => {
        disposed = true;
        if (timer !== null) clearInterval(timer);
        try {
          fieldDispose?.();
        } catch {
          /* ignore */
        }
      };
    }, 'offpeak-guard: tui footer field');
  });
}

/** 底栏用的紧凑时长：天 / 时:分 / 分。 */
export function tuiDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const days = Math.floor(total / 86400);
  if (days > 0) return `${days}天`;
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}时${minutes}分`;
  return `${minutes}分`;
}
