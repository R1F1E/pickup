// Clip positions are stored in two-second units, independent of the display tempo.
const exportRate = 44100;
const exportDialog = document.querySelector('#exportDialog');
const exportState = document.querySelector('#exportState');
const exportFile = document.querySelector('#exportFile');
let exportVersion = 0;
let mp3Library;

function openExport() {
  exportState.textContent = '';
  exportDialog.showModal();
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

async function exportMix(project, check) {
  const clips = project.tracks.flat();
  if (!clips.length) throw new Error('请先录制一个片段。');
  const decoded = [];
  const decoder = new OfflineAudioContext(2, 1, exportRate);
  let frames = 0;
  for (const clip of clips) {
    const blob = clip.audio && await audioStore('get', clip.audio);
    if (!blob) throw new Error('片段缺少录音文件，无法导出完整工程。');
    const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
    check();
    const offset = Math.round((clip.at - 1) * 2 * exportRate);
    frames = Math.max(frames, offset + buffer.length);
    decoded.push({buffer, offset});
  }
  const context = new OfflineAudioContext(2, frames, exportRate);
  for (const {buffer, offset} of decoded) {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(offset / exportRate);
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
      const mix = await exportMix(project, check);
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
