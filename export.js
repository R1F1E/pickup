// Clip positions are stored in two-second units, independent of the display tempo.
const exportRate = 44100;
const exportDialog = document.querySelector('#exportDialog');
const exportState = document.querySelector('#exportState');
const exportFile = document.querySelector('#exportFile');
const exportStart = document.querySelector('#exportStart');
const exportEnd = document.querySelector('#exportEnd');
let exportVersion = 0;
let mp3Library;

function lastExportBar() {
  return Math.max(1, end() - 1);
}

function openExport() {
  const last = lastExportBar();
  exportStart.value = 1;
  exportEnd.value = last;
  exportState.textContent = '';
  exportDialog.showModal();
}

function chosenRange() {
  let startBar = Math.round(Number(exportStart.value));
  let endBar = Math.round(Number(exportEnd.value));
  if (!Number.isFinite(startBar) || startBar < 1) startBar = 1;
  if (!Number.isFinite(endBar)) endBar = startBar;
  endBar = Math.max(startBar, endBar);
  exportStart.value = startBar;
  exportEnd.value = endBar;
  const bar = barMs() / 1000;
  return {startBar, endBar, start: (startBar - 1) * bar, end: endBar * bar};
}

function loadMp3Library() {
  if (!mp3Library) {
    mp3Library = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/lamejs/lame.min.js';
      script.onload = resolve;
      script.onerror = () => {
        mp3Library = null;
        script.remove();
        reject(new Error('MP3 编码器加载失败，请重试。'));
      };
      document.head.append(script);
    });
  }
  return mp3Library;
}

function mixLevel(project, index) {
  const value = project.trackVolumes?.[index];
  const percent = Number.isFinite(value) ? value : 100;
  return Math.min(1, Math.max(0, percent / 100));
}

async function exportMix(project, check, range) {
  const clips = [];
  project.tracks.forEach((lane, track) => {
    for (const clip of lane) clips.push({clip, track});
  });
  if (!clips.length) throw new Error('请先录制一个片段。');
  const decoded = [];
  const decoder = new OfflineAudioContext(2, 1, exportRate);
  let frames = Math.max(1, Math.round((range.end - range.start) * exportRate));
  let used = false;
  for (const {clip, track} of clips) {
    const clipStartSec = (clip.at - 1) * 2;
    const clipDur = clip.len * 2;
    const from = Math.max(clipStartSec, range.start);
    const to = Math.min(clipStartSec + clipDur, range.end);
    if (to - from <= 0.001) continue;
    const blob = clip.audio && await audioStore('get', clip.audio);
    if (!blob) throw new Error('片段缺少录音文件，无法导出完整工程。');
    const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
    check();
    const offset = Math.round((from - range.start) * exportRate);
    const skip = Math.round(((clip.skip || 0) * 2 + (from - clipStartSec)) * exportRate);
    const length = Math.min(Math.max(1, Math.round((to - from) * exportRate)), Math.max(0, buffer.length - skip));
    if (!length) continue;
    used = true;
    frames = Math.max(frames, offset + length);
    decoded.push({buffer, offset, skip, length, track});
  }
  if (!used) throw new Error('这个小节范围里没有录音。');
  const context = new OfflineAudioContext(2, frames, exportRate);
  for (const {buffer, offset, skip, length, track} of decoded) {
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    gain.gain.value = mixLevel(project, track);
    source.connect(gain);
    gain.connect(context.destination);
    source.start(offset / exportRate, skip / exportRate, length / exportRate);
  }
  return context.startRendering();
}

function wavHeader(frames) {
  const data = new DataView(new ArrayBuffer(44));
  function tag(index, value) {
    for (let i = 0; i < value.length; i++) data.setUint8(index + i, value.charCodeAt(i));
  }
  tag(0, 'RIFF'); data.setUint32(4, frames * 4 + 36, true);
  tag(8, 'WAVE'); tag(12, 'fmt '); data.setUint32(16, 16, true);
  data.setUint16(20, 1, true); data.setUint16(22, 2, true);
  data.setUint32(24, exportRate, true); data.setUint32(28, exportRate * 4, true);
  data.setUint16(32, 4, true); data.setUint16(34, 16, true);
  tag(36, 'data'); data.setUint32(40, frames * 4, true);
  return data;
}

function pcm16(value) {
  return Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767));
}

async function encodeMix(buffer, format, check) {
  if (format === 'mp3') await loadMp3Library();
  check();
  const mp3 = format === 'mp3' && new lamejs.Mp3Encoder(2, exportRate, 192);
  const parts = mp3 ? [] : [wavHeader(buffer.length)];
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
  let lastYield = performance.now();
  for (let pos = 0; pos < buffer.length; pos += 1152) {
    const size = Math.min(1152, buffer.length - pos);
    if (mp3) {
      const l = Int16Array.from(left.subarray(pos, pos + size), pcm16);
      const r = Int16Array.from(right.subarray(pos, pos + size), pcm16);
      const block = mp3.encodeBuffer(l, r);
      if (block.length) parts.push(block);
    } else {
      const block = new DataView(new ArrayBuffer(size * 4));
      for (let i = 0; i < size; i++) {
        block.setInt16(i * 4, pcm16(left[pos + i]), true);
        block.setInt16(i * 4 + 2, pcm16(right[pos + i]), true);
      }
      parts.push(block);
    }
    if (performance.now() - lastYield > 24) {
      exportState.textContent = '编码中 ' + Math.floor(pos * 100 / buffer.length) + '%';
      await new Promise(resolve => setTimeout(resolve, 0));
      check();
      lastYield = performance.now();
    }
  }
  if (mp3) parts.push(mp3.flush());
  return new Blob(parts, {type: mp3 ? 'audio/mpeg' : 'audio/wav'});
}

function releaseExport() {
  if (exportFile.href) URL.revokeObjectURL(exportFile.href);
  exportFile.removeAttribute('href');
  exportFile.hidden = true;
}

const formatButtons = exportDialog.querySelectorAll('[data-format]');
for (const button of formatButtons) {
  button.onclick = async () => {
    releaseExport();
    const version = ++exportVersion;
    const check = () => {
      if (version !== exportVersion) throw new Error('已取消');
    };
    formatButtons.forEach(b => b.disabled = true);
    exportState.textContent = '正在混音…';
    try {
      const mix = await exportMix(project, check, chosenRange());
      check();
      const format = button.dataset.format;
      const blob = await encodeMix(mix, format, check);
      check();
      exportFile.download = project.name.replace(/[\\/:*?"<>|]/g, '_') + '.' + format;
      exportFile.href = URL.createObjectURL(blob);
      exportFile.hidden = false;
      exportState.textContent = exportFile.download;
    } catch (error) {
      if (version === exportVersion) exportState.textContent = error.message || '导出失败，请重试。';
    } finally {
      if (version === exportVersion) formatButtons.forEach(b => b.disabled = false);
    }
  };
}
document.querySelector('#closeExport').onclick = () => exportDialog.close();
exportDialog.onclose = () => {
  exportVersion++;
  releaseExport();
  formatButtons.forEach(b => b.disabled = false);
};
