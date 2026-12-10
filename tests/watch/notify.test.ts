import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { MAC_NOTIFY_SCRIPT, WIN_TOAST_SCRIPT, osNotifier } from '../../src/watch/notify.js';
import { withoutBotKeys, type SpawnFn } from '../../src/watch/proc.js';
import { fakeKey } from '../helpers.js';

const BODY = '#API-12 有人 @ 你，需要你手動處理';
const HOSTILE = '"; rm -rf ~; " $(calc) & del * `whoami` | type %PATH% ^& ver';

type Spawned = {
  file: string;
  args: readonly string[];
  options: SpawnOptions;
  child: EventEmitter;
};

function fakeSpawn() {
  const calls: Spawned[] = [];
  const spawn: SpawnFn = (file, args, options) => {
    const child = new EventEmitter();
    calls.push({ file, args, options, child });
    return child as unknown as ChildProcess;
  };
  return { calls, spawn };
}

const BASE_ENV = { PATH: '/usr/local/bin:relative/bin:/usr/bin', HOME: '/home/u' };

/** The options every notifier spawn must use. */
function expectSafeSpawn(s: Spawned, title: string, body: string) {
  expect(s.options.shell).toBe(false);
  expect(s.options.stdio).toBe('ignore');
  expect(s.options.windowsHide).toBe(true);
  expect(s.options.env?.COLLAB_NOTIFY_TITLE).toBe(title);
  expect(s.options.env?.COLLAB_NOTIFY_BODY).toBe(body);
}

describe('WIN_TOAST_SCRIPT', () => {
  it('reads the text only from the environment', () => {
    expect(WIN_TOAST_SCRIPT).toBe(
      [
        "$ErrorActionPreference = 'Stop'",
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
        "$t = $x.GetElementsByTagName('text')",
        '$t.Item(0).AppendChild($x.CreateTextNode($env:COLLAB_NOTIFY_TITLE)) | Out-Null',
        '$t.Item(1).AppendChild($x.CreateTextNode($env:COLLAB_NOTIFY_BODY)) | Out-Null',
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
      ].join('; '),
    );
  });
});

