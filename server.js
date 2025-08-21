// server.js
require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const bodyParser = require('body-parser');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(bodyParser.json());
app.use(express.static('public'));

const PORT = process.env.PORT || 8080;
const PASSWORD = process.env.PASSWORD || 'changeme';
const JWT_SECRET = process.env.JWT_SECRET || 'secret';
const OVERLAY_KEY = process.env.OVERLAY_KEY || 'overlaykey';

// login endpoint remains the same
app.post('/login', (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'missing password' });
  if (password !== PASSWORD) return res.status(401).json({ error: 'invalid' });
  const token = jwt.sign({ role: 'controller' }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const overlays = new Set();
const controllers = new Set();

function broadcastToOverlays(obj) {
  const raw = JSON.stringify(obj);
  overlays.forEach(o => {
    if (o.readyState === WebSocket.OPEN) o.send(raw);
  });
}

function noop() {}
function heartbeat() { this.isAlive = true; }

/**
 * Helpers: sanitize & validate payload fields coming from controllers.
 * We intentionally keep a whitelist of allowed fields and enforce sane ranges/formats.
 */
const HEX_RE = /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/;
function sanitizeColor(c, fallback) {
  try {
    if (typeof c === 'string' && HEX_RE.test(c.trim())) return c.trim();
  } catch (e) {}
  return fallback;
}
function sanitizeString(s, maxLen, fallback = '') {
  if (typeof s !== 'string') return fallback;
  return s.trim().slice(0, maxLen);
}
function sanitizeNumber(n, fallback, min, max) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  if (typeof min === 'number' && num < min) return min;
  if (typeof max === 'number' && num > max) return max;
  return num;
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', heartbeat);

  const url = new URL(req.url, `http://${req.headers.host}`);
  const overlayKey = url.searchParams.get('overlayKey');
  const token = url.searchParams.get('token');

  if (overlayKey === OVERLAY_KEY) {
    ws.role = 'overlay';
    overlays.add(ws);
    console.log('Overlay connected — total overlays:', overlays.size);
  } else if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.role === 'controller') {
        ws.role = 'controller';
        controllers.add(ws);
        console.log('Controller connected — total controllers:', controllers.size);
      } else {
        ws.close();
        return;
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', message: 'invalid token' }));
      ws.close();
      return;
    }
  } else {
    ws.send(JSON.stringify({ type: 'error', message: 'no auth provided' }));
    ws.close();
    return;
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (ws.role === 'controller' && msg && msg.type) {
        if (msg.type === 'trigger' && msg.payload) {
          // sanitize incoming payload and enforce safe defaults / ranges
          const p = msg.payload;

          // header/content with safe lengths
          const header = sanitizeString(p.header, 120, '');
          const content = sanitizeString(p.content, 500, '');

          // colors (validate HEX; fallback to previous defaults)
          const bgA = sanitizeColor(p.bgA, '#ff0000');
          const textA = sanitizeColor(p.textA, '#ffffff');
          const bgB = sanitizeColor(p.bgB, '#ffffff');
          const textB = sanitizeColor(p.textB, '#ff0000');

          // timing (ms) with sane bounds
          const flashIntervalMs = sanitizeNumber(p.flashIntervalMs, 500, 50, 60000);
          // duration capped at 2 minutes (120000ms), min 100ms
          const durationMs = sanitizeNumber(p.durationMs, 5000, 100, 120000);

          // new fields: fontSize and position
          const allowedFontSizes = new Set(['small', 'medium', 'large']);
          let fontSize = 'medium';
          if (typeof p.fontSize === 'string' && allowedFontSizes.has(p.fontSize)) fontSize = p.fontSize;

          const allowedPositions = new Set(['top', 'bottom', 'fullscreen']);
          let position = 'top';
          if (typeof p.position === 'string' && allowedPositions.has(p.position)) position = p.position;

          // vehicle preset flag (boolean)
          const isVehiclePreset = !!p.isVehiclePreset;

          // build sanitized payload object we forward to overlays
          const sanitized = {
            header,
            content,
            bgA,
            textA,
            bgB,
            textB,
            flashIntervalMs,
            durationMs,
            // new additions for overlay behavior
            fontSize,
            position,
            isVehiclePreset
          };

          // forward to overlays exactly as { type: 'trigger', payload: sanitized }
          broadcastToOverlays({ type: 'trigger', payload: sanitized });
          console.log('Trigger forwarded to overlays:', {
            header,
            durationMs,
            flashIntervalMs,
            fontSize,
            position,
            isVehiclePreset
          });
        } else if (msg.type === 'stop') {
          // forward stop with reason and timestamp (unchanged)
          broadcastToOverlays({ type: 'stop', meta: { from: 'controller', ts: Date.now() } });
          console.log('Stop forwarded to overlays');
        }
      }
    } catch (e) {
      console.warn('Bad message:', e);
    }
  });

  ws.on('close', () => {
    if (ws.role === 'overlay') overlays.delete(ws);
    if (ws.role === 'controller') controllers.delete(ws);
    console.log('Client disconnected. overlays:', overlays.size, 'controllers:', controllers.size);
  });
});

// ping clients every 30s (same heartbeat logic)
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping(noop);
  });
}, 30000);

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
  console.log('Overlay key (use in OBS URL):', OVERLAY_KEY);
});
