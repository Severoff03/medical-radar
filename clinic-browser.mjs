import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { appDirectory, browserPath } from './browser.mjs';

export const cabinetOrigin = 'https://lk.fdoctor.ru';
const profile = appDirectory && join(appDirectory, 'Clinic');
let session;
let operation = Promise.resolve();

export class CabinetError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function remembered() {
  return !!profile && existsSync(join(profile, 'Default', 'Preferences'));
}

function officialPage(context) {
  return context.pages().find(page => page.url().startsWith(`${cabinetOrigin}/`));
}

async function getPage(visible) {
  if (!browserPath || !profile) throw new CabinetError('Для открытия кабинета нужен Chrome или Edge.');
  if (visible && session?.headless) await session.context.close();
  if (!session) {
    if (!visible && !remembered()) throw new CabinetError('Подключите кабинет и войдите на сайте клиники.', 401);
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: browserPath, headless: !visible, viewport: null, acceptDownloads: false,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const current = { context, headless: !visible };
    session = current;
    context.on('close', () => {
      if (session === current) session = null;
    });
  }
  let page = officialPage(session.context);
  if (!page) {
    page = session.context.pages().find(page => page.url() === 'about:blank') ?? await session.context.newPage();
    await page.goto(`${cabinetOrigin}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  }
  return page;
}

function serialize(start) {
  const next = operation.then(start);
  operation = next.catch(() => {});
  return next;
}

async function signedIn(page) {
  try {
    return await page.evaluate(origin => location.origin === origin
      && !!localStorage.getItem('auth-token') && !!Number(localStorage.getItem('auth-pid')), cabinetOrigin);
  } catch {
    return false;
  }
}

export async function getCabinetStatus() {
  const page = session && officialPage(session.context);
  return { connected: !!page && await signedIn(page), remembered: remembered() };
}

export function openCabinet(booking = false) {
  return serialize(async () => {
    const page = await getPage(true);
    await page.bringToFront();
    const connected = await signedIn(page);
    if (booking && connected && new URL(page.url()).pathname !== '/record') {
      await page.goto(`${cabinetOrigin}/record`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    }
    return { connected };
  });
}

export function withCabinet(readSchedule) {
  return serialize(async () => {
    async function read(page) {
      if (!await signedIn(page)) throw new CabinetError('Войдите в личный кабинет клиники, затем запустите подбор снова.', 401);
      return readSchedule(page);
    }
    const page = await getPage(false);
    try {
      return await read(page);
    } catch (error) {
      if (!page.isClosed()) throw error;
      return read(await getPage(false));
    }
  });
}
