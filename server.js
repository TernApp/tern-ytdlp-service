const express = require('express');
const { execSync, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TERN_API_KEY || '';
const TMP_DIR = '/tmp/tern-audio';

// Crear directorio temporal
if (!fs.existsSync(TMP_DIR)) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
}

// Instalar yt-dlp al arrancar si no existe
function ensureYtDlp() {
  try {
    execSync('yt-dlp --version', { stdio: 'ignore' });
    console.log('yt-dlp already installed');
  } catch {
    console.log('Installing yt-dlp...');
    try {
      execSync('pip3 install yt-dlp --quiet', { stdio: 'inherit', timeout: 120000 });
      console.log('yt-dlp installed via pip3');
    } catch (e) {
      console.error('pip3 failed, trying curl download...');
      execSync(
        'curl -sL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod +x /usr/local/bin/yt-dlp',
        { stdio: 'inherit', timeout: 60000 }
      );
      console.log('yt-dlp installed via curl');
    }
  }
}

// Verificar API key
function checkAuth(req, res) {
  if (!API_KEY) return true; // sin key configurada, permitir todo
  const key = req.headers['x-api-key'] || req.query.key;
  if (key !== API_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

// Limpiar archivos temporales viejos (mas de 10 minutos)
function cleanupOldFiles() {
  try {
    const files = fs.readdirSync(TMP_DIR);
    const now = Date.now();
    files.forEach(file => {
      const filePath = path.join(TMP_DIR, file);
      const stat = fs.statSync(filePath);
      if (now - stat.mtimeMs > 10 * 60 * 1000) {
        fs.unlinkSync(filePath);
      }
    });
  } catch (e) {
    // ignorar errores de limpieza
  }
}

// GET /health — verificar que el servicio esta vivo
app.get('/health', (req, res) => {
  let ytdlpVersion = 'unknown';
  try {
    ytdlpVersion = execSync('yt-dlp --version').toString().trim();
  } catch {}
  res.json({
    status: 'ok',
    service: 'tern-ytdlp-service',
    ytdlp: ytdlpVersion,
    timestamp: new Date().toISOString()
  });
});

// POST /extract — extraer audio de YouTube
// Body: { "url": "https://www.youtube.com/watch?v=..." }
// Returns: audio file as octet-stream
app.post('/extract', (req, res) => {
  if (!checkAuth(req, res)) return;

  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  // Validar que es una URL de YouTube
  const ytPatterns = [
    /youtube\.com\/watch\?v=/,
    /youtu\.be\//,
    /youtube\.com\/shorts\//,
    /youtube\.com\/embed\//,
  ];
  const isYouTube = ytPatterns.some(p => p.test(url));
  if (!isYouTube) {
    return res.status(400).json({ error: 'URL must be a YouTube link' });
  }

  cleanupOldFiles();

  const fileId = crypto.randomBytes(8).toString('hex');
  const outputPath = path.join(TMP_DIR, `${fileId}.mp3`);

  console.log(`Extracting audio from: ${url}`);

  const cmd = [
    'yt-dlp',
    '--no-playlist',
    '--extract-audio',
    '--audio-format mp3',
    '--audio-quality 5',
    '--max-filesize 25m',
    '--no-warnings',
    '--quiet',
    `--output "${outputPath}"`,
    `"${url}"`,
  ].join(' ');

  exec(cmd, { timeout: 120000 }, (error, stdout, stderr) => {
    if (error) {
      console.error('yt-dlp error:', error.message);
      // Intentar con formato alternativo si falla
      const cmd2 = [
        'yt-dlp',
        '--no-playlist',
        '-x',
        '--audio-format mp3',
        '--no-warnings',
        '--quiet',
        `--output "${outputPath}"`,
        `"${url}"`,
      ].join(' ');

      exec(cmd2, { timeout: 120000 }, (err2) => {
        if (err2 || !fs.existsSync(outputPath)) {
          return res.status(422).json({
            error: 'Could not extract audio from this video',
            detail: err2 ? err2.message : 'File not created'
          });
        }
        sendAudioFile(res, outputPath, fileId);
      });
      return;
    }

    if (!fs.existsSync(outputPath)) {
      return res.status(422).json({
        error: 'Audio file not created',
        detail: stderr || 'Unknown error'
      });
    }

    sendAudioFile(res, outputPath, fileId);
  });
});

function sendAudioFile(res, filePath, fileId) {
  const stat = fs.statSync(filePath);
  console.log(`Sending audio file: ${stat.size} bytes`);

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Content-Disposition', `attachment; filename="${fileId}.mp3"`);

  const stream = fs.createReadStream(filePath);
  stream.pipe(res);

  stream.on('end', () => {
    // Limpiar archivo despues de enviarlo
    try { fs.unlinkSync(filePath); } catch {}
  });

  stream.on('error', (err) => {
    console.error('Stream error:', err);
    try { fs.unlinkSync(filePath); } catch {}
  });
}

// Arrancar servidor
ensureYtDlp();
app.listen(PORT, () => {
  console.log(`tern-ytdlp-service running on port ${PORT}`);
});
