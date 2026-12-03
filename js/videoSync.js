/**
 * videoSync.js
 * 1. SlowMotionSyncEngine：单路慢放观察与零漂移绝对锁相计次引擎
 * 2. MultiCompareSyncEngine：四长度（5 / 10 / 15 / 20 cm）同屏同步慢放对比引擎
 *
 * 经 ffprobe 与 OpenCV 逐帧实测确认的 4 段内置慢放素材单周期时长 T_clip（秒）：
 *    5 cm: duration=2.000s, 8 周期 -> T_clip = 0.2500s (f_base = 4.0000 Hz)
 *   10 cm: duration=2.000s, 8 周期 -> T_clip = 0.2500s (f_base = 4.0000 Hz)
 *   15 cm: duration=2.000s, 4 周期 -> T_clip = 0.5000s (f_base = 2.0000 Hz)
 *   20 cm: duration=3.000s, 4 周期 -> T_clip = 0.7500s (f_base = 1.3333 Hz)
 *
 * 核心播放速率公式（所有长度统一使用全局慢放倍数 slowFactor，默认 30 倍）：
 *   targetRate = clamp((frequencyHz / slowFactor) * T_clip, 0.15, 8.0)
 * 并在 loadedmetadata / canplay / play / playing 四个事件中强制重设 defaultPlaybackRate 与 playbackRate，
 * 彻底杜绝浏览器更换 src 或调用 load() 后将倍速悄悄重置回 1.0。
 */
