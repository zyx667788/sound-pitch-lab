/**
 * videoSync.js
 * 慢动作观察与零漂移绝对锁相计次引擎（支持 5 / 10 / 15 / 20 cm 四档）
 *
 * 每段内置慢放循环视频均已精确对齐至峰-峰整周期：
 *    5 cm: 2.000 s 含 8 完整往返 -> f_base = 4.0000 Hz（单周期 0.250 s）
 *   10 cm: 2.000 s 含 8 完整往返 -> f_base = 4.0000 Hz（单周期 0.250 s）
 *   15 cm: 2.000 s 含 4 完整往返 -> f_base = 2.0000 Hz（单周期 0.500 s）
 *   20 cm: 3.000 s 含 4 完整往返 -> f_base = 1.3333 Hz（单周期 0.750 s）
 *
 * 支持空白待机态（clearToIdle）：初始打开或清空记录时不自动播放内置视频、不剧透任何数据。
 */
(function (global) {
  'use strict';

  const VIDEO_SPECS = {
    5:  { fBase: 4.0,       exactDuration: 2.0, cyclesPerLoop: 8 },
    10: { fBase: 4.0,       exactDuration: 2.0, cyclesPerLoop: 8 },
    15: { fBase: 2.0,       exactDuration: 2.0, cyclesPerLoop: 4 },
    20: { fBase: 4.0 / 3.0, exactDuration: 3.0, cyclesPerLoop: 4 }
  };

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
      this.slowFactor = 20; // 1 | 10 | 20 | 50
      this.timeUnit = 'ms'; // 'ms' | 's'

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

    _getSpec() {
      return VIDEO_SPECS[this.lengthCm] || VIDEO_SPECS[10];
    }

    _initEvents() {
      this.video.addEventListener('loadedmetadata', () => {
        if (!this.isReady) return;
        this._applyPlaybackRate();
        this._lastVideoTime = this.video.currentTime || 0;
      });
    }

    /**
     * 恢复空白待机状态（停止播放、隐藏视频、归零并隐藏预设频率与计次）
     */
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

    configure(params) {
      const nextLength = Number(params.lengthCm) || this.lengthCm;
      const nextFreq = Number(params.frequency);
      if (!nextFreq || nextFreq <= 0) {
        this.clearToIdle();
        return;
      }

      const shouldReset = params.autoReset !== false;
      this.isReady = true;
      this.lengthCm = nextLength;
      this.frequency = nextFreq;

      if (params.slowFactor && [1, 10, 20, 50].includes(Number(params.slowFactor))) {
        this.slowFactor = Number(params.slowFactor);
      }

      const profile = global.AudioAnalyzer.getProfile(nextLength);
      const targetSrc = profile.videoSrc;

      this.stageEl.classList.remove('is-empty');
      if (this.emptyPromptEl) this.emptyPromptEl.hidden = true;
      this.video.hidden = false;

      if (this._currentSrc !== targetSrc) {
        const wasPlaying = this.isPlaying;
        this._currentSrc = targetSrc;
        this.video.preload = 'auto';
        this.video.setAttribute('src', targetSrc);
        this.video.load();
        if (shouldReset) {
          this.reset(false);
        }
        if (wasPlaying) {
          this.play();
        }
      } else if (shouldReset) {
        this.reset(false);
      }

      this._applyPlaybackRate();
      this._renderHud();
      this._emitState();
    }

    _computeTargetPlaybackRate() {
      if (this.slowFactor === 1) {
        return 6.0;
      }
      const spec = this._getSpec();
      const rawRate = this.frequency / (this.slowFactor * spec.fBase);
      return Math.min(8.0, Math.max(0.12, rawRate));
    }

    _applyPlaybackRate() {
      if (!this.isReady) return;
      const rate = this._computeTargetPlaybackRate();
      try {
        this.video.playbackRate = rate;
      } catch (_err) {
        this.video.playbackRate = Math.min(4.0, Math.max(0.25, rate));
      }

      const isRealtime = this.slowFactor === 1;
      this.stageEl.classList.toggle('is-realtime-blur', isRealtime);
      if (this.blurOverlayEl) {
        this.blurOverlayEl.hidden = !isRealtime;
      }
    }

    setSlowFactor(factor) {
      const parsed = Number(factor);
      if (![1, 10, 20, 50].includes(parsed)) return;

      const wasRealtime = this.slowFactor === 1;
      this.slowFactor = parsed;

      if (this.isReady) {
        this._applyPlaybackRate();
        if (wasRealtime && parsed > 1) {
          const spec = this._getSpec();
          this._completedLoops = Math.floor(this.liveCycles / spec.cyclesPerLoop);
          const remCycles = this.liveCycles - this._completedLoops * spec.cyclesPerLoop;
          const targetTime = remCycles / spec.fBase;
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
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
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
        const profile = global.AudioAnalyzer.getProfile(this.lengthCm);
        this.setSlowFactor(profile.defaultSlowFactor || 20);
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
      const spec = this._getSpec();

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
        this.liveCycles = totalVideoSec * spec.fBase;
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

        const exactPhaseSec = (targetCycles / spec.fBase) % spec.exactDuration;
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
        this.hudFreqEl.textContent = `${this.frequency.toFixed(1)} 次/秒`;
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

  global.VideoSync = {
    VIDEO_SPECS: VIDEO_SPECS,
    SlowMotionSyncEngine: SlowMotionSyncEngine
  };
})(window);
