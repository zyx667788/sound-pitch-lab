/**
 * uiController.js
 * 课堂实验界面控制器（4 个独立上传槽位 + 每记录独立视频 URL + 统一 30 倍慢放 + 四长度同屏同步对比）：
 * - 每条上传记录独立保存自己的 originalVideoUrl = URL.createObjectURL(file) 与 fileName，互不覆盖、互不销毁
 * - 仅在替换同小组同长度旧记录、删除单条记录或清空全部记录时释放对应 Blob URL
 * - 切换记录时，左侧原视频与右侧慢放视频均更新 src 并显式调用 video.load()
 * - 保持统一全局慢放倍数（默认 30 倍），不按长度自动改倍速，确保 5cm > 10cm > 15cm > 20cm 肉眼速度梯度鲜明
 * - 已记录 >= 2 种不同长度时，自动解锁「四长度同屏同步慢放对比」与「实验规律总结」
 */
(function (global) {
  'use strict';

  const LENGTHS = [5, 10, 15, 20];

  const state = {
    activeFilter: 'all',
    records: [],
    activeRecordId: null
  };

  let syncEngine = null;
  let multiEngine = null;
  const dom = {};

  function cacheDom() {
    dom.liveAnnouncer = document.getElementById('live-announcer');
    dom.btnLoadDemo = document.getElementById('btn-load-demo');
    dom.btnJumpMulti = document.getElementById('btn-jump-multi');

    // 顶部小组与 4 个独立上传槽位
    dom.groupSelect = document.getElementById('group-select');
    dom.groupCustomInput = document.getElementById('group-custom-input');
    dom.groupUploadProgress = document.getElementById('group-upload-progress');
    dom.slots = {};
    LENGTHS.forEach(function (len) {
      dom.slots[len] = {
        card: document.querySelector(`.upload-slot[data-slot-length="${len}"]`),
        stateTag: document.querySelector(`[data-slot-state="${len}"]`),
        filename: document.querySelector(`[data-slot-filename="${len}"]`),
        metrics: document.querySelector(`[data-slot-metrics="${len}"]`),
        progress: document.querySelector(`[data-slot-progress="${len}"]`),
        btnText: document.querySelector(`[data-slot-btn-text="${len}"]`),
        fileInput: document.getElementById(`upload-input-${len}`),
        viewBtn: document.querySelector(`[data-slot-view="${len}"]`)
      };
    });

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

    // 波形与指标卡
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

    // 四长度同屏同步对比区
    dom.multiSection = document.getElementById('multi-compare-section');
    dom.multiTimerVal = document.getElementById('multi-timer-value');
    dom.multiTimerUnit = document.getElementById('multi-timer-unit');
    dom.btnMultiPlay = document.getElementById('btn-multi-play');
    dom.btnMultiPlayLabel = document.getElementById('btn-multi-play-label');
    dom.btnMultiReset = document.getElementById('btn-multi-reset');
    dom.multiSpeedButtons = Array.from(document.querySelectorAll('.multi-speed-btn'));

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

  function revokeRecordUrl(rec) {
    if (rec && rec.originalVideoUrl) {
      try {
        URL.revokeObjectURL(rec.originalVideoUrl);
      } catch (_err) {
        // 忽略
      }
      rec.originalVideoUrl = null;
    }
  }

  /**
   * 刷新当前实验小组的 4 个独立上传槽位状态
   */
  function renderUploadSlots() {
    const groupName = getSelectedGroupName();
    let uploadedCount = 0;

    LENGTHS.forEach(function (len) {
      const slot = dom.slots[len];
      // 优先匹配当前小组的记录；若无，则查找演示/任意最新该长度记录以供快速查看
      const groupRec = state.records.find(function (r) {
        return r.groupName === groupName && r.lengthCm === len;
      });
      const activeRec = state.records.find(function (r) { return r.id === state.activeRecordId; });
      const displayRec = groupRec || (activeRec && activeRec.lengthCm === len ? activeRec : null);

      if (groupRec) uploadedCount += 1;

      const isActive = !!(displayRec && displayRec.id === state.activeRecordId);
      slot.card.classList.toggle('has-record', !!displayRec);
      slot.card.classList.toggle('is-active', isActive);

      if (displayRec) {
        slot.stateTag.textContent = isActive ? '当前查看' : '已上传';
        slot.filename.textContent = displayRec.fileName;
        slot.filename.title = displayRec.fileName;
        slot.metrics.textContent = `${displayRec.pitchLabel} · ${displayRec.frequency.toFixed(1)} Hz · ${displayRec.totalCount} 次`;
        slot.btnText.textContent = groupRec ? '替换视频' : '上传视频';
        slot.viewBtn.hidden = false;
      } else {
        slot.stateTag.textContent = '未上传';
        slot.filename.textContent = `点击上传或拖拽 ${len} cm 视频`;
        slot.filename.title = '';
        slot.metrics.textContent = '等待上传分析';
        slot.btnText.textContent = '上传视频';
        slot.viewBtn.hidden = true;
      }
    });

    dom.groupUploadProgress.textContent = `本组已上传 ${uploadedCount} / 4`;
  }

  /**
   * 完整重置工作区与同屏对比区回初始空白防剧透状态
   */
  function resetWorkspaceToBlank() {
    state.activeRecordId = null;

    dom.originalVideo.pause();
    dom.originalVideo.hidden = true;
    dom.originalVideo.removeAttribute('src');
    dom.originalVideo.load();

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
    dom.originStatusText.textContent = '请在上方任一长度槽位上传手机实验视频';
    dom.activeSampleBadge.textContent = '等待上传视频';

    dom.waveformMeta.textContent = '等待上传视频';
    drawWaveform([], 0, 0, 5);

    dom.metricCardPitch.classList.remove('pitch-5', 'pitch-10', 'pitch-15', 'pitch-20');
    dom.resultPitchLabel.textContent = '--';
    dom.resultPitchDesc.textContent = '等待上传';
    dom.resultFrequency.textContent = '--';
    dom.resultTotalCount.textContent = '--';
    dom.resultPer100ms.textContent = '每 100 毫秒约 -- 次';

    syncEngine.clearToIdle();
    multiEngine.pause();
    multiEngine.setLaneRecords({});
    dom.multiSection.hidden = true;
    dom.btnJumpMulti.hidden = true;
  }

  /**
   * 在某个指定长度槽位上传学生真实手机视频
   */
  async function handleSlotFileUpload(file, lengthCm) {
    if (!file) return;

    const groupName = getSelectedGroupName();
    const slot = dom.slots[lengthCm];

    slot.progress.hidden = false;
    slot.progress.value = 15;
    slot.filename.textContent = `正在分析：${file.name}`;

    // 为当前上传的文件创建独立 Blob URL（绝不销毁其他槽位记录的 Blob URL）
    const ownVideoUrl = URL.createObjectURL(file);

    const analysis = await global.AudioAnalyzer.analyzeVideoFile(file, lengthCm, function (pct) {
      slot.progress.value = pct;
    });

    const record = Object.assign(
      {
        id: 'rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        groupName: groupName,
        fileName: file.name,
        originalVideoUrl: ownVideoUrl,
        isDemo: false,
        timestamp: Date.now()
      },
      analysis
    );

    // 仅替换同小组同长度的旧记录，并仅释放那一条旧记录的 Blob URL
    const existingIdx = state.records.findIndex(function (r) {
      return !r.isDemo && r.groupName === groupName && r.lengthCm === lengthCm;
    });
    if (existingIdx >= 0) {
      revokeRecordUrl(state.records[existingIdx]);
      state.records[existingIdx] = record;
    } else {
      state.records.unshift(record);
    }

    slot.progress.hidden = true;

    // 立即将当前激活视图切换至刚刚上传的这条记录
    applyRecordToWorkspace(record);
    renderAllViews();

    announce(`${groupName} ${lengthCm}厘米视频上传分析完成：声音${record.pitchLabel}，每秒振动 ${record.frequency} 次，折算4秒振动 ${record.totalCount} 次。`);
  }

  /**
   * 切换并展示指定记录：
   * - 若记录拥有自己上传的 originalVideoUrl，左侧必然播放该条记录的真实原视频（更新 src 并显式调用 load）
   * - 右侧同步切换至对应长度的内置慢放视频并保持全局统一慢放倍数（默认 30 倍）
   */
  function applyRecordToWorkspace(record) {
    if (!record) return;
    state.activeRecordId = record.id;

    // 若用户点击底部表格中某小组的记录，保持小组名同步方便对照槽位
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

    // 左侧原视频区：优先展示该记录自己上传的真实视频
    dom.emptyUploadPrompt.hidden = true;
    dom.codecFallbackBanner.hidden = true;
    dom.originStage.classList.remove('is-empty');

    if (record.originalVideoUrl) {
      dom.demoOriginVideo.pause();
      dom.demoOriginVideo.hidden = true;
      dom.btnPlayDemoSound.hidden = true;

      dom.originStage.classList.add('has-upload');
      dom.originalVideo.hidden = false;
      dom.originalVideo.pause();
      dom.originalVideo.setAttribute('src', record.originalVideoUrl);
      dom.originalVideo.load();
      dom.originStatusText.textContent = `${record.groupName} · ${record.fileName}（${record.lengthCm} cm）`;
    } else {
      // 演示样本无本地实拍文件时，左侧使用同源实拍高速模糊预览 + 实录音频试听
      const profile = global.AudioAnalyzer.getProfile(record.lengthCm);
      dom.originalVideo.pause();
      dom.originalVideo.hidden = true;
      dom.originalVideo.removeAttribute('src');
      dom.originStage.classList.remove('has-upload');

      dom.demoOriginVideo.hidden = false;
      dom.demoOriginVideo.setAttribute('src', profile.videoSrc);
      dom.demoOriginVideo.load();
      try { dom.demoOriginVideo.playbackRate = 6.0; } catch (_e) { dom.demoOriginVideo.playbackRate = 4.0; }
      const p = dom.demoOriginVideo.play();
      if (p && typeof p.catch === 'function') p.catch(function () {});

      dom.originStatusText.textContent = `原速下尺子振动很快（${record.lengthCm} cm），肉眼难以数清`;
      dom.btnPlayDemoSound.hidden = false;
    }

    // 右侧慢放显微镜：切换至该记录对应长度与频率，保持统一全局慢放倍数（默认 30 倍）
    syncEngine.configure({
      lengthCm: record.lengthCm,
      frequency: record.frequency,
      autoReset: true,
      autoPlay: true
    });
  }

  /**
   * 同步更新「四长度同屏同步慢放对比」面板
   */
  function renderMultiComparePanel() {
    const distinctLengths = new Set(state.records.map(function (r) { return r.lengthCm; }));
    const unlocked = distinctLengths.size >= 2;

    dom.multiSection.hidden = !unlocked;
    dom.btnJumpMulti.hidden = !unlocked;

    if (!unlocked) {
      multiEngine.pause();
      multiEngine.setLaneRecords({});
      return;
    }

    const curGroup = getSelectedGroupName();
    const mapByLength = {};
    LENGTHS.forEach(function (len) {
      // 优先取当前小组该长度的真实上传记录；否则取全部记录中该长度的最新记录
      const preferred = state.records.find(function (r) {
        return r.groupName === curGroup && r.lengthCm === len;
      });
      const fallback = state.records.find(function (r) {
        return r.lengthCm === len;
      });
      mapByLength[len] = preferred || fallback || null;
    });

    multiEngine.setLaneRecords(mapByLength);
  }

  function renderAllViews() {
    renderUploadSlots();
    renderMultiComparePanel();
    renderComparisonArea();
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

    const waveColors = { 5: '#e11d48', 10: '#f97316', 15: '#0284c7', 20: '#10b981' };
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
        ? '暂无实验记录，请在上方对应长度槽位上传手机实验视频。'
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
        applyRecordToWorkspace(rec);
        renderUploadSlots();
        renderComparisonArea();
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'row-btn row-btn-del';
      btnDel.textContent = '删除';
      btnDel.setAttribute('aria-label', `删除 ${rec.groupName} ${rec.lengthCm} 厘米记录`);
      btnDel.addEventListener('click', function () {
        const wasActive = rec.id === state.activeRecordId;
        revokeRecordUrl(rec);
        state.records = state.records.filter(function (item) {
          return item.id !== rec.id;
        });
        if (state.records.length === 0) {
          resetWorkspaceToBlank();
        } else if (wasActive) {
          applyRecordToWorkspace(state.records[0]);
        }
        renderAllViews();
        announce(`已删除 ${rec.groupName} ${rec.lengthCm} 厘米的记录。`);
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

    const colorMap = { 5: '#e11d48', 10: '#f97316', 15: '#0284c7', 20: '#10b981' };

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

    const header = ['小组名称', '伸出长度(cm)', '声音高低', '振动快慢', '每秒振动(Hz)', '折算4秒振动次数', '每100毫秒振动次数', '视频文件名'];
    const rows = state.records.map(function (r) {
      return [
        r.groupName,
        r.lengthCm,
        r.pitchLabel,
        r.pitchDesc,
        r.frequency.toFixed(1),
        r.totalCount,
        r.countPer100ms.toFixed(1),
        r.fileName || ''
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
      if (isCustom) dom.groupCustomInput.focus();
      renderUploadSlots();
      renderMultiComparePanel();
    });

    dom.groupCustomInput.addEventListener('input', function () {
      renderUploadSlots();
    });

    // 绑定 4 个独立上传槽位事件（文件选择、拖拽上传、点击查看此组）
    LENGTHS.forEach(function (len) {
      const slot = dom.slots[len];

      slot.fileInput.addEventListener('change', function (e) {
        const file = e.target.files && e.target.files[0];
        if (file) {
          handleSlotFileUpload(file, len);
        }
        // 每次上传后必须清空 value，保证同文件或换文件均可连续触发
        slot.fileInput.value = '';
      });

      ['dragenter', 'dragover'].forEach(function (evName) {
        slot.card.addEventListener(evName, function (e) {
          e.preventDefault();
          slot.card.classList.add('is-dragover');
        });
      });

      ['dragleave', 'drop'].forEach(function (evName) {
        slot.card.addEventListener(evName, function (e) {
          e.preventDefault();
          slot.card.classList.remove('is-dragover');
        });
      });

      slot.card.addEventListener('drop', function (e) {
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) {
          handleSlotFileUpload(file, len);
        }
      });

      function activateSlotRecord() {
        const groupName = getSelectedGroupName();
        const rec = state.records.find(function (r) {
          return r.groupName === groupName && r.lengthCm === len;
        }) || state.records.find(function (r) {
          return r.lengthCm === len;
        });
        if (rec) {
          applyRecordToWorkspace(rec);
          renderUploadSlots();
          renderComparisonArea();
        }
      }

      slot.viewBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        activateSlotRecord();
      });

      slot.card.addEventListener('click', function (e) {
        if (e.target.closest('label') || e.target.closest('input') || e.target.closest('button')) {
          return;
        }
        activateSlotRecord();
      });
    });

    dom.originalVideo.addEventListener('error', function () {
      if (!dom.originalVideo.hidden && dom.originalVideo.getAttribute('src')) {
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

    dom.btnJumpMulti.addEventListener('click', function () {
      if (!dom.multiSection.hidden) {
        dom.multiSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });

    dom.btnLoadDemo.addEventListener('click', function () {
      const demoList = global.AudioAnalyzer.getDemoDataset();
      const userRecords = state.records.filter(function (r) { return !r.isDemo; });
      state.records = userRecords.concat(demoList);
      applyRecordToWorkspace(demoList[0]);
      renderAllViews();
      announce('已加载覆盖 5、10、15、20 厘米共 8 组演示数据。');
    });

    dom.btnPlayDemoSound.addEventListener('click', function () {
      const current = state.records.find(function (r) { return r.id === state.activeRecordId; });
      if (!current) return;
      global.AudioAnalyzer.playRulerSound(current.frequency, current.lengthCm, dom.demoRulerAudio);
    });

    // 右侧单路慢放控制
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
        multiEngine.setTimeUnit(unit);
        dom.unitButtons.forEach(function (u) {
          const active = u.dataset.unit === unit;
          u.classList.toggle('is-active', active);
          u.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      });
    });

    // 四长度同屏同步对比控制
    dom.btnMultiPlay.addEventListener('click', function () {
      multiEngine.togglePlay();
    });

    dom.btnMultiReset.addEventListener('click', function () {
      multiEngine.reset();
    });

    dom.multiSpeedButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        multiEngine.setSlowFactor(Number(btn.dataset.multiSpeed));
      });
    });

    // 底部筛选、导出与清空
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
      state.records.forEach(revokeRecordUrl);
      state.records = [];
      resetWorkspaceToBlank();
      renderAllViews();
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

  function updateMultiCompareUi(multiState) {
    dom.btnMultiPlayLabel.textContent = multiState.isPlaying ? '同步暂停' : '同步开始';
    dom.multiSpeedButtons.forEach(function (btn) {
      const active = Number(btn.dataset.multiSpeed) === multiState.slowFactor;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function init() {
    cacheDom();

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

    const multiLanes = {};
    LENGTHS.forEach(function (len) {
      multiLanes[len] = {
        tileEl: document.querySelector(`.multi-tile[data-multi-length="${len}"]`),
        videoEl: document.getElementById(`multi-video-${len}`),
        emptyEl: document.getElementById(`multi-empty-${len}`),
        metaEl: document.getElementById(`multi-meta-${len}`),
        countEl: document.getElementById(`multi-count-${len}`),
        rateTextEl: document.getElementById(`multi-rate-${len}`)
      };
    });

    multiEngine = new global.VideoSync.MultiCompareSyncEngine({
      timerValEl: dom.multiTimerVal,
      timerUnitEl: dom.multiTimerUnit,
      lanes: multiLanes,
      onStateChange: updateMultiCompareUi
    });

    bindEvents();
    resetWorkspaceToBlank();
    renderAllViews();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
