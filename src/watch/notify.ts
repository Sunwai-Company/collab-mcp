// Desktop notifications through the operating system's own tool, with no dependency: PowerShell on
// Windows, `osascript` (JavaScript for Automation) on macOS, `notify-send` elsewhere. The text comes
// from the server (ticket display ids), so it is never part of a script and never reaches a shell:
// every child starts without one, by absolute path, with the title and body in COLLAB_NOTIFY_TITLE /
// COLLAB_NOTIFY_BODY, which the fixed Windows and macOS scripts read. The caller passes an
// environment without any bot key (`withoutBotKeys`). `notify-send` has no way to read text from
// the environment, so there they are its last two arguments, after `--` (never read as options). A
// failure reported later by the child can only be logged.

import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { findOnPosix, system32, type SpawnFn } from './proc.js';

type Log = (line: string) => void;

/** The Windows toast, built from the environment only (PowerShell's own AppUserModelID). */
export const WIN_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$t = $x.GetElementsByTagName('text')",
  '$t.Item(0).AppendChild($x.CreateTextNode($env:COLLAB_NOTIFY_TITLE)) | Out-Null',
  '$t.Item(1).AppendChild($x.CreateTextNode($env:COLLAB_NOTIFY_BODY)) | Out-Null',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
].join('; ');

/**
 * The macOS notification (JavaScript for Automation), built from the environment only. Read through
 * `NSProcessInfo`, which decodes UTF-8 (AppleScript's `system attribute` would garble Chinese).
 */
export const MAC_NOTIFY_SCRIPT = [
  "ObjC.import('Foundation')",
  'const e = $.NSProcessInfo.processInfo.environment',
  'const app = Application.currentApplication()',
  'app.includeStandardAdditions = true',
  "app.displayNotification(e.objectForKey('COLLAB_NOTIFY_BODY').js, { withTitle: e.objectForKey('COLLAB_NOTIFY_TITLE').js })",
].join('; ');

export type NotifyDeps = {
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** `true` for an existing regular file (the `notify-send` lookup); the disk when absent. */
  isFile?: (p: string) => boolean;
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The watcher's `notify`. A synchronous spawn failure throws (the watcher tries the toast again
 * next tick); a child `error` or a non-zero exit is logged as `notification failed: …`. Without
 * `notify-send` (Linux and others) it logs that once and shows nothing.
 */
export function osNotifier(log: Log, deps: NotifyDeps = {}): (title: string, body: string) => void {
  const spawn: SpawnFn = deps.spawn ?? nodeSpawn;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;

  /** `notify-send`'s path, looked up once on first use; `null` when it is not there. */
  let notifySend: string | null | undefined;

  function program(title: string, body: string): { file: string; args: string[] } | null {
    if (platform === 'win32') {
      return {
        file: system32('WindowsPowerShell\\v1.0\\powershell.exe', env),
        args: ['-NoProfile', '-NonInteractive', '-Command', WIN_TOAST_SCRIPT],
      };
    }
    if (platform === 'darwin') {
      return { file: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', MAC_NOTIFY_SCRIPT] };
    }
    if (notifySend === undefined) {
      notifySend = findOnPosix('notify-send', env, deps.isFile);
      if (notifySend === null) log('notifications: notify-send not found; see this log');
    }
    if (notifySend === null) return null;
    return { file: notifySend, args: ['--app-name=collab', '--', title, body] };
  }

  return (rawTitle, rawBody) => {
    // A NUL cannot travel in an environment variable or an argument (spawn would throw).
    const title = rawTitle.replaceAll('\0', '');
    const body = rawBody.replaceAll('\0', '');
    const p = program(title, body);
    if (p === null) return;
    const options: SpawnOptions = {
      shell: false,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, COLLAB_NOTIFY_TITLE: title, COLLAB_NOTIFY_BODY: body },
    };
    const child = spawn(p.file, p.args, options);
    child.on('error', (err) => log(`notification failed: ${messageOf(err)}`));
    child.on('exit', (code, signal) => {
      if (code === 0) return;
      log(`notification failed: ${code === null ? (signal ?? 'no exit code') : `exit ${code}`}`);
    });
  };
}
