import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';

interface PeerInfo {
  peerId: string;
  uid: string;
  displayName: string;
  photoURL: string;
  inCall: boolean;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
}

interface TimerState {
  mode: 'focus' | 'short_break' | 'long_break';
  durationSec: number;
  remainingSec: number;
  running: boolean;
  lastTickAt: number;
}

interface WhiteboardPoint {
  x: number;
  y: number;
}

interface WhiteboardStroke {
  id: string;
  color: string;
  width: number;
  points: WhiteboardPoint[];
}

interface RoomState {
  peers: Map<string, { ws: WebSocket; info: PeerInfo }>;
  timer: TimerState;
  strokes: WhiteboardStroke[];
}

const PORT = 3000;
const MODE_DURATIONS: Record<TimerState['mode'], number> = {
  focus: 25 * 60,
  short_break: 5 * 60,
  long_break: 15 * 60,
};

const rooms = new Map<string, RoomState>();

function getOrCreateRoom(roomId: string): RoomState {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      peers: new Map(),
      timer: {
        mode: 'focus',
        durationSec: MODE_DURATIONS.focus,
        remainingSec: MODE_DURATIONS.focus,
        running: false,
        lastTickAt: Date.now(),
      },
      strokes: [],
    };
    rooms.set(roomId, room);
  }
  return room;
}

function getEffectiveTimer(timer: TimerState): TimerState {
  if (!timer.running) return timer;
  const elapsedSec = Math.floor((Date.now() - timer.lastTickAt) / 1000);
  if (elapsedSec <= 0) return timer;
  const nextRemaining = Math.max(0, timer.remainingSec - elapsedSec);
  if (nextRemaining === 0) {
    timer.running = false;
    timer.remainingSec = 0;
    timer.lastTickAt = Date.now();
  }
  return {
    ...timer,
    remainingSec: nextRemaining,
  };
}

function broadcastRoom(roomId: string, payload: unknown, excludePeerId?: string) {
  const room = rooms.get(roomId);
  if (!room) return;
  const serialized = JSON.stringify(payload);
  for (const [peerId, entry] of room.peers.entries()) {
    if (excludePeerId && peerId === excludePeerId) continue;
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(serialized);
    }
  }
}

