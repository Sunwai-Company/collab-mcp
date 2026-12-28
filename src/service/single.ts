// One service per config file, and a way to stop it, over a Windows named pipe: the system frees the
// pipe when the process ends for any reason, so nothing stale is left behind. (On macOS and Linux
// launchd or systemd keeps the single instance.)

import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';

const STOP = 'stop';

export function channelPath(config: string): string {
  const id = createHash('sha256').update(config.toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\collab-watch-${id}`;
}

/** Holds `path` until `release`; `null` when another service holds it. */
export function claim(
  path: string,
  onStop: () => void,
): Promise<{ release(): Promise<void> } | null> {
  return new Promise((done, fail) => {
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('error', () => undefined);
      socket.on('data', (d) => {
        if (String(d) === STOP) onStop();
        socket.destroy();
      });
    });
    server.once('error', (err: NodeJS.ErrnoException) =>
      err.code === 'EADDRINUSE' ? done(null) : fail(err),
    );
    server.listen(path, () => {
      server.unref();
      done({ release: () => new Promise((closed) => server.close(() => closed())) });
    });
  });
}

/** Asks the service holding `path` to stop; `false` when there is none. */
export function requestStop(path: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(path);
    socket.on('error', () => done(false));
    socket.on('connect', () => socket.end(STOP, () => done(true)));
  });
}
