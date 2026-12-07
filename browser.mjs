import { existsSync } from 'node:fs';
import { join } from 'node:path';

const local = process.env.LOCALAPPDATA ?? '';
const candidates = [
  [process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'],
  [process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'],
  [local, 'Google/Chrome/Application/chrome.exe'],
  [process.env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'],
  [process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'],
];

export const browserPath = candidates.filter(([root]) => root).map(([root, target]) => join(root, target)).find(existsSync);
export const appDirectory = local ? join(local, 'Medical Radar') : null;
