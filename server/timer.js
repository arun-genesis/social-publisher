import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HOME, readJson } from './store.js';

const run = promisify(execFile);
export const TASK = 'Social Publisher';

async function powershell(script) {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 });
  return stdout.trim();
}

async function findNode() {
  if (basename(process.execPath).toLowerCase() === 'node.exe') return process.execPath;
  const { stdout } = await run('where.exe', ['node'], { windowsHide: true });
  return stdout.split(/\r?\n/)[0].trim();
}

const quoted = (text) => `'${text.replaceAll("'", "''")}'`;

/** A Windows scheduled task that posts what is due every 5 minutes, also when the Claude app is closed. */
export function createTimer({ home = HOME, task = TASK } = {}) {
  return {
    async turnOn() {
      if (process.platform !== 'win32') throw new Error('Scheduling Instagram posts works on Windows only.');
      // The task runs a copy in the plugin's own folder, because Windows cannot see inside the Claude app's folder.
      const app = join(home, 'app');
      mkdirSync(app, { recursive: true });
      cpSync(dirname(fileURLToPath(import.meta.url)), app, { recursive: true });
      writeFileSync(join(app, 'package.json'), '{"type":"module"}');
      const node = await findNode();
      await powershell([
        "$ErrorActionPreference = 'Stop'",
        // conhost --headless keeps a black window from flashing every 5 minutes
        `$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\conhost.exe" -Argument ${quoted(`--headless "${node}" "${join(app, 'worker.js')}"`)}`,
        '$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)',
        '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2)',
        `Register-ScheduledTask -TaskName ${quoted(task)} -Action $action -Trigger $trigger -Settings $settings -Description 'Posts scheduled Instagram posts for the Social Publisher plugin.' -Force | Out-Null`,
      ].join('\n'));
    },

    async state() {
      if (process.platform !== 'win32') return 'not available on this system';
      const state = await powershell(`(Get-ScheduledTask -TaskName ${quoted(task)} -ErrorAction SilentlyContinue).State`).catch(() => '');
      const lastRun = readJson(join(home, 'last-run.json'))?.at;
      if (!state) return 'off (it turns on with the first Instagram post)';
      return state === 'Disabled' ? 'turned off in Windows Task Scheduler' : `on, last ran ${lastRun ?? 'not yet'}`;
    },
  };
}