(function (global) {
  'use strict';

  const DEFAULT_SLOW_FACTOR = 30;
  const ALLOWED_SLOW_FACTORS = [1, 20, 30, 50];

  const VIDEO_SPECS = {
    5:  { tClip: 0.25, fBase: 4.0,       exactDuration: 2.0, cyclesPerLoop: 8 },
    10: { tClip: 0.25, fBase: 4.0,       exactDuration: 2.0, cyclesPerLoop: 8 },
    15: { tClip: 0.50, fBase: 2.0,       exactDuration: 2.0, cyclesPerLoop: 4 },
    20: { tClip: 0.75, fBase: 4.0 / 3.0, exactDuration: 3.0, cyclesPerLoop: 4 }
  };

  function getSpec(lengthCm) {
    return VIDEO_SPECS[Number(lengthCm)] || VIDEO_SPECS[10];
  }

  function computeSafePlaybackRate(lengthCm, frequencyHz, slowFactor) {
    if (slowFactor === 1) {
      return 6.0;
    }
    const spec = getSpec(lengthCm);
    const rawRate = (frequencyHz / slowFactor) * spec.tClip;
    return Math.min(8.0, Math.max(0.15, rawRate));
  }

  function applyRateToVideo(videoEl, rate) {
    if (!videoEl) return;
    videoEl.muted = true;
    try {
      videoEl.defaultPlaybackRate = rate;
      videoEl.playbackRate = rate;
    } catch (_err) {
      const safe = Math.min(4.0, Math.max(0.25, rate));
      videoEl.defaultPlaybackRate = safe;
      videoEl.playbackRate = safe;
    }
  }

  class SlowMotionSyncEngine {
    constructor(options) {
      this.video = options.videoEl;
      this.stageEl = options.stageEl;
      this.emptyPromptEl = options.emptyPromptEl;
      this.hudTimeValEl = options.hudTimeValEl;
      this.hudTimeUnitEl = options.hudTimeUnitEl;
      this.hudCycleEl = options.hudCycleEl;
      this.hudFreqEl = options.hudFreqEl;
      this.modeBadgeEl = options.modeBadgeEl;
      this.blurOverlayEl = options.blurOverlayEl;
      this.freezeBannerEl = options.freezeBannerEl;
      this.onStateChange = options.onStateChange || function () {};

      this.isReady = false;
      this.lengthCm = 5;
      this.frequency = 0;
      this.slowFactor = DEFAULT_SLOW_FACTOR; // 全局统一倍率，默认 30 倍
      this.timeUnit = 'ms';

      this.isPlaying = false;
      this.realTimeMs = 0;
      this.liveCycles = 0;
      this.freezeTargetMs = null;
      this.isFrozenAt100ms = false;

      this._rafId = null;
      this._completedLoops = 0;
      this._lastVideoTime = 0;
      this._lastPerfTs = 0;
      this._currentSrc = '';

      this._boundTick = this._tick.bind(this);
      this._initEvents();
      this.clearToIdle();
    }

    _initEvents() {
      // 在所有关键生命周期事件中强制重设 playbackRate，防止浏览器重置回 1.0
      const enforceRate = () => {
        if (!this.isReady) return;
        this._applyPlaybackRate();
      };
      this.video.addEventListener('loadedmetadata', () => {
        enforceRate();
        this._lastVideoTime = this.video.currentTime || 0;
      });
      this.video.addEventListener('canplay', enforceRate);
      this.video.addEventListener('play', enforceRate);
      this.video.addEventListener('playing', enforceRate);
    }

    clearToIdle() {
      this.isReady = false;
      this.isPlaying = false;
      this.frequency = 0;
      this.realTimeMs = 0;
      this.liveCycles = 0;
      this._completedLoops = 0;
      this.freezeTargetMs = null;
      this.isFrozenAt100ms = false;
      this._stopLoop();

      this.video.pause();
      this.video.hidden = true;
      this.video.removeAttribute('src');
      this._currentSrc = '';

      this.stageEl.classList.add('is-empty');
      this.stageEl.classList.remove('is-realtime-blur');
      if (this.emptyPromptEl) this.emptyPromptEl.hidden = false;
      if (this.blurOverlayEl) this.blurOverlayEl.hidden = true;
      if (this.freezeBannerEl) this.freezeBannerEl.hidden = true;

      this._renderHud();
      this._emitState();
    }

    /**
     * 切换记录时不修改全局 slowFactor（保持统一慢放倍数，默认 30 倍）
     */
    configure(params) {
      const nextLength = Number(params.lengthCm) || this.lengthCm;
      const nextFreq = Number(params.frequency);
      if (!nextFreq || nextFreq <= 0) {
        this.clearToIdle();
        return;
      }

      const shouldReset = params.autoReset !== false;
      const autoPlay = params.autoPlay === true;
      this.isReady = true;
      this.lengthCm = nextLength;
      this.frequency = nextFreq;

      const profile = global.AudioAnalyzer.getProfile(nextLength);
      const targetSrc = profile.videoSrc;
      const targetRate = this._computeTargetPlaybackRate();

      this.stageEl.classList.remove('is-empty');
      if (this.emptyPromptEl) this.emptyPromptEl.hidden = true;
      this.video.hidden = false;
      this.video.muted = true;

      const srcChanged = this._currentSrc !== targetSrc;
      if (srcChanged) {
        this._currentSrc = targetSrc;
        this.video.preload = 'auto';
        this.video.setAttribute('src', targetSrc);
        applyRateToVideo(this.video, targetRate);
        this.video.load();
      }

      if (shouldReset) {
        this.reset(false);
      }

      this._applyPlaybackRate();
      this._renderHud();
      this._emitState();

      if (autoPlay) {
        this.play();
      }
    }

    _computeTargetPlaybackRate() {
      return computeSafePlaybackRate(this.lengthCm, this.frequency, this.slowFactor);
    }

    _applyPlaybackRate() {
      if (!this.isReady) return;
      const rate = this._computeTargetPlaybackRate();
      applyRateToVideo(this.video, rate);

      const isRealtime = this.slowFactor === 1;
      this.stageEl.classList.toggle('is-realtime-blur', isRealtime);
      if (this.blurOverlayEl) {
        this.blurOverlayEl.hidden = !isRealtime;
      }
    }

    setSlowFactor(factor) {
      const parsed = Number(factor);
      if (!ALLOWED_SLOW_FACTORS.includes(parsed)) return;

      const wasRealtime = this.slowFactor === 1;
      this.slowFactor = parsed;

      if (this.isReady) {
        this._applyPlaybackRate();
        if (wasRealtime && parsed > 1) {
          const spec = getSpec(this.lengthCm);
          this._completedLoops = Math.floor(this.liveCycles / spec.cyclesPerLoop);
          const remCycles = this.liveCycles - this._completedLoops * spec.cyclesPerLoop;
          const targetTime = remCycles * spec.tClip;
          try {
            this.video.currentTime = Math.min(spec.exactDuration - 0.001, Math.max(0, targetTime));
          } catch (_err) {
            // 忽略未就绪
          }
          this._lastVideoTime = this.video.currentTime || 0;
        }
      }

      this._renderHud();
      this._emitState();
    }

    setTimeUnit(unit) {
      this.timeUnit = unit === 's' ? 's' : 'ms';
      this._renderHud();
    }

    play() {
      if (!this.isReady) return;

      this.isFrozenAt100ms = false;
      if (this.freezeBannerEl) {
        this.freezeBannerEl.hidden = true;
      }

      this._applyPlaybackRate();
      this._lastVideoTime = this.video.currentTime || 0;
      this._lastPerfTs = performance.now();
      this.isPlaying = true;

      const playPromise = this.video.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            this._applyPlaybackRate();
          })
          .catch(() => {
            this.isPlaying = false;
            this._stopLoop();
            this._emitState();
          });
      }

      this._startLoop();
      this._emitState();
    }

    pause() {
      if (!this.isReady) return;
      this.isPlaying = false;
      this.freezeTargetMs = null;
      this.video.pause();
      this._stopLoop();
      this._renderHud();
      this._emitState();
    }

    togglePlay() {
      if (!this.isReady) return;
      if (this.isPlaying) {
        this.pause();
      } else {
        if (this.isFrozenAt100ms) {
          this.reset(false);
        }
        this.play();
      }
    }

    reset(keepPlaying) {
      if (!this.isReady) return;
      this.realTimeMs = 0;
      this.liveCycles = 0;
      this._completedLoops = 0;
      this.freezeTargetMs = null;
      this.isFrozenAt100ms = false;

      if (this.freezeBannerEl) {
        this.freezeBannerEl.hidden = true;
      }

      try {
        this.video.currentTime = 0;
      } catch (_err) {
        // 忽略未就绪
      }
      this._lastVideoTime = 0;
      this._lastPerfTs = performance.now();

      if (!keepPlaying) {
        this.isPlaying = false;
        this.video.pause();
        this._stopLoop();
      }

      this._renderHud();
      this._emitState();
    }

    runFreeze100msWindow() {
      if (!this.isReady) return;
      if (this.slowFactor === 1) {
        this.setSlowFactor(DEFAULT_SLOW_FACTOR);
      }
      this.reset(false);
      this.freezeTargetMs = 100.0;
      this.play();
    }

    _startLoop() {
      if (this._rafId !== null) return;
      this._rafId = requestAnimationFrame(this._boundTick);
    }

    _stopLoop() {
      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
    }

    _tick(nowTs) {
      if (!this.isPlaying || !this.isReady) {
        this._rafId = null;
        return;
      }

      const dtWallMs = Math.max(0, Math.min(120, nowTs - this._lastPerfTs));
      this._lastPerfTs = nowTs;
      const spec = getSpec(this.lengthCm);

      // 防御性校验：若浏览器悄悄复位 playbackRate，立即纠回
      const targetRate = this._computeTargetPlaybackRate();
      if (Math.abs((this.video.playbackRate || 1) - targetRate) > 0.01) {
        applyRateToVideo(this.video, targetRate);
      }

      if (this.slowFactor === 1) {
        this.realTimeMs += dtWallMs;
        this.liveCycles = this.frequency * (this.realTimeMs / 1000);
      } else {
        const curTime = this.video.currentTime || 0;
        const vidDur = (this.video.duration && Number.isFinite(this.video.duration))
          ? this.video.duration
          : spec.exactDuration;

        if (this._lastVideoTime > vidDur * 0.6 && curTime < vidDur * 0.4) {
          this._completedLoops += 1;
        }
        this._lastVideoTime = curTime;

        const totalVideoSec = this._completedLoops * spec.exactDuration + curTime;
        this.liveCycles = totalVideoSec / spec.tClip;
        this.realTimeMs = (this.liveCycles / this.frequency) * 1000;
      }

      if (this.freezeTargetMs !== null && this.realTimeMs >= this.freezeTargetMs) {
        const targetCycles = this.frequency * (this.freezeTargetMs / 1000);
        this.realTimeMs = this.freezeTargetMs;
        this.liveCycles = targetCycles;
        this.freezeTargetMs = null;
        this.isFrozenAt100ms = true;
        this.isPlaying = false;
        this.video.pause();

        const exactPhaseSec = (targetCycles * spec.tClip) % spec.exactDuration;
        try {
          this.video.currentTime = exactPhaseSec;
        } catch (_err) {
          // 忽略
        }
        this._completedLoops = Math.floor(targetCycles / spec.cyclesPerLoop);
        this._lastVideoTime = exactPhaseSec;

        this._stopLoop();
        if (this.freezeBannerEl) {
          this.freezeBannerEl.hidden = false;
        }
        this._renderHud();
        this._emitState();
        return;
      }

      this._renderHud();
      this._rafId = requestAnimationFrame(this._boundTick);
    }

    _renderHud() {
      if (!this.isReady) {
        this.hudTimeValEl.textContent = '--';
        this.hudTimeUnitEl.textContent = this.timeUnit;
        this.hudCycleEl.textContent = '--';
        if (this.hudFreqEl) this.hudFreqEl.textContent = '等待数据';
        if (this.modeBadgeEl) {
          this.modeBadgeEl.textContent = '等待上传视频';
          this.modeBadgeEl.classList.remove('badge-live');
        }
        return;
      }

      if (this.timeUnit === 'ms') {
        this.hudTimeValEl.textContent = this.realTimeMs.toFixed(1);
        this.hudTimeUnitEl.textContent = 'ms';
      } else {
        this.hudTimeValEl.textContent = (this.realTimeMs / 1000).toFixed(3);
        this.hudTimeUnitEl.textContent = 's';
      }

      this.hudCycleEl.textContent = this.liveCycles.toFixed(1);
      if (this.hudFreqEl) {
        const visualPerSec = this.slowFactor === 1 ? this.frequency : (this.frequency / this.slowFactor);
        this.hudFreqEl.textContent = this.slowFactor === 1
          ? `${this.frequency.toFixed(1)} 次/秒`
          : `${this.frequency.toFixed(1)} Hz · 画面约 ${visualPerSec.toFixed(1)} 次/秒`;
      }

      if (this.modeBadgeEl) {
        const speedText = this.slowFactor === 1 ? '原速对比' : `慢放 ${this.slowFactor} 倍`;
        let stateText = '就绪';
        if (this.isFrozenAt100ms) {
          stateText = '已定格 100 ms';
        } else if (this.freezeTargetMs !== null && this.isPlaying) {
          stateText = '100 ms 计数中';
        } else if (this.isPlaying) {
          stateText = '播放中';
        }
        this.modeBadgeEl.textContent = `${speedText} · ${stateText}`;
        this.modeBadgeEl.classList.add('badge-live');
      }
    }

    _emitState() {
      this.onStateChange({
        isReady: this.isReady,
        isPlaying: this.isPlaying,
        slowFactor: this.slowFactor,
        isRunningFreeze100ms: this.freezeTargetMs !== null && this.isPlaying,
        isFrozenAt100ms: this.isFrozenAt100ms,
        realTimeMs: this.realTimeMs,
        liveCycles: this.liveCycles
      });
    }
  }

  /**
   * 四长度同屏同步慢放对比引擎
   */
  class MultiCompareSyncEngine {
    constructor(options) {
      this.timerValEl = options.timerValEl;
      this.timerUnitEl = options.timerUnitEl;
      this.onStateChange = options.onStateChange || function () {};

      this.slowFactor = DEFAULT_SLOW_FACTOR; // 20 | 30 | 50
      this.timeUnit = 'ms';
      this.isPlaying = false;
      this.elapsedRealMs = 0;

      this._rafId = null;
      this._lastPerfTs = 0;
      this._boundTick = this._tick.bind(this);

      // lanes: { 5: {...}, 10: {...}, 15: {...}, 20: {...} }
      this.lanes = {};
      [5, 10, 15, 20].forEach((len) => {
        const laneEls = options.lanes[len];
        const lane = {
          lengthCm: len,
          active: false,
          frequency: 0,
          currentSrc: '',
          completedLoops: 0,
          lastVideoTime: 0,
          liveCycles: 0,
          tileEl: laneEls.tileEl,
          videoEl: laneEls.videoEl,
          emptyEl: laneEls.emptyEl,
          metaEl: laneEls.metaEl,
          countEl: laneEls.countEl,
          rateTextEl: laneEls.rateTextEl
        };
        this.lanes[len] = lane;

        const enforce = () => {
          if (!lane.active) return;
          const r = computeSafePlaybackRate(len, lane.frequency, this.slowFactor);
          applyRateToVideo(lane.videoEl, r);
        };
        lane.videoEl.addEventListener('loadedmetadata', () => {
          enforce();
          lane.lastVideoTime = lane.videoEl.currentTime || 0;
        });
        lane.videoEl.addEventListener('canplay', enforce);
        lane.videoEl.addEventListener('play', enforce);
        lane.videoEl.addEventListener('playing', enforce);
      });
    }

    /**
     * 更新 4 路对应的数据记录（recordByLength = { 5: rec|null, 10: rec|null, ... }）
     */
    setLaneRecords(recordByLength) {
      const wasPlaying = this.isPlaying;
      if (wasPlaying) {
        this.pause();
      }

      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        const rec = recordByLength[len] || null;
        if (!rec) {
          lane.active = false;
          lane.frequency = 0;
          lane.liveCycles = 0;
          lane.completedLoops = 0;
          lane.videoEl.pause();
          lane.videoEl.hidden = true;
          lane.videoEl.removeAttribute('src');
          lane.currentSrc = '';
          lane.emptyEl.hidden = false;
          lane.tileEl.classList.add('is-lane-empty');
          lane.metaEl.textContent = '暂未上传';
          lane.countEl.textContent = '--';
          lane.rateTextEl.textContent = '--';
          return;
        }

        const profile = global.AudioAnalyzer.getProfile(len);
        const rate = computeSafePlaybackRate(len, rec.frequency, this.slowFactor);
        lane.active = true;
        lane.frequency = rec.frequency;
        lane.liveCycles = 0;
        lane.completedLoops = 0;
        lane.lastVideoTime = 0;
        lane.tileEl.classList.remove('is-lane-empty');
        lane.emptyEl.hidden = true;
        lane.videoEl.hidden = false;
        lane.videoEl.muted = true;

        if (lane.currentSrc !== profile.videoSrc) {
          lane.currentSrc = profile.videoSrc;
          lane.videoEl.preload = 'auto';
          lane.videoEl.setAttribute('src', profile.videoSrc);
          applyRateToVideo(lane.videoEl, rate);
          lane.videoEl.load();
        } else {
          applyRateToVideo(lane.videoEl, rate);
          try { lane.videoEl.currentTime = 0; } catch (_e) {}
        }

        lane.metaEl.textContent = `${rec.groupName} · ${rec.pitchLabel} · ${rec.frequency.toFixed(1)} Hz`;
        lane.countEl.textContent = '0.0';
        lane.rateTextEl.textContent = `画面约 ${(rec.frequency / this.slowFactor).toFixed(2)} 次/秒`;
      });

      this.elapsedRealMs = 0;
      this._renderTimer();
      this._emitState();
    }

    hasActiveLanes() {
      return [5, 10, 15, 20].some((len) => this.lanes[len].active);
    }

    setSlowFactor(factor) {
      const parsed = Number(factor);
      if (![20, 30, 50].includes(parsed)) return;
      this.slowFactor = parsed;

      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        if (!lane.active) return;
        const r = computeSafePlaybackRate(len, lane.frequency, this.slowFactor);
        applyRateToVideo(lane.videoEl, r);
        lane.rateTextEl.textContent = `画面约 ${(lane.frequency / this.slowFactor).toFixed(2)} 次/秒`;
      });

      this._emitState();
    }

    setTimeUnit(unit) {
      this.timeUnit = unit === 's' ? 's' : 'ms';
      this._renderTimer();
    }

    play() {
      if (!this.hasActiveLanes()) return;
      this.isPlaying = true;
      this._lastPerfTs = performance.now();

      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        if (!lane.active) return;
        const r = computeSafePlaybackRate(len, lane.frequency, this.slowFactor);
        applyRateToVideo(lane.videoEl, r);
        lane.lastVideoTime = lane.videoEl.currentTime || 0;
        const p = lane.videoEl.play();
        if (p && typeof p.then === 'function') {
          p.then(() => applyRateToVideo(lane.videoEl, r)).catch(() => {});
        }
      });

      if (this._rafId === null) {
        this._rafId = requestAnimationFrame(this._boundTick);
      }
      this._emitState();
    }

    pause() {
      this.isPlaying = false;
      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        if (lane.active) {
          lane.videoEl.pause();
        }
      });
      this._emitState();
    }

    togglePlay() {
      if (this.isPlaying) {
        this.pause();
      } else {
        this.play();
      }
    }

    reset() {
      this.pause();
      this.elapsedRealMs = 0;
      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        if (!lane.active) return;
        lane.completedLoops = 0;
        lane.lastVideoTime = 0;
        lane.liveCycles = 0;
        try { lane.videoEl.currentTime = 0; } catch (_e) {}
        lane.countEl.textContent = '0.0';
      });
      this._renderTimer();
      this._emitState();
    }

    _tick(nowTs) {
      if (!this.isPlaying) {
        this._rafId = null;
        return;
      }

      const dtWallMs = Math.max(0, Math.min(120, nowTs - this._lastPerfTs));
      this._lastPerfTs = nowTs;
      this.elapsedRealMs += dtWallMs / this.slowFactor;
      this._renderTimer();

      [5, 10, 15, 20].forEach((len) => {
        const lane = this.lanes[len];
        if (!lane.active) return;

        const spec = getSpec(len);
        const targetRate = computeSafePlaybackRate(len, lane.frequency, this.slowFactor);
        if (Math.abs((lane.videoEl.playbackRate || 1) - targetRate) > 0.01) {
          applyRateToVideo(lane.videoEl, targetRate);
        }

        const curTime = lane.videoEl.currentTime || 0;
        const vidDur = (lane.videoEl.duration && Number.isFinite(lane.videoEl.duration))
          ? lane.videoEl.duration
          : spec.exactDuration;

        if (lane.lastVideoTime > vidDur * 0.6 && curTime < vidDur * 0.4) {
          lane.completedLoops += 1;
        }
        lane.lastVideoTime = curTime;

        const totalVideoSec = lane.completedLoops * spec.exactDuration + curTime;
        lane.liveCycles = totalVideoSec / spec.tClip;
        lane.countEl.textContent = lane.liveCycles.toFixed(1);
      });

      this._rafId = requestAnimationFrame(this._boundTick);
    }

    _renderTimer() {
      if (!this.timerValEl) return;
      if (this.timeUnit === 'ms') {
        this.timerValEl.textContent = this.elapsedRealMs.toFixed(1);
        if (this.timerUnitEl) this.timerUnitEl.textContent = 'ms';
      } else {
        this.timerValEl.textContent = (this.elapsedRealMs / 1000).toFixed(3);
        if (this.timerUnitEl) this.timerUnitEl.textContent = 's';
      }
    }

    _emitState() {
      this.onStateChange({
        isPlaying: this.isPlaying,
        slowFactor: this.slowFactor,
        hasActiveLanes: this.hasActiveLanes()
      });
    }
  }

  global.VideoSync = {
    DEFAULT_SLOW_FACTOR: DEFAULT_SLOW_FACTOR,
    VIDEO_SPECS: VIDEO_SPECS,
    getSpec: getSpec,
    computeSafePlaybackRate: computeSafePlaybackRate,
    SlowMotionSyncEngine: SlowMotionSyncEngine,
    MultiCompareSyncEngine: MultiCompareSyncEngine
  };
})(window);
