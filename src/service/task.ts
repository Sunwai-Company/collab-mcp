// The Windows scheduled task that starts the watcher when the person signs in to Windows: their own
// account, no elevation, no stored password, no window. The bot key is never in it: a task started
// at logon sees the person's user environment variables.

export type TaskInput = {
  /** `DOMAIN\user`. */
  userId: string;
  conhost: string;
  node: string;
  script: string;
  config: string;
  workingDir: string;
};

const xmlText = (s: string): string =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** One argument of a Windows command line. A Windows path never holds a `"`, so one is refused. */
export function quoteArg(s: string): string {
  if (/["\r\n\0]/.test(s)) throw new Error('a path with a quote or a line break is not supported');
  return `"${s.replace(/\\+$/, (m) => m + m)}"`;
}

/** The task's name; `name` tells several watchers on one computer apart. */
export function taskName(name: string | undefined): string {
  if (name === undefined) return 'collab-watch';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) {
    throw new Error('--name takes 1 to 40 letters, digits, "-" or "_"');
  }
  return `collab-watch-${name}`;
}

export function taskXml(t: TaskInput): string {
  const args = [
    '--headless',
    quoteArg(t.node),
    quoteArg(t.script),
    'run',
    '--config',
    quoteArg(t.config),
  ].join(' ');
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs collab-watch: tells you about collab tickets for your bots and starts the ones labelled AUTO_RUN.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlText(t.userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlText(t.userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>10</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlText(t.conhost)}</Command>
      <Arguments>${xmlText(args)}</Arguments>
      <WorkingDirectory>${xmlText(t.workingDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}
