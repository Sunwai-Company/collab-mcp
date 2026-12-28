import { describe, expect, it } from 'vitest';
import { quoteArg, taskName, taskXml } from '../../src/service/task.js';

const xml = taskXml({
  userId: 'PC\\Ann & Bob',
  conhost: 'C:\\Windows\\System32\\conhost.exe',
  node: 'C:\\Program Files\\nodejs\\node.exe',
  script: 'C:\\Users\\a\\pkg\\dist\\service.js',
  config: 'C:\\Users\\a\\.collab\\my watch.json',
  workingDir: 'C:\\Users\\a\\.collab',
});

describe('taskXml', () => {
  it('starts at this user’s logon only, without elevation or a stored password', () => {
    expect(xml).toContain('<LogonTrigger>');
    expect(xml.match(/<UserId>PC\\Ann &amp; Bob<\/UserId>/g)).toHaveLength(2);
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
  });

  it('keeps running on battery and without a time limit, one instance at a time', () => {
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
  });

  it('runs the service without a window, with every path quoted', () => {
    expect(xml).toContain('<Command>C:\\Windows\\System32\\conhost.exe</Command>');
    expect(xml).toContain(
      '<Arguments>--headless &quot;C:\\Program Files\\nodejs\\node.exe&quot; ' +
        '&quot;C:\\Users\\a\\pkg\\dist\\service.js&quot; run ' +
        '--config &quot;C:\\Users\\a\\.collab\\my watch.json&quot;</Arguments>',
    );
  });
});

describe('quoteArg', () => {
  it('refuses a quote or a line break, and doubles a trailing backslash', () => {
    expect(() => quoteArg('a"b')).toThrow();
    expect(() => quoteArg('a\nb')).toThrow();
    expect(quoteArg('C:\\')).toBe('"C:\\\\"');
  });
});

describe('taskName', () => {
  it('is collab-watch, or collab-watch-<name> for a plain name', () => {
    expect(taskName(undefined)).toBe('collab-watch');
    expect(taskName('devops')).toBe('collab-watch-devops');
    for (const bad of ['a b', '..\\x', '', 'x'.repeat(41)])
      expect(() => taskName(bad)).toThrow('--name');
  });
});
