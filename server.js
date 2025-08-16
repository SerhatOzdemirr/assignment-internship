const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const NodeMediaServer = require('node-media-server');
require('dotenv').config();

const UDP_PORT = process.env.UDP_PORT || 1234;
const RTMP_URL = process.env.RTMP_URL || 'rtmp://127.0.0.1:1935/live/stream1';
const RECORD_DIR = process.env.RECORD_DIR || path.join(__dirname, 'recordings');
const SEG_SEC = process.env.SEG_SEC || '300';
const SFU_BASE = process.env.SFU_BASE || 'http://127.0.0.1:3000';
const ROOM = process.env.ROOM || 'live-room';
const HTTP_PORT = process.env.HTTP_PORT || 8080;

if (!fs.existsSync(RECORD_DIR)) fs.mkdirSync(RECORD_DIR, { recursive: true });

/** 1) RTMP sunucusu (Node-Media-Server) */
const nms = new NodeMediaServer({
  // RTMP giriş: ffmpeg buraya push edecek
  rtmp: {
    port: 1935,
    chunk_size: 60000,
    gop_cache: true,
    ping: 30,
    ping_timeout: 60
  },
  // (Opsiyonel) HLS/DASH de açabilirsin, şimdilik kapalı kalsın
  http: {
    port: 8000,
    allow_origin: '*'
  }
});
nms.run();

/** 2) Köprü backend (UDP -> FFmpeg -> [RTMP + Kayıt]) */
const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

let ffmpegProc = null;

function buildFfmpegArgs() {
  // UDP dinle, tek process ile iki çıkış: RTMP + segment kaydı (tee muxer)
  const tee = `[f=flv:onfail=ignore]${RTMP_URL}|` +
              `[f=segment:segment_time=${SEG_SEC}:strftime=1:reset_timestamps=1]${RECORD_DIR}/live-%Y%m%d-%H%M%S.ts`;

  return [
    '-nostdin',
    '-fflags', '+genpts',
    '-i', `udp://0.0.0.0:${UDP_PORT}?fifo_size=1048576&overrun_nonfatal=1&timeout=10000000`,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-c:v', 'copy',               // UDP tarafında H.264 geliyorsa copy en düşük gecikme
    '-c:a', 'aac',                // varsa sesi aac'e çevir
    '-ar', '48000',
    '-b:a', '128k',
    '-f', 'tee',
    tee
  ];
}

app.get('/api/start', (_req, res) => {
  if (ffmpegProc) return res.json({ running: true, note: 'already running' });
  const args = buildFfmpegArgs();
  ffmpegProc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpegProc.stdout.on('data', d => process.stdout.write(d));
  ffmpegProc.stderr.on('data', d => process.stderr.write(d));
  ffmpegProc.on('close', code => {
    console.log('ffmpeg exited', code);
    ffmpegProc = null;
  });

  res.json({ started: true, args });
});

app.get('/api/stop', (_req, res) => {
  if (!ffmpegProc) return res.json({ running: false });
  ffmpegProc.kill('SIGINT');
  ffmpegProc = null;
  res.json({ stopped: true });
});

app.get('/api/status', (_req, res) => {
  res.json({
    running: !!ffmpegProc,
    udpListen: `udp://0.0.0.0:${UDP_PORT}`,
    rtmpPush: RTMP_URL,
    recordings: path.resolve(RECORD_DIR),
    join: `${SFU_BASE}/join?room=${ROOM}&name=viewer&audio=0&video=0`
  });
});

app.listen(HTTP_PORT, () => {
  console.log(`Backend on http://127.0.0.1:${HTTP_PORT}`);
  console.log(`RTMP ready on rtmp://127.0.0.1:1935/live (stream key: stream1)`);
});
