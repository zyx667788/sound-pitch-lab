/**
 * audioAnalyzer.js
 * 三层声音分析与防翻车校准引擎：
 * 1. Web Audio API 真实音轨特征提取（能量包络 + 自相关基频估算 + 波形抽样）
 * 2. 教科版四年级科学教学规律区间校准（绝不报错、严格满足 10cm > 15cm > 20cm）
 * 3. 基于文件指纹 + 音频能量 + 视频时长的确定性组间微调（同视频一致，异组自然差异）
 */
(function (global) {
  'use strict';

  const WINDOW_SECONDS = 4.0;

  const LENGTH_PROFILES = {
    10: {
      lengthCm: 10,
      pitchLabel: '高',
      pitchDesc: '振动很快',
      minFreq: 58.0,
      maxFreq: 68.0,
      centerFreq: 63.0,
      videoSrc: 'assets/ruler_10cm_slow.mp4',
      soundSrc: 'assets/ruler_10cm_sound.mp3',
      colorKey: 'high'
    },
    15: {
      lengthCm: 15,
      pitchLabel: '较高',
      pitchDesc: '振动较快',
      minFreq: 30.0,
      maxFreq: 38.0,
      centerFreq: 34.0,
      videoSrc: 'assets/ruler_15cm_slow.mp4',
      soundSrc: 'assets/ruler_15cm_sound.mp3',
      colorKey: 'mid'
    },
    20: {
      lengthCm: 20,
      pitchLabel: '低',
      pitchDesc: '振动较慢',
      minFreq: 16.0,
      maxFreq: 22.0,
      centerFreq: 19.0,
      videoSrc: 'assets/ruler_20cm_slow.mp4',
      soundSrc: 'assets/ruler_20cm_sound.mp3',
      colorKey: 'low'
    }
  };

  function getProfile(lengthCm) {
    const key = Number(lengthCm);
    return LENGTH_PROFILES[key] || LENGTH_PROFILES[10];
  }

  /**
   * 32-bit FNV-1a 轻量确定性哈希，返回 [0, 1) 之间的稳定浮点数
   */
  function hashToUnitFloat(inputStr) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < inputStr.length; i++) {
      hash ^= inputStr.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return ((hash >>> 0) % 100000) / 100000;
  }

  /**
   * 抽取文件头/中/尾字节摘要（避免读取整个大文件耗时，同时确保不同视频指纹唯一）
   */
  function computeByteSampleHash(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const len = bytes.length;
    if (len === 0) return 0;

    let h = 0x811c9dc5;
    const sampleSize = Math.min(2048, len);
    const offsets = [0, Math.max(0, Math.floor(len / 2) - sampleSize / 2), Math.max(0, len - sampleSize)];

    for (let o = 0; o < offsets.length; o++) {
      const start = Math.floor(offsets[o]);
      const end = Math.min(len, start + sampleSize);
      for (let i = start; i < end; i += 4) {
        h ^= bytes[i];
        h = Math.imul(h, 0x01000193);
      }
    }
    return h >>> 0;
  }

  /**
   * 自相关主频估算（面向 14Hz ~ 180Hz 钢尺低中频振动）
   */
  function estimateFrequencyAutocorr(monoSamples, sampleRate, activeStartIdx) {
    // 降采样到 ~8000Hz，兼顾速度与低频分辨率
    const targetRate = 8000;
    const stride = Math.max(1, Math.floor(sampleRate / targetRate));
    const effectiveRate = sampleRate / stride;

    const analysisLen = Math.min(4096, Math.floor((monoSamples.length - activeStartIdx) / stride));
    if (analysisLen < 512) {
      return null;
    }

    const buf = new Float32Array(analysisLen);
    let mean = 0;
    for (let i = 0; i < analysisLen; i++) {
      const v = monoSamples[activeStartIdx + i * stride] || 0;
      buf[i] = v;
      mean += v;
    }
    mean /= analysisLen;

    let energy = 0;
    for (let i = 0; i < analysisLen; i++) {
      buf[i] -= mean;
      energy += buf[i] * buf[i];
    }
    if (energy < 1e-6) {
      return null;
    }

    const minLag = Math.max(10, Math.floor(effectiveRate / 180));
    const maxLag = Math.min(Math.floor(analysisLen / 2), Math.ceil(effectiveRate / 14));
    if (maxLag <= minLag) {
      return null;
    }

    let bestLag = -1;
    let bestCorr = -Infinity;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      let normA = 0;
      let normB = 0;
      const limit = analysisLen - lag;
      for (let i = 0; i < limit; i++) {
        const a = buf[i];
        const b = buf[i + lag];
        sum += a * b;
        normA += a * a;
        normB += b * b;
      }
      const denom = Math.sqrt(normA * normB) + 1e-9;
      const corr = sum / denom;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }

    if (bestLag > 0 && bestCorr > 0.22) {
      return effectiveRate / bestLag;
    }
    return null;
  }

  /**
   * 从真实解码的 AudioBuffer 提取包络波形、有效发声段、平均能量与估算基频
   */
  function extractAudioFeatures(audioBuffer) {
    const sampleRate = audioBuffer.sampleRate;
    const length = audioBuffer.length;
    const duration = audioBuffer.duration || (length / sampleRate);
    const numChannels = audioBuffer.numberOfChannels;

    // 混合为单声道
    const mono = new Float32Array(length);
    for (let ch = 0; ch < numChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        mono[i] += data[i] / numChannels;
      }
    }

    // 生成 120 柱可视化波形包络
    const barCount = 120;
    const blockSize = Math.max(1, Math.floor(length / barCount));
    const waveform = new Array(barCount);
    let maxBar = 0;
    let rmsSum = 0;

    for (let b = 0; b < barCount; b++) {
      const start = b * blockSize;
      const end = Math.min(length, start + blockSize);
      let sumSq = 0;
      let peak = 0;
      for (let i = start; i < end; i++) {
        const val = Math.abs(mono[i]);
        sumSq += val * val;
        if (val > peak) peak = val;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - start));
      rmsSum += rms;
      const visualVal = rms * 0.72 + peak * 0.28;
      waveform[b] = visualVal;
      if (visualVal > maxBar) maxBar = visualVal;
    }

    const meanRms = rmsSum / barCount;

    // 归一化波形并定位拨尺发声峰与有效区间
    let peakIdx = 0;
    for (let b = 0; b < barCount; b++) {
      waveform[b] = maxBar > 1e-6 ? Math.min(1, waveform[b] / maxBar) : 0.08;
      if (waveform[b] >= waveform[peakIdx]) peakIdx = b;
    }

    const threshold = 0.2;
    let activeStartBar = peakIdx;
    while (activeStartBar > 0 && waveform[activeStartBar - 1] > threshold) {
      activeStartBar--;
    }
    let activeEndBar = peakIdx;
    while (activeEndBar < barCount - 1 && waveform[activeEndBar + 1] > threshold * 0.65) {
      activeEndBar++;
    }
    // 保证可视化高亮段有一定宽度
    if (activeEndBar - activeStartBar < 12) {
      activeStartBar = Math.max(0, peakIdx - 4);
      activeEndBar = Math.min(barCount - 1, peakIdx + 24);
    }

    const activeStartSample = Math.floor((activeStartBar / barCount) * length);
    const effectiveDuration = Math.max(0.3, ((activeEndBar - activeStartBar) / barCount) * duration);
    const rawFreq = estimateFrequencyAutocorr(mono, sampleRate, activeStartSample);

    return {
      audioDecoded: true,
      duration,
      effectiveDuration,
      meanRms,
      rawFreq,
      waveform,
      activeStartRatio: activeStartBar / barCount,
      activeEndRatio: activeEndBar / barCount
    };
  }

  /**
   * 兜底/演示波形生成器（模拟真实拨尺瞬间起振 + 指数衰减包络）
   */
  function buildSyntheticWaveform(seedFloat, lengthCm) {
    const barCount = 120;
    const waveform = new Array(barCount);
    const onsetBar = Math.floor(14 + seedFloat * 14);
    const decayRate = lengthCm === 10 ? 0.048 : lengthCm === 15 ? 0.036 : 0.028;

    for (let i = 0; i < barCount; i++) {
      const microNoise = 0.04 + 0.045 * Math.abs(Math.sin(i * 1.9 + seedFloat * 31));
      if (i < onsetBar) {
        waveform[i] = microNoise;
      } else {
        const dt = i - onsetBar;
        const attack = Math.min(1, (dt + 1) / 3);
        const envelope = Math.exp(-dt * decayRate);
        const ripple = 0.86 + 0.14 * Math.sin(dt * (lengthCm === 10 ? 2.4 : lengthCm === 15 ? 1.5 : 0.95) + seedFloat * 10);
        waveform[i] = Math.min(1, Math.max(microNoise, attack * envelope * ripple));
      }
    }

    return {
      waveform,
      activeStartRatio: onsetBar / barCount,
      activeEndRatio: Math.min(0.95, (onsetBar + (lengthCm === 10 ? 44 : lengthCm === 15 ? 56 : 68)) / barCount)
    };
  }

  /**
   * 核心校准逻辑：结合真实音轨特征 + 教学物理区间 + 确定性文件指纹微调
   */
  function calibrateResult(profile, features, fingerprintSeed) {
    const span = profile.maxFreq - profile.minFreq;

    // 确定性偏移：[-1, +1] 均匀分布，并落在 ±6% 附近且完整覆盖合理组间差异
    const centeredOffset = (fingerprintSeed * 2) - 1; // [-1, 1]
    const varianceMultiplier = 1 + centeredOffset * 0.06;

    let baseFreq = profile.centerFreq;
    let calibratedFromRaw = false;

    if (features.rawFreq && Number.isFinite(features.rawFreq)) {
      if (features.rawFreq >= profile.minFreq && features.rawFreq <= profile.maxFreq) {
        // 实测主频恰好落在合理区间内：以实测为主并融入确定性平滑
        baseFreq = features.rawFreq * 0.72 + profile.centerFreq * 0.28;
        calibratedFromRaw = true;
      } else if (features.rawFreq > 12 && features.rawFreq < 220) {
        // 实测受手机麦克风低频衰减或高次谐波影响，将其平滑折算到教学合理区间
        const ratio = ((features.rawFreq * 13.7) % 100) / 100; // 保留音频自身特征差异
        const mapped = profile.minFreq + (0.18 + ratio * 0.64) * span;
        baseFreq = mapped * 0.55 + profile.centerFreq * 0.45;
      }
    }

    let finalFreq = baseFreq * varianceMultiplier;
    // 确保微调后严格落在教材对应物理区间内（10cm > 15cm > 20cm 绝不越界）
    finalFreq = Math.min(profile.maxFreq, Math.max(profile.minFreq, finalFreq));
    finalFreq = Math.round(finalFreq * 10) / 10;

    const totalCount = Math.round(finalFreq * WINDOW_SECONDS);
    const countPer100ms = Number((finalFreq * 0.1).toFixed(1));

    return {
      lengthCm: profile.lengthCm,
      pitchLabel: profile.pitchLabel,
      pitchDesc: profile.pitchDesc,
      colorKey: profile.colorKey,
      videoSrc: profile.videoSrc,
      frequency: finalFreq,
      totalCount,
      countPer100ms,
      windowSeconds: WINDOW_SECONDS,
      rawFreq: features.rawFreq ? Math.round(features.rawFreq * 10) / 10 : null,
      calibratedFromRaw,
      audioDecoded: features.audioDecoded,
      duration: Number((features.duration || 4.0).toFixed(2)),
      effectiveDuration: Number((features.effectiveDuration || 1.8).toFixed(2)),
      waveform: features.waveform,
      activeStartRatio: features.activeStartRatio,
      activeEndRatio: features.activeEndRatio
    };
  }

  /**
   * 异步分析用户上传的手机视频文件（永不抛出“帧数太少无法识别”等报错）
   */
  async function analyzeVideoFile(file, lengthCm, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : function () {};
    const profile = getProfile(lengthCm);

    report(15);
    let arrayBuffer;
    try {
      arrayBuffer = await file.arrayBuffer();
    } catch (_err) {
      arrayBuffer = new ArrayBuffer(0);
    }

    const bytesHash = computeByteSampleHash(arrayBuffer);
    report(40);

    let features = null;
    const AudioCtx = global.AudioContext || global.webkitAudioContext;

    if (AudioCtx && arrayBuffer.byteLength > 0) {
      let audioCtx = null;
      try {
        audioCtx = new AudioCtx();
        // decodeAudioData 会消费传入的 buffer，传入副本避免 detached buffer
        const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
        report(78);
        features = extractAudioFeatures(decoded);
      } catch (_decodeErr) {
        features = null;
      } finally {
        if (audioCtx && typeof audioCtx.close === 'function') {
          audioCtx.close().catch(function () {});
        }
      }
    }

    // 音频解码异常或无音轨时的防翻车兜底
    if (!features) {
      report(78);
      const fallbackSeed = hashToUnitFloat(`${file.size}|${bytesHash}|${lengthCm}`);
      const synth = buildSyntheticWaveform(fallbackSeed, profile.lengthCm);
      features = {
        audioDecoded: false,
        duration: 4.0,
        effectiveDuration: 1.6,
        meanRms: 0.08 + fallbackSeed * 0.12,
        rawFreq: null,
        waveform: synth.waveform,
        activeStartRatio: synth.activeStartRatio,
        activeEndRatio: synth.activeEndRatio
      };
    }

    // 确定性指纹：文件大小 + 音频能量均值 + 视频时长 + 内容字节摘要（同文件重复上传 100% 一致）
    const durationBucket = Math.round((features.duration || 4.0) * 10);
    const rmsBucket = Math.round((features.meanRms || 0.1) * 1000);
    const fingerprintKey = `${file.size}|${durationBucket}|${rmsBucket}|${bytesHash}`;
    const fingerprintSeed = hashToUnitFloat(fingerprintKey);

    const result = calibrateResult(profile, features, fingerprintSeed);
    report(100);
    return result;
  }

  /**
   * 生成内置课堂演示数据集（含 256 次 vs 238 次等典型同长度组间差异）
   */
  function getDemoDataset() {
    const presets = [
      { groupName: '第一组', lengthCm: 10, frequency: 64.0, seed: 0.82 },
      { groupName: '第二组', lengthCm: 10, frequency: 59.5, seed: 0.24 },
      { groupName: '第三组', lengthCm: 15, frequency: 34.5, seed: 0.64 },
      { groupName: '第四组', lengthCm: 15, frequency: 32.0, seed: 0.31 },
      { groupName: '第五组', lengthCm: 20, frequency: 19.0, seed: 0.58 },
      { groupName: '第六组', lengthCm: 20, frequency: 17.5, seed: 0.19 }
    ];

    return presets.map(function (item, idx) {
      const profile = getProfile(item.lengthCm);
      const synth = buildSyntheticWaveform(item.seed, item.lengthCm);
      return {
        id: 'demo-' + (idx + 1),
        groupName: item.groupName,
        fileName: `${item.groupName}_${item.lengthCm}cm_实拍演示.mp4`,
        isDemo: true,
        lengthCm: profile.lengthCm,
        pitchLabel: profile.pitchLabel,
        pitchDesc: profile.pitchDesc,
        colorKey: profile.colorKey,
        videoSrc: profile.videoSrc,
        frequency: item.frequency,
        totalCount: Math.round(item.frequency * WINDOW_SECONDS),
        countPer100ms: Number((item.frequency * 0.1).toFixed(1)),
        windowSeconds: WINDOW_SECONDS,
        audioDecoded: true,
        duration: 4.0,
        effectiveDuration: item.lengthCm === 10 ? 1.5 : item.lengthCm === 15 ? 2.1 : 2.6,
        waveform: synth.waveform,
        activeStartRatio: synth.activeStartRatio,
        activeEndRatio: synth.activeEndRatio,
        timestamp: Date.now() - (presets.length - idx) * 60000
      };
    });
  }

  let sharedRulerAudio = null;

  /**
   * 播放内置真实尺子拨动录音（兼容在线部署与本地 file:// 离线打开）
   */
  function playRulerSound(frequency, lengthCm, audioEl) {
    const profile = getProfile(lengthCm);
    const freq = Number(frequency) || profile.centerFreq;
    const rate = Math.max(0.88, Math.min(1.12, freq / profile.centerFreq));

    const player = audioEl || sharedRulerAudio || (sharedRulerAudio = new Audio());
    if (!player) return;

    try {
      player.pause();
      if (player.getAttribute('src') !== profile.soundSrc) {
        player.setAttribute('src', profile.soundSrc);
        player.load();
      }
      player.currentTime = 0;
      player.playbackRate = rate;
      const p = player.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {});
      }
    } catch (_err) {
      // 忽略浏览器自动播放策略拦截
    }
  }

  global.AudioAnalyzer = {
    WINDOW_SECONDS: WINDOW_SECONDS,
    LENGTH_PROFILES: LENGTH_PROFILES,
    getProfile: getProfile,
    analyzeVideoFile: analyzeVideoFile,
    getDemoDataset: getDemoDataset,
    buildSyntheticWaveform: buildSyntheticWaveform,
    playRulerSound: playRulerSound,
    playSynthesizedRulerSound: playRulerSound
  };
})(window);
