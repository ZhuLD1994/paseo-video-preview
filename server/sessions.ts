import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";

interface PlaybackSession {
  id: string;
  filePath: string;
  totalBytes: number;
  lastAccessMs: number;
}

const SESSION_TTL_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export class PlaybackSessionStore {
  private readonly sessions = new Map<string, PlaybackSession>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  createSession(filePath: string, totalBytes: number): string {
    const id = randomBytes(16).toString("hex");
    this.sessions.set(id, {
      id,
      filePath,
      totalBytes,
      lastAccessMs: Date.now(),
    });
    return id;
  }

  async readChunk(sessionId: string, offset: number, length: number): Promise<Uint8Array> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Playback session expired or not found.");
    }
    session.lastAccessMs = Date.now();
    if (offset < 0 || offset >= session.totalBytes) {
      throw new Error(`Chunk offset ${offset} is out of range (total ${session.totalBytes}).`);
    }
    const readLen = Math.min(length, session.totalBytes - offset);
    const buffer = new Uint8Array(readLen);
    const handle = await open(session.filePath, "r");
    try {
      let filled = 0;
      while (filled < readLen) {
        const { bytesRead } = await handle.read(
          buffer,
          filled,
          readLen - filled,
          offset + filled,
        );
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      return filled === readLen ? buffer : buffer.subarray(0, filled);
    } finally {
      await handle.close();
    }
  }

  sweep(nowMs = Date.now()): void {
    for (const [id, session] of this.sessions) {
      if (nowMs - session.lastAccessMs > SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    this.sessions.clear();
  }
}
