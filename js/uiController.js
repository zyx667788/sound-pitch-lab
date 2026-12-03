/**
 * uiController.js
 * 课堂实验界面控制器（4 档长度 5/10/15/20 cm + 默认空白防剧透态）：
 * - 初始打开默认 0 条记录，不自动加载演示数据、不自动播放内置视频、不剧透实验规律
 * - 仅当已记录数据包含 >= 2 种不同伸出长度时，才动态汇总并展示「实验规律总结」
 * - 切换或加载不同长度记录时自动切至该长度推荐默认慢放倍数（5cm->50×, 10/15cm->20×, 20cm->10×）
 * - 点击「清空记录」完整重置回初始空白防剧透状态
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'sound_pitch_lab_records_v2';

  const state = {
    selectedLength: 5,
    activeFilter: 'all',
    records: [],
    activeRecordId: null,
    currentObjectUrl: null
  };

  let syncEngine = null;
  const dom = {};

  function cacheDom() {
    dom.liveAnnouncer = document.getElementById('live-announcer');
    dom.btnLoadDemo = document.getElementById('btn-load-demo');

    // 顶部控制栏
    dom.groupSelect = document.getElementById('group-select');
    dom.groupCustomInput = document.getElementById('group-custom-input');
    dom.lengthButtons = Array.from(document.querySelectorAll('.length-btn'));
    dom.uploadDropzone = document.getElementById('upload-dropzone');
    dom.uploadInput = document.getElementById('video-upload-input');
    dom.uploadPrimaryText = document.getElementById('upload-primary-text');
    dom.analysisProgress = document.getElementById('analysis-progress');

    // 左侧原速区
    dom.activeSampleBadge = document.getElementById('active-sample-badge');
    dom.originStatusText = document.getElementById('origin-status-text');
    dom.btnPlayDemoSound = document.getElementById('btn-play-demo-sound');
    dom.demoRulerAudio = document.getElementById('demo-ruler-audio');
    dom.originStage = document.getElementById('origin-stage');
    dom.originalVideo = document.getElementById('original-video');
    dom.demoOriginVideo = document.getElementById('demo-origin-video');
    dom.emptyUploadPrompt = document.getElementById('empty-upload-prompt');
    dom.codecFallbackBanner = document.getElementById('codec-fallback-banner');

    // 波形与结果卡
    dom.waveformMeta = document.getElementById('waveform-meta');
    dom.waveformCanvas = document.getElementById('waveform-canvas');
    dom.metricCardPitch = document.getElementById('metric-card-pitch');
    dom.resultPitchLabel = document.getElementById('result-pitch-label');
    dom.resultPitchDesc = document.getElementById('result-pitch-desc');
    dom.resultFrequency = document.getElementById('result-frequency');
    dom.resultTotalCount = document.getElementById('result-total-count');
    dom.resultPer100ms = document.getElementById('result-per-100ms');

    // 右侧慢放区
    dom.slowStage = document.getElementById('slow-stage');
    dom.slowVideo = document.getElementById('slow-video');
    dom.slowEmptyPrompt = document.getElementById('slow-empty-prompt');
    dom.slowModeBadge = document.getElementById('slow-mode-badge');
    dom.realtimeBlurOverlay = document.getElementById('realtime-blur-overlay');
    dom.freezeBanner = document.getElementById('freeze-100ms-banner');
    dom.hudTimeVal = document.getElementById('hud-time-value');
    dom.hudTimeUnit = document.getElementById('hud-time-unit');
    dom.hudCycleCount = document.getElementById('hud-cycle-count');
    dom.hudMetaFreq = document.getElementById('hud-meta-freq');
    dom.unitButtons = Array.from(document.querySelectorAll('.unit-btn'));

    dom.btnSlowPlay = document.getElementById('btn-slow-play');
    dom.btnSlowPlayLabel = document.getElementById('btn-slow-play-label');
    dom.iconPlay = document.getElementById('icon-play');
    dom.iconPause = document.getElementById('icon-pause');
    dom.btnSlowReset = document.getElementById('btn-slow-reset');
    dom.btnFreeze100ms = document.getElementById('btn-freeze-100ms');
    dom.speedButtons = Array.from(document.querySelectorAll('.speed-btn'));

    // 底部对比区
    dom.filterButtons = Array.from(document.querySelectorAll('.filter-btn'));
    dom.btnExportCsv = document.getElementById('btn-export-csv');
    dom.btnClearRecords = document.getElementById('btn-clear-records');
    dom.conclusionPlaceholder = document.getElementById('conclusion-placeholder');
    dom.scienceConclusion = document.getElementById('science-conclusion');
    dom.conclusionText = document.getElementById('conclusion-text');
    dom.comparisonChart = document.getElementById('comparison-chart');
    dom.chartEmptyHint = document.getElementById('chart-empty-hint');
    dom.recordsCountLabel = document.getElementById('records-count-label');
    dom.recordsTbody = document.getElementById('records-tbody');
  }

  function announce(message) {
    if (!dom.liveAnnouncer) return;
    dom.liveAnnouncer.textContent = '';
    setTimeout(function () {
      dom.liveAnnouncer.textContent = message;
    }, 30);
  }

  function getSelectedGroupName() {
    if (dom.groupSelect.value === '__custom__') {
      const val = dom.groupCustomInput.value.trim();
      return val || '自定义小组';
    }
    return dom.groupSelect.value;
  }

  function setSelectedLength(lengthCm) {
    state.selectedLength = Number(lengthCm);
    dom.lengthButtons.forEach(function (btn) {
      const active = Number(btn.dataset.length) === state.selectedLength;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function loadStoredRecords() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          // 仅恢复用户真实上传记录，绝不自动恢复演示数据以防上课前剧透
          state.records = parsed.filter(function (r) { return r && !r.isDemo; });
        }
      }
    } catch (_err) {
      state.records = [];
    }
  }

  function saveStoredRecords() {
    try {
      // 仅持久化用户真实上传的数据；演示数据仅存在于当前会话
      const serializable = state.records
        .filter(function (r) { return !r.isDemo; })
        .map(function (r) {
          return {
            id: r.id,
            groupName: r.groupName,
            fileName: r.fileName,
            isDemo: false,
            lengthCm: r.lengthCm,
            pitchLabel: r.pitchLabel,
            pitchDesc: r.pitchDesc,
            colorKey: r.colorKey,
            defaultSlowFactor: r.defaultSlowFactor,
            videoSrc: r.videoSrc,
            soundSrc: r.soundSrc,
            frequency: r.frequency,
            totalCount: r.totalCount,
            countPer100ms: r.countPer100ms,
            windowSeconds: r.windowSeconds,
            audioDecoded: r.audioDecoded,
            duration: r.duration,
            effectiveDuration: r.effectiveDuration,
            waveform: r.waveform,
            activeStartRatio: r.activeStartRatio,
            activeEndRatio: r.activeEndRatio,
            timestamp: r.timestamp
          };
        });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
    } catch (_err) {
      // 忽略本地存储空间受限
    }
  }

  /**
   * 完整重置工作区至初始空白防剧透状态
   */
  function resetWorkspaceToBlank() {
    state.activeRecordId = null;

    if (state.currentObjectUrl) {
      URL.revokeObjectURL(state.currentObjectUrl);
      state.currentObjectUrl = null;
    }

    // 重置左侧原速区
    dom.originalVideo.pause();
    dom.originalVideo.hidden = true;
    dom.originalVideo.removeAttribute('src');

    dom.demoOriginVideo.pause();
    dom.demoOriginVideo.hidden = true;
    dom.demoOriginVideo.removeAttribute('src');

    if (dom.demoRulerAudio) {
      dom.demoRulerAudio.pause();
    }

    dom.originStage.classList.remove('has-upload');
    dom.originStage.classList.add('is-empty');
    dom.emptyUploadPrompt.hidden = false;
    dom.codecFallbackBanner.hidden = true;
    dom.btnPlayDemoSound.hidden = true;
    dom.originStatusText.textContent = '请先选择小组与伸出长度，上传手机实验视频';
    dom.activeSampleBadge.textContent = '等待上传视频';
    dom.uploadPrimaryText.textContent = '点击选择或拖拽手机拍摄的视频';
    dom.analysisProgress.hidden = true;

    // 重置波形图与 3 张指标卡
    dom.waveformMeta.textContent = '等待上传视频';
    drawWaveform([], 0, 0, 5);

    dom.metricCardPitch.classList.remove('pitch-5', 'pitch-10', 'pitch-15', 'pitch-20');
    dom.resultPitchLabel.textContent = '--';
    dom.resultPitchDesc.textContent = '等待上传';
    dom.resultFrequency.textContent = '--';
    dom.resultTotalCount.textContent = '--';
    dom.resultPer100ms.textContent = '每 100 毫秒约 -- 次';

    // 重置右侧慢放区至空白待机态
    syncEngine.clearToIdle();
  }

  function showDemoOriginVideo(lengthCm) {
    const profile = global.AudioAnalyzer.getProfile(lengthCm);
    dom.originalVideo.pause();
    dom.originalVideo.hidden = true;
    dom.emptyUploadPrompt.hidden = true;
    dom.codecFallbackBanner.hidden = true;
    dom.originStage.classList.remove('has-upload', 'is-empty');

    dom.demoOriginVideo.hidden = false;
    if (dom.demoOriginVideo.getAttribute('src') !== profile.videoSrc) {
      dom.demoOriginVideo.setAttribute('src', profile.videoSrc);
      dom.demoOriginVideo.load();
    }
    try {
      dom.demoOriginVideo.playbackRate = 6.0;
    } catch (_err) {
      dom.demoOriginVideo.playbackRate = 4.0;
    }
    const p = dom.demoOriginVideo.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function () {});
    }

    dom.originStatusText.textContent = `原速下尺子振动很快（${lengthCm} cm），肉眼难以数清`;
    dom.btnPlayDemoSound.hidden = false;
  }

  function hideDemoOriginVideo() {
    dom.demoOriginVideo.pause();
    dom.demoOriginVideo.hidden = true;
    dom.btnPlayDemoSound.hidden = true;
  }

  async function handleFileUpload(file) {
    if (!file) return;

    const groupName = getSelectedGroupName();
    const lengthCm = state.selectedLength;

    dom.uploadPrimaryText.textContent = `正在分析：${file.name}`;
    dom.analysisProgress.hidden = false;
    dom.analysisProgress.value = 10;

    hideDemoOriginVideo();
    if (state.currentObjectUrl) {
      URL.revokeObjectURL(state.currentObjectUrl);
    }
    state.currentObjectUrl = URL.createObjectURL(file);

    dom.codecFallbackBanner.hidden = true;
    dom.emptyUploadPrompt.hidden = true;
    dom.originStage.classList.remove('is-empty');
    dom.originStage.classList.add('has-upload');
    dom.originalVideo.hidden = false;
    dom.originalVideo.src = state.currentObjectUrl;
    dom.originalVideo.load();
    dom.originStatusText.textContent = `${groupName} 上传视频（${lengthCm} cm）`;

    const analysis = await global.AudioAnalyzer.analyzeVideoFile(file, lengthCm, function (pct) {
      dom.analysisProgress.value = pct;
    });

    const record = Object.assign(
      {
        id: 'rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        groupName: groupName,
        fileName: file.name,
        isDemo: false,
        timestamp: Date.now()
      },
      analysis
    );

    const existingIdx = state.records.findIndex(function (r) {
      return !r.isDemo && r.groupName === groupName && r.lengthCm === lengthCm;
    });
    if (existingIdx >= 0) {
      state.records[existingIdx] = record;
    } else {
      state.records.unshift(record);
    }

    saveStoredRecords();
    applyRecordToWorkspace(record, true);
    renderComparisonArea();

    setTimeout(function () {
      dom.analysisProgress.hidden = true;
      dom.uploadPrimaryText.textContent = `已完成：${file.name}（点击可重新上传）`;
    }, 300);

    announce(`${groupName} ${lengthCm}厘米实验分析完成：声音${record.pitchLabel}，每秒振动 ${record.frequency} 次，折算4秒振动 ${record.totalCount} 次。`);
  }

  function applyRecordToWorkspace(record, keepUploadedLeftVideo) {
    state.activeRecordId = record.id;
    setSelectedLength(record.lengthCm);

    const profile = global.AudioAnalyzer.getProfile(record.lengthCm);
    dom.activeSampleBadge.textContent = `${record.groupName} · ${record.lengthCm} cm`;

    dom.metricCardPitch.classList.remove('pitch-5', 'pitch-10', 'pitch-15', 'pitch-20');
    dom.metricCardPitch.classList.add('pitch-' + record.lengthCm);
    dom.resultPitchLabel.textContent = record.pitchLabel;
    dom.resultPitchDesc.textContent = record.pitchDesc;
    dom.resultFrequency.textContent = record.frequency.toFixed(1);
    dom.resultTotalCount.textContent = String(record.totalCount);
    dom.resultPer100ms.textContent = `每 100 毫秒约 ${record.countPer100ms.toFixed(1)} 次`;

    dom.waveformMeta.textContent = '已自动定位清晰发声段';
    drawWaveform(record.waveform, record.activeStartRatio, record.activeEndRatio, record.lengthCm);

    if (!keepUploadedLeftVideo) {
      showDemoOriginVideo(record.lengthCm);
    }

    // 切换或加载不同长度记录时，自动切到该长度推荐的默认慢放倍数
    syncEngine.configure({
      lengthCm: record.lengthCm,
      frequency: record.frequency,
      slowFactor: record.defaultSlowFactor || profile.defaultSlowFactor,
      autoReset: true
    });
    syncEngine.play();
  }

  function drawWaveform(bars, activeStart, activeEnd, lengthCm) {
    const canvas = dom.waveformCanvas;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H / 2);
    ctx.lineTo(W, H / 2);
    ctx.stroke();

    if (!bars || bars.length === 0) return;

    const sx = Math.floor(activeStart * W);
    const ex = Math.ceil(activeEnd * W);
    ctx.fillStyle = 'rgba(2, 132, 199, 0.08)';
    ctx.fillRect(sx, 0, Math.max(8, ex - sx), H);

    const waveColors = {
      5: '#e11d48',
      10: '#f97316',
      15: '#0284c7',
      20: '#10b981'
    };
    const activeColor = waveColors[lengthCm] || '#0284c7';
    const inactiveColor = '#cbd5e1';

    const count = bars.length;
    const step = W / count;
    const barW = Math.max(2, step * 0.62);

    for (let i = 0; i < count; i++) {
      const ratio = i / count;
      const inActive = ratio >= activeStart && ratio <= activeEnd;
      const amp = Math.max(0.06, Math.min(1, bars[i]));
      const h = amp * (H - 16);
      const x = i * step + (step - barW) / 2;
      const y = (H - h) / 2;

      ctx.fillStyle = inActive ? activeColor : inactiveColor;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, h, 2);
      ctx.fill();
    }
  }

  function renderComparisonArea() {
    const filtered = state.activeFilter === 'all'
      ? state.records.slice()
      : state.records.filter(function (r) {
          return String(r.lengthCm) === String(state.activeFilter);
        });

    filtered.sort(function (a, b) {
      if (a.lengthCm !== b.lengthCm) return a.lengthCm - b.lengthCm;
      return b.totalCount - a.totalCount;
    });

    dom.recordsCountLabel.textContent = `共 ${filtered.length} 条记录`;
    renderTable(filtered);
    renderBarChart(filtered);
    renderScienceConclusion();
  }

  function renderTable(list) {
    dom.recordsTbody.innerHTML = '';

    if (list.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = state.records.length === 0
        ? '暂无实验记录，请先选择小组与伸出长度并上传手机实验视频。'
        : `当前「${state.activeFilter} cm」筛选下暂无实验记录。`;
      tr.appendChild(td);
      dom.recordsTbody.appendChild(tr);
      return;
    }

    list.forEach(function (rec) {
      const tr = document.createElement('tr');
      if (rec.id === state.activeRecordId) {
        tr.classList.add('is-selected');
      }

      const thGroup = document.createElement('th');
      thGroup.scope = 'row';
      thGroup.textContent = rec.groupName;

      const tdLen = document.createElement('td');
      tdLen.innerHTML = `<strong>${rec.lengthCm} cm</strong>`;

      const tdPitch = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = `pitch-badge pitch-badge-${rec.lengthCm}`;
      badge.textContent = `${rec.pitchLabel}（${rec.pitchDesc}）`;
      tdPitch.appendChild(badge);

      const tdFreq = document.createElement('td');
      tdFreq.className = 'tabular-nums';
      tdFreq.textContent = `${rec.frequency.toFixed(1)} Hz`;

      const tdCount = document.createElement('td');
      tdCount.className = 'tabular-nums';
      tdCount.innerHTML = `<strong>${rec.totalCount} 次</strong>`;

      const tdAct = document.createElement('td');
      const actWrap = document.createElement('div');
      actWrap.className = 'row-actions';

      const btnView = document.createElement('button');
      btnView.type = 'button';
      btnView.className = 'row-btn';
      btnView.textContent = '慢放查看';
      btnView.setAttribute('aria-label', `慢放查看 ${rec.groupName} ${rec.lengthCm} 厘米实验`);
      btnView.addEventListener('click', function () {
        applyRecordToWorkspace(rec, false);
        renderComparisonArea();
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'row-btn row-btn-del';
      btnDel.textContent = '删除';
      btnDel.setAttribute('aria-label', `删除 ${rec.groupName} ${rec.lengthCm} 厘米记录`);
      btnDel.addEventListener('click', function () {
        const wasActive = rec.id === state.activeRecordId;
        state.records = state.records.filter(function (item) {
          return item.id !== rec.id;
        });
        saveStoredRecords();
        if (state.records.length === 0) {
          resetWorkspaceToBlank();
        } else if (wasActive) {
          applyRecordToWorkspace(state.records[0], false);
        }
        renderComparisonArea();
        announce(`已删除 ${rec.groupName} 的记录。`);
      });

      actWrap.appendChild(btnView);
      actWrap.appendChild(btnDel);
      tdAct.appendChild(actWrap);

      tr.appendChild(thGroup);
      tr.appendChild(tdLen);
      tr.appendChild(tdPitch);
      tr.appendChild(tdFreq);
      tr.appendChild(tdCount);
      tr.appendChild(tdAct);
      dom.recordsTbody.appendChild(tr);
    });
  }

  function renderBarChart(list) {
    const canvas = dom.comparisonChart;
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(320, rect.width || 640);
    const cssH = Math.max(250, rect.height || 290);

    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    dom.chartEmptyHint.hidden = list.length > 0;
    if (list.length === 0) return;

    const pad = { top: 34, right: 16, bottom: 56, left: 54 };
    const plotW = cssW - pad.left - pad.right;
    const plotH = cssH - pad.top - pad.bottom;

    const peakVal = Math.max.apply(null, list.map(function (r) { return r.totalCount; }));
    const stepUnit = peakVal > 300 ? 120 : peakVal > 160 ? 80 : 40;
    const maxVal = Math.max(120, Math.ceil((peakVal * 1.12) / stepUnit) * stepUnit);

    const ticks = 4;
    ctx.font = '600 12px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (let i = 0; i <= ticks; i++) {
      const val = Math.round((maxVal / ticks) * i);
      const y = pad.top + plotH - (plotH * i) / ticks;

      ctx.strokeStyle = i === 0 ? '#94a3b8' : '#e2e8f0';
      ctx.lineWidth = i === 0 ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();

      ctx.fillStyle = '#64748b';
      ctx.fillText(String(val), pad.left - 8, y);
    }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#64748b';
    ctx.fillText('折算4秒(次)', 4, 14);

    const n = list.length;
    const slotW = plotW / n;
    const barW = Math.min(48, Math.max(16, slotW * 0.58));

    const colorMap = {
      5: '#e11d48',
      10: '#f97316',
      15: '#0284c7',
      20: '#10b981'
    };

    list.forEach(function (rec, idx) {
      const cx = pad.left + idx * slotW + slotW / 2;
      const barH = Math.max(4, (rec.totalCount / maxVal) * plotH);
      const x = cx - barW / 2;
      const y = pad.top + plotH - barH;
      const fill = colorMap[rec.lengthCm] || '#0284c7';

      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, barH, [6, 6, 0, 0]);
      ctx.fill();

      if (rec.id === state.activeRecordId) {
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 12px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`${rec.totalCount}`, cx, y - 5);

      ctx.fillStyle = '#334155';
      ctx.font = 'bold 11.5px "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'top';
      const label = rec.groupName.length > 4 ? rec.groupName.slice(0, 4) : rec.groupName;
      ctx.fillText(label, cx, pad.top + plotH + 8);

      ctx.fillStyle = '#64748b';
      ctx.font = '600 11px "Microsoft YaHei", sans-serif';
      ctx.fillText(`${rec.lengthCm}cm`, cx, pad.top + plotH + 26);
    });
  }

  /**
   * 防剧透机制：仅当已记录数据包含 >= 2 种不同伸出长度时，才动态计算并展示实验规律总结
   */
  function renderScienceConclusion() {
    const distinctLengths = new Set(state.records.map(function (r) { return r.lengthCm; }));
    if (distinctLengths.size < 2) {
      dom.scienceConclusion.hidden = true;
      dom.conclusionPlaceholder.hidden = false;
      dom.conclusionText.textContent = '';
      return;
    }

    dom.conclusionPlaceholder.hidden = true;
    dom.scienceConclusion.hidden = false;

    const lengthMeta = [
      { len: 5,  label: '高' },
      { len: 10, label: '较高' },
      { len: 15, label: '较低' },
      { len: 20, label: '低' }
    ];

    const parts = [];
    lengthMeta.forEach(function (item) {
      const items = state.records.filter(function (r) { return r.lengthCm === item.len; });
      if (items.length > 0) {
        const avgCount = Math.round(items.reduce(function (s, x) { return s + x.totalCount; }, 0) / items.length);
        const avgFreq = (items.reduce(function (s, x) { return s + x.frequency; }, 0) / items.length).toFixed(1);
        parts.push(`<strong>${item.len} cm</strong> 平均 ${avgCount} 次（${avgFreq} Hz，声音${item.label}）`);
      }
    });

    dom.conclusionText.innerHTML =
      `已汇集 ${state.records.length} 组数据：${parts.join(' ＞ ')}。结论：<strong>尺子伸出桌面越短 → 振动越快 → 声音越高；伸出越长 → 振动越慢 → 声音越低。</strong>`;
  }

  function exportRecordsCsv() {
    if (state.records.length === 0) {
      announce('当前暂无可导出的实验记录。');
      return;
    }

    const header = ['小组名称', '伸出长度(cm)', '声音高低', '振动快慢', '每秒振动(Hz)', '折算4秒振动次数', '每100毫秒振动次数'];
    const rows = state.records.map(function (r) {
      return [
        r.groupName,
        r.lengthCm,
        r.pitchLabel,
        r.pitchDesc,
        r.frequency.toFixed(1),
        r.totalCount,
        r.countPer100ms.toFixed(1)
      ];
    });

    const csvContent = '\uFEFF' + [header].concat(rows).map(function (cols) {
      return cols.map(function (v) {
        return '"' + String(v).replace(/"/g, '""') + '"';
      }).join(',');
    }).join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `声音的高低_班级实验记录_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    announce('已导出班级实验记录 CSV 文件。');
  }

  function bindEvents() {
    dom.groupSelect.addEventListener('change', function () {
      const isCustom = dom.groupSelect.value === '__custom__';
      dom.groupCustomInput.hidden = !isCustom;
      if (isCustom) {
        dom.groupCustomInput.focus();
      }
    });

    dom.lengthButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        const len = Number(btn.dataset.length);
        setSelectedLength(len);

        // 空白防剧透态下（尚无记录），仅更新所选长度，不自动播放内置视频或剧透数据
        if (state.records.length === 0) {
          return;
        }

        // 已有记录且处于演示/回看状态时，联动切换至该长度对应记录与推荐默认慢放倍数
        const matched = state.records.find(function (r) { return r.lengthCm === len; });
        if (matched && dom.originalVideo.hidden) {
          applyRecordToWorkspace(matched, false);
          renderComparisonArea();
        }
      });
    });

    dom.uploadInput.addEventListener('change', function (e) {
      const file = e.target.files && e.target.files[0];
      if (file) {
        handleFileUpload(file);
        dom.uploadInput.value = '';
      }
    });

    ['dragenter', 'dragover'].forEach(function (evName) {
      dom.uploadDropzone.addEventListener(evName, function (e) {
        e.preventDefault();
        dom.uploadDropzone.classList.add('is-dragover');
      });
    });

    ['dragleave', 'drop'].forEach(function (evName) {
      dom.uploadDropzone.addEventListener(evName, function (e) {
        e.preventDefault();
        dom.uploadDropzone.classList.remove('is-dragover');
      });
    });

    dom.uploadDropzone.addEventListener('drop', function (e) {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        handleFileUpload(file);
      }
    });

    dom.originalVideo.addEventListener('error', function () {
      if (!dom.originalVideo.hidden) {
        dom.codecFallbackBanner.hidden = false;
      }
    });
    dom.originalVideo.addEventListener('loadeddata', function () {
      if (dom.originalVideo.videoWidth === 0) {
        dom.codecFallbackBanner.hidden = false;
      } else {
        dom.codecFallbackBanner.hidden = true;
      }
    });

    dom.btnLoadDemo.addEventListener('click', function () {
      const demoList = global.AudioAnalyzer.getDemoDataset();
      const userRecords = state.records.filter(function (r) { return !r.isDemo; });
      state.records = userRecords.concat(demoList);
      applyRecordToWorkspace(demoList[0], false);
      renderComparisonArea();
      announce('已加载覆盖 5、10、15、20 厘米共 8 组演示数据。');
    });

    dom.btnPlayDemoSound.addEventListener('click', function () {
      if (!state.activeRecordId) return;
      const current = state.records.find(function (r) {
        return r.id === state.activeRecordId && r.lengthCm === state.selectedLength;
      });
      const len = state.selectedLength;
      const freq = current ? current.frequency : global.AudioAnalyzer.getProfile(len).centerFreq;
      global.AudioAnalyzer.playRulerSound(freq, len, dom.demoRulerAudio);
    });

    dom.btnSlowPlay.addEventListener('click', function () {
      if (!syncEngine.isReady) return;
      syncEngine.togglePlay();
    });

    dom.btnSlowReset.addEventListener('click', function () {
      if (!syncEngine.isReady) return;
      syncEngine.reset(false);
    });

    dom.btnFreeze100ms.addEventListener('click', function () {
      if (!syncEngine.isReady) return;
      syncEngine.runFreeze100msWindow();
      announce('开始 100 毫秒定格窗口演示。');
    });

    dom.speedButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        syncEngine.setSlowFactor(Number(btn.dataset.speed));
      });
    });

    dom.unitButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        const unit = btn.dataset.unit;
        syncEngine.setTimeUnit(unit);
        dom.unitButtons.forEach(function (u) {
          const active = u.dataset.unit === unit;
          u.classList.toggle('is-active', active);
          u.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      });
    });

    dom.filterButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.activeFilter = btn.dataset.filter;
        dom.filterButtons.forEach(function (f) {
          const active = f.dataset.filter === state.activeFilter;
          f.classList.toggle('is-active', active);
          f.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        renderComparisonArea();
      });
    });

    dom.btnExportCsv.addEventListener('click', exportRecordsCsv);

    dom.btnClearRecords.addEventListener('click', function () {
      state.records = [];
      saveStoredRecords();
      resetWorkspaceToBlank();
      renderComparisonArea();
      announce('已清空所有实验记录，页面已恢复初始空白状态。');
    });

    let resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        renderComparisonArea();
      }, 120);
    });
  }

  function updateSlowPlaybackUi(engineState) {
    const disabledVal = engineState.isReady ? 'false' : 'true';
    dom.btnSlowPlay.setAttribute('aria-disabled', disabledVal);
    dom.btnSlowReset.setAttribute('aria-disabled', disabledVal);
    dom.btnFreeze100ms.setAttribute('aria-disabled', disabledVal);

    dom.iconPlay.toggleAttribute('hidden', engineState.isPlaying);
    dom.iconPause.toggleAttribute('hidden', !engineState.isPlaying);
    dom.btnSlowPlayLabel.textContent = engineState.isPlaying ? '暂停慢放' : '开始慢放';

    dom.btnFreeze100ms.classList.toggle('is-running', engineState.isRunningFreeze100ms);
    dom.speedButtons.forEach(function (btn) {
      const active = Number(btn.dataset.speed) === engineState.slowFactor;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function init() {
    cacheDom();
    loadStoredRecords();

    syncEngine = new global.VideoSync.SlowMotionSyncEngine({
      videoEl: dom.slowVideo,
      stageEl: dom.slowStage,
      emptyPromptEl: dom.slowEmptyPrompt,
      hudTimeValEl: dom.hudTimeVal,
      hudTimeUnitEl: dom.hudTimeUnit,
      hudCycleEl: dom.hudCycleCount,
      hudFreqEl: dom.hudMetaFreq,
      modeBadgeEl: dom.slowModeBadge,
      blurOverlayEl: dom.realtimeBlurOverlay,
      freezeBannerEl: dom.freezeBanner,
      onStateChange: updateSlowPlaybackUi
    });

    bindEvents();

    if (state.records.length > 0) {
      applyRecordToWorkspace(state.records[0], false);
    } else {
      resetWorkspaceToBlank();
    }
    renderComparisonArea();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