describe('osNotifier', () => {
  it('win32: System32 PowerShell by absolute path, the script as one argument, the text in env', () => {
    const { calls, spawn } = fakeSpawn();
    const logs: string[] = [];
    const notify = osNotifier((l) => void logs.push(l), {
      spawn,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', Path: 'C:\\x' },
    });
    notify('collab', BODY);
    expect(calls).toHaveLength(1);
    const s = calls[0]!;
    expect(s.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(s.file.endsWith('\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBe(true);
    expect(s.args).toEqual(['-NoProfile', '-NonInteractive', '-Command', WIN_TOAST_SCRIPT]);
    expect(s.args[3]).toBe(WIN_TOAST_SCRIPT);
    expectSafeSpawn(s, 'collab', BODY);
    expect(s.options.env?.Path).toBe('C:\\x'); // the rest of the environment is kept
    expect(s.args.some((a) => a.includes('#API-12'))).toBe(false);
    expect(logs).toEqual([]);
  });

  it('win32: hostile text stays out of every argument', () => {
    const { calls, spawn } = fakeSpawn();
    osNotifier(() => {}, { spawn, platform: 'win32', env: {} })(HOSTILE, HOSTILE);
    const s = calls[0]!;
    expect(s.args.some((a) => a.includes('rm -rf') || a.includes('whoami'))).toBe(false);
    expectSafeSpawn(s, HOSTILE, HOSTILE);
  });

  it('darwin: /usr/bin/osascript -l JavaScript reading the text through NSProcessInfo', () => {
    const { calls, spawn } = fakeSpawn();
    osNotifier(() => {}, { spawn, platform: 'darwin', env: BASE_ENV })('collab', BODY);
    const s = calls[0]!;
    expect(s.file).toBe('/usr/bin/osascript');
    expect(s.args).toEqual(['-l', 'JavaScript', '-e', MAC_NOTIFY_SCRIPT]);
    expect(MAC_NOTIFY_SCRIPT).toBe(
      [
        "ObjC.import('Foundation')",
        'const e = $.NSProcessInfo.processInfo.environment',
        'const app = Application.currentApplication()',
        'app.includeStandardAdditions = true',
        "app.displayNotification(e.objectForKey('COLLAB_NOTIFY_BODY').js, { withTitle: e.objectForKey('COLLAB_NOTIFY_TITLE').js })",
      ].join('; '),
    );
    expectSafeSpawn(s, 'collab', BODY);
    expect(s.args.some((a) => a.includes('#API-12'))).toBe(false);
  });

  it('NUL is stripped from the title and the body, in env and in arguments', () => {
    const NUL = String.fromCharCode(0);
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const { calls, spawn } = fakeSpawn();
      const notify = osNotifier(() => {}, {
        spawn,
        platform,
        env: BASE_ENV,
        isFile: (p) => p === '/usr/bin/notify-send',
      });
      notify(`col${NUL}lab`, `#A-1${NUL} x${NUL}`);
      const s = calls[0]!;
      expectSafeSpawn(s, 'collab', '#A-1 x');
      expect([...s.args, ...Object.values(s.options.env ?? {})].join('|')).not.toContain(NUL);
    }
  });

  it('with withoutBotKeys, no notifier env name or value is a configured key', () => {
    const keyA = fakeKey('a');
    const keyB = fakeKey('b');
    const bots = [{ key: keyA, keyEnv: 'COLLAB_BOT_KEY_A' }, { key: keyB }];
    const parent = {
      PATH: '/usr/bin',
      COLLAB_BOT_KEY_A: keyA,
      COLLAB_BOT_KEY: keyB,
      COPY: ` ${keyB}`,
      COLLAB_API_BASE: 'https://x.test',
    };
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const { calls, spawn } = fakeSpawn();
      osNotifier(() => {}, {
        spawn,
        platform,
        env: withoutBotKeys(parent, bots, platform),
        isFile: (p) => p === '/usr/bin/notify-send',
      })('collab', BODY);
      const env = calls[0]!.options.env ?? {};
      expect(env).toEqual({
        PATH: '/usr/bin',
        COLLAB_NOTIFY_TITLE: 'collab',
        COLLAB_NOTIFY_BODY: BODY,
      });
      for (const [k, v] of Object.entries(env)) {
        for (const key of [keyA, keyB]) {
          expect(k).not.toBe(key);
          expect(v?.trim()).not.toBe(key);
        }
      }
    }
  });

  it('linux: notify-send found on an absolute PATH entry, the text after --', () => {
    const { calls, spawn } = fakeSpawn();
    const notify = osNotifier(() => {}, {
      spawn,
      platform: 'linux',
      env: BASE_ENV,
      isFile: (p) => p === '/usr/bin/notify-send',
    });
    notify('collab', BODY);
    const s = calls[0]!;
    expect(s.file).toBe('/usr/bin/notify-send');
    expect(s.args).toEqual(['--app-name=collab', '--', 'collab', BODY]);
    expectSafeSpawn(s, 'collab', BODY);
  });

  it('linux: notify-send in a relative PATH entry is not used', () => {
    const { calls, spawn } = fakeSpawn();
    const logs: string[] = [];
    const notify = osNotifier((l) => void logs.push(l), {
      spawn,
      platform: 'linux',
      env: BASE_ENV,
      isFile: (p) => p === 'relative/bin/notify-send',
    });
    notify('collab', BODY);
    expect(calls).toEqual([]);
    expect(logs).toEqual(['notifications: notify-send not found; see this log']);
  });

  it('linux without notify-send: one log line, ever, and no spawn', () => {
    const { calls, spawn } = fakeSpawn();
    const logs: string[] = [];
    const notify = osNotifier((l) => void logs.push(l), {
      spawn,
      platform: 'linux',
      env: BASE_ENV,
      isFile: () => false,
    });
    notify('collab', BODY);
    notify('collab', BODY);
    expect(calls).toEqual([]);
    expect(logs).toEqual(['notifications: notify-send not found; see this log']);
  });

  it('a child error or a non-zero exit logs notification failed; exit 0 logs nothing', () => {
    const { calls, spawn } = fakeSpawn();
    const logs: string[] = [];
    const notify = osNotifier((l) => void logs.push(l), { spawn, platform: 'darwin', env: {} });
    notify('collab', BODY);
    notify('collab', BODY);
    notify('collab', BODY);
    calls[0]!.child.emit('error', new Error('spawn /usr/bin/osascript ENOENT'));
    calls[1]!.child.emit('exit', 1, null);
    calls[2]!.child.emit('exit', 0, null);
    expect(logs).toEqual([
      'notification failed: spawn /usr/bin/osascript ENOENT',
      'notification failed: exit 1',
    ]);
  });

  it('a child killed by a signal logs it', () => {
    const { calls, spawn } = fakeSpawn();
    const logs: string[] = [];
    osNotifier((l) => void logs.push(l), { spawn, platform: 'win32', env: {} })('collab', BODY);
    calls[0]!.child.emit('exit', null, 'SIGTERM');
    expect(logs).toEqual(['notification failed: SIGTERM']);
  });
});