function broadcastPresence(roomId: string) {
  const room = rooms.get(roomId);
  if (!room) return;
  const peers = Array.from(room.peers.values()).map((entry) => entry.info);
  broadcastRoom(roomId, { type: 'presence:state', peers });
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'SathStudy' });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    let activeRoomId: string | null = null;
    let activePeerId: string | null = null;

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
        return;
      }

      if (type === 'room:join') {
        const roomId = typeof msg.roomId === 'string' ? msg.roomId.slice(0, 32) : '';
        const peerId = typeof msg.peerId === 'string' ? msg.peerId.slice(0, 64) : '';
        const uid = typeof msg.uid === 'string' ? msg.uid.slice(0, 128) : '';
        const displayName = typeof msg.displayName === 'string' ? msg.displayName.slice(0, 80) : 'Student';
        const photoURL = typeof msg.photoURL === 'string' ? msg.photoURL.slice(0, 500) : '';

        if (!roomId || !peerId || !uid) return;

        // Clean up previous room membership on this socket
        if (activeRoomId && activePeerId && activeRoomId !== roomId) {
          const prevRoom = rooms.get(activeRoomId);
          if (prevRoom) {
            prevRoom.peers.delete(activePeerId);
            if (prevRoom.peers.size === 0) {
              rooms.delete(activeRoomId);
            } else {
              broadcastPresence(activeRoomId);
            }
          }
        }

        activeRoomId = roomId;
        activePeerId = peerId;
        const room = getOrCreateRoom(roomId);
        room.peers.set(peerId, {
          ws,
          info: {
            peerId,
            uid,
            displayName,
            photoURL,
            inCall: false,
            audioEnabled: true,
            videoEnabled: false,
            screenSharing: false,
          },
        });

        // Send initial authoritative room state to the joining client
        ws.send(
          JSON.stringify({
            type: 'room:init',
            peers: Array.from(room.peers.values()).map((entry) => entry.info),
            timer: getEffectiveTimer(room.timer),
            strokes: room.strokes,
          }),
        );

        broadcastPresence(roomId);
        return;
      }

      if (!activeRoomId || !activePeerId) return;
      const room = rooms.get(activeRoomId);
      if (!room) return;
      const currentEntry = room.peers.get(activePeerId);
      if (!currentEntry) return;

      if (type === 'call:join') {
        currentEntry.info.inCall = true;
        currentEntry.info.audioEnabled = Boolean(msg.audioEnabled ?? true);
        currentEntry.info.videoEnabled = Boolean(msg.videoEnabled ?? false);
        currentEntry.info.screenSharing = false;
        broadcastPresence(activeRoomId);
        broadcastRoom(
          activeRoomId,
          { type: 'call:peer_joined', peer: currentEntry.info },
          activePeerId,
        );
        return;
      }

      if (type === 'call:leave') {
        currentEntry.info.inCall = false;
        currentEntry.info.videoEnabled = false;
        currentEntry.info.screenSharing = false;
        broadcastPresence(activeRoomId);
        broadcastRoom(
          activeRoomId,
          { type: 'call:peer_left', peerId: activePeerId },
          activePeerId,
        );
        return;
      }

      if (type === 'call:media') {
        if (typeof msg.audioEnabled === 'boolean') {
          currentEntry.info.audioEnabled = msg.audioEnabled;
        }
        if (typeof msg.videoEnabled === 'boolean') {
          currentEntry.info.videoEnabled = msg.videoEnabled;
        }
        if (typeof msg.screenSharing === 'boolean') {
          currentEntry.info.screenSharing = msg.screenSharing;
        }
        broadcastPresence(activeRoomId);
        return;
      }

      if (type === 'webrtc:offer' || type === 'webrtc:answer' || type === 'webrtc:ice') {
        const targetPeerId = typeof msg.targetPeerId === 'string' ? msg.targetPeerId : '';
        if (!targetPeerId) return;
        const target = room.peers.get(targetPeerId);
        if (target && target.ws.readyState === WebSocket.OPEN) {
          target.ws.send(
            JSON.stringify({
              type,
              fromPeerId: activePeerId,
              sdp: msg.sdp,
              candidate: msg.candidate,
            }),
          );
        }
        return;
      }

      if (type === 'typing:start' || type === 'typing:stop') {
        broadcastRoom(
          activeRoomId,
          {
            type,
            peerId: activePeerId,
            displayName: currentEntry.info.displayName,
          },
          activePeerId,
        );
        return;
      }

      if (type === 'timer:action') {
        const action = typeof msg.action === 'string' ? msg.action : '';
        const currentTimer = getEffectiveTimer(room.timer);

        if (action === 'start') {
          room.timer = {
            ...currentTimer,
            remainingSec: currentTimer.remainingSec > 0 ? currentTimer.remainingSec : currentTimer.durationSec,
            running: true,
            lastTickAt: Date.now(),
          };
        } else if (action === 'pause') {
          room.timer = {
            ...currentTimer,
            running: false,
            lastTickAt: Date.now(),
          };
        } else if (action === 'reset') {
          room.timer = {
            ...currentTimer,
            remainingSec: currentTimer.durationSec,
            running: false,
            lastTickAt: Date.now(),
          };
        } else if (action === 'set_mode') {
          const mode = msg.mode;
          if (mode === 'focus' || mode === 'short_break' || mode === 'long_break') {
            const customMinutes = typeof msg.customMinutes === 'number' && msg.customMinutes >= 1 && msg.customMinutes <= 120
              ? Math.round(msg.customMinutes)
              : null;
            const durationSec = customMinutes ? customMinutes * 60 : MODE_DURATIONS[mode];
            room.timer = {
              mode,
              durationSec,
              remainingSec: durationSec,
              running: false,
              lastTickAt: Date.now(),
            };
          }
        }

        broadcastRoom(activeRoomId, {
          type: 'timer:state',
          timer: getEffectiveTimer(room.timer),
        });
        return;
      }

      if (type === 'board:stroke') {
        const stroke = msg.stroke as WhiteboardStroke | undefined;
        if (!stroke || typeof stroke.id !== 'string' || !Array.isArray(stroke.points)) return;
        const exists = room.strokes.some((item) => item.id === stroke.id);
        if (!exists) {
          room.strokes.push({
            id: stroke.id.slice(0, 64),
            color: typeof stroke.color === 'string' ? stroke.color.slice(0, 24) : '#0f172a',
            width: typeof stroke.width === 'number' ? Math.min(20, Math.max(1, stroke.width)) : 3,
            points: stroke.points.slice(0, 500),
          });
          if (room.strokes.length > 400) {
            room.strokes = room.strokes.slice(-400);
          }
          broadcastRoom(activeRoomId, { type: 'board:stroke', stroke }, activePeerId);
        }
        return;
      }

      if (type === 'board:clear') {
        room.strokes = [];
        broadcastRoom(activeRoomId, { type: 'board:clear' }, activePeerId);
      }
    });

    ws.on('close', () => {
      if (!activeRoomId || !activePeerId) return;
      const room = rooms.get(activeRoomId);
      if (!room) return;
      const existingEntry = room.peers.get(activePeerId);
      const wasInCall = existingEntry?.info.inCall;
      room.peers.delete(activePeerId);
      if (room.peers.size === 0) {
        rooms.delete(activeRoomId);
      } else {
        if (wasInCall) {
          broadcastRoom(activeRoomId, { type: 'call:peer_left', peerId: activePeerId });
        }
        broadcastPresence(activeRoomId);
      }
    });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SathStudy server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
