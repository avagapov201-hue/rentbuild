import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const root = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(root, 'e2e');
fs.mkdirSync(outDir, { recursive: true });

const WEB = 'http://127.0.0.1:5174';
const API = 'http://127.0.0.1:3001';
const scenario = process.argv[2];

if (!scenario) {
  console.error('scenario argument required');
  process.exit(2);
}

function writeJson(name, data) {
  fs.writeFileSync(path.join(outDir, name), JSON.stringify(data, null, 2));
}

async function api(pathname) {
  const response = await fetch(`${API}${pathname}`);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function snapshot(label) {
  const [pick, stock, operations] = await Promise.all([
    api('/picks/current'),
    api('/stock'),
    api('/operations'),
  ]);
  const data = { label, pick, stock, operations };
  writeJson(`${label}.json`, data);
  return data;
}

function stockQty(stockBody, skuCode, locationCode) {
  const item = (stockBody.items ?? []).find(
    (row) => row.skuCode === skuCode && row.locationCode === locationCode,
  );
  return item ? Number(item.qty) : 0;
}

function pickOps(operationsBody) {
  return (operationsBody.items ?? []).filter((row) => row.type === 'pick');
}

async function fillStep(page, value, buttonName) {
  const input = page.locator('.pick-action input');
  await input.waitFor({ state: 'visible' });
  await input.fill(String(value));
  await page.getByRole('button', { name: buttonName }).click();
}

async function identifyAllocation(page, cell, sku, qty) {
  await fillStep(page, cell, 'Подтвердить шаг');
  await page.getByText('Шаг: SKU').waitFor();
  await fillStep(page, sku, 'Подтвердить шаг');
  await page.getByText('Шаг: Количество').waitFor();
  await fillStep(page, qty, 'Подтвердить количество шага');
}

async function identifyBoth(page, qty1, qty2) {
  await identifyAllocation(page, 'LOC-PICK-A', 'SKU-TEST-001', qty1);
  await page.getByText('Строка 2 из 2').waitFor();
  await identifyAllocation(page, 'LOC-PICK-A', 'SKU-TEST-002', qty2);
}

async function layoutEvidence(page, viewport) {
  await page.setViewportSize(viewport);
  await page.waitForTimeout(250);
  return page.evaluate(() => {
    const flow = document.querySelector('.pick-flow');
    const style = flow ? getComputedStyle(flow) : null;
    const buttons = [...document.querySelectorAll('.pick-flow button, .pick-action button')].map(
      (button) => {
        const rect = button.getBoundingClientRect();
        return {
          text: button.textContent?.trim() ?? '',
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          visible: rect.width > 0 && rect.height > 0,
        };
      },
    );
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      pickFlowColumns: style?.gridTemplateColumns ?? null,
      pickFlowDisplay: style?.display ?? null,
      buttons,
    };
  });
}

async function openStand(page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(WEB, { waitUntil: 'networkidle' });
  await page.getByText('FBS-PICK-001').waitFor();
}

async function reserve(page) {
  await page.getByRole('button', { name: 'Зарезервировать заказ отбора' }).click();
  await page.getByText('Заказ отбора зарезервирован').waitFor();
  await page.getByText('Статус: reserved').waitFor();
}

function fail(result, message) {
  result.passed = false;
  result.error = message;
  writeJson(`${scenario}.json`, result);
  console.error(message);
  process.exit(1);
}

const result = {
  scenario,
  startedAt: new Date().toISOString(),
  web: WEB,
  api: API,
  passed: false,
};

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
});

try {
  const page = await browser.newPage();
  const confirms = [];
  page.on('response', async (response) => {
    if (
      response.url().includes('/picks/') &&
      response.url().includes('/confirm') &&
      response.request().method() === 'POST'
    ) {
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      confirms.push({
        httpStatus: response.status(),
        body,
      });
    }
  });

  await openStand(page);

  if (scenario === 's1-full-pick') {
    const open = await snapshot('s1-open');
    const mobileOpen = await layoutEvidence(page, { width: 390, height: 844 });
    await page.screenshot({ path: path.join(outDir, 's1-open-390.png'), fullPage: true });
    const desktopOpen = await layoutEvidence(page, { width: 1440, height: 900 });
    await page.screenshot({ path: path.join(outDir, 's1-open-1440.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });

    await reserve(page);
    const reserved = await snapshot('s1-reserved');
    const beforeOps = pickOps(reserved.operations.body).length;
    const before = {
      pick1: stockQty(reserved.stock.body, 'SKU-TEST-001', 'LOC-PICK-A'),
      pick2: stockQty(reserved.stock.body, 'SKU-TEST-002', 'LOC-PICK-A'),
      pack1: stockQty(reserved.stock.body, 'SKU-TEST-001', 'PACK-01'),
      pack2: stockQty(reserved.stock.body, 'SKU-TEST-002', 'PACK-01'),
    };

    await identifyBoth(page, 4, 2);
    await page.getByRole('button', { name: 'Подтвердить полный отбор' }).waitFor();
    const afterLocal = await snapshot('s1-after-local-steps');
    const twoConfirm = {
      localStepButtonsDoNotPost:
        pickOps(afterLocal.operations.body).length === beforeOps &&
        stockQty(afterLocal.stock.body, 'SKU-TEST-001', 'LOC-PICK-A') === before.pick1 &&
        stockQty(afterLocal.stock.body, 'SKU-TEST-002', 'LOC-PICK-A') === before.pick2 &&
        stockQty(afterLocal.stock.body, 'SKU-TEST-001', 'PACK-01') === before.pack1 &&
        stockQty(afterLocal.stock.body, 'SKU-TEST-002', 'PACK-01') === before.pack2 &&
        afterLocal.pick.body.order?.status === 'reserved',
      secondConfirmRequired: await page
        .getByRole('button', { name: 'Подтвердить полный отбор' })
        .isVisible(),
      unpostedNotice: await page.getByText('Складское движение ещё не проведено.').isVisible(),
      localDrafts: await page.locator('.pick-action li').allTextContents(),
    };
    await page.screenshot({ path: path.join(outDir, 's1-before-final-confirm.png'), fullPage: true });

    const confirmPromise = page.waitForResponse(
      (response) => response.url().includes('/confirm') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Подтвердить полный отбор' }).click();
    const confirmResponse = await confirmPromise;
    const confirmBody = await confirmResponse.json();
    await page.getByText('Полный отбор подтверждён сервером').waitFor();
    await page.getByText('Статус: ready_to_pack').waitFor();
    const done = await snapshot('s1-ready-to-pack');
    const mobileReady = await layoutEvidence(page, { width: 390, height: 844 });
    await page.screenshot({ path: path.join(outDir, 's1-ready-390.png'), fullPage: true });
    const desktopReady = await layoutEvidence(page, { width: 1440, height: 900 });
    await page.screenshot({ path: path.join(outDir, 's1-ready-1440.png'), fullPage: true });

    result.openStatus = open.pick.body.order?.status;
    result.reservedStatus = reserved.pick.body.order?.status;
    result.rawConfirm = {
      httpStatus: confirmResponse.status(),
      status: confirmBody.status,
      moved: confirmBody.moved,
      exceptionCode: confirmBody.exceptionCode ?? null,
    };
    result.postconditions = {
      orderStatus: done.pick.body.order?.status,
      pickable: done.pick.body.pickable,
      packSku1: stockQty(done.stock.body, 'SKU-TEST-001', 'PACK-01'),
      packSku2: stockQty(done.stock.body, 'SKU-TEST-002', 'PACK-01'),
      pickSku1: stockQty(done.stock.body, 'SKU-TEST-001', 'LOC-PICK-A'),
      pickSku2: stockQty(done.stock.body, 'SKU-TEST-002', 'LOC-PICK-A'),
      pickOps: pickOps(done.operations.body).length,
    };
    result.twoConfirm = twoConfirm;
    result.responsive = { mobileOpen, desktopOpen, mobileReady, desktopReady };
    result.uiReadyText = await page.getByText('Заказ готов к упаковке в PACK-01.').isVisible();
    result.passed =
      result.openStatus === 'open' &&
      result.reservedStatus === 'reserved' &&
      confirmBody.status === 'ready_to_pack' &&
      confirmBody.moved === true &&
      result.postconditions.orderStatus === 'ready_to_pack' &&
      result.postconditions.packSku1 === 4 &&
      result.postconditions.packSku2 === 2 &&
      twoConfirm.localStepButtonsDoNotPost &&
      twoConfirm.secondConfirmRequired &&
      mobileReady.overflowX === false &&
      desktopReady.overflowX === false &&
      mobileOpen.overflowX === false &&
      desktopOpen.overflowX === false;
  } else if (scenario === 's2-shortage-moved-false' || scenario === 's3-shortage-moved-true') {
    const movedExpected = scenario === 's3-shortage-moved-true';
    const qty1 = movedExpected ? 4 : 3;
    const qty2 = movedExpected ? 1 : 1;
    await reserve(page);
    const reserved = await snapshot(`${scenario}-reserved`);
    await identifyBoth(page, qty1, qty2);

    const shortageButtons = page.getByRole('button', { name: /Сообщить о недоборе/ });
    const shortageParagraphs = page.locator('p.pick-shortage');
    const ux = {
      shortageButtonCount: await shortageButtons.count(),
      shortageParagraphCount: await shortageParagraphs.count(),
      shortageButtonTexts: await shortageButtons.allTextContents(),
      shortageParagraphTexts: await shortageParagraphs.allTextContents(),
    };
    await page.screenshot({
      path: path.join(outDir, `${scenario}-before-confirm.png`),
      fullPage: true,
    });

    const confirmPromise = page.waitForResponse(
      (response) => response.url().includes('/confirm') && response.request().method() === 'POST',
    );
    await shortageButtons.first().click();
    const confirmResponse = await confirmPromise;
    const confirmBody = await confirmResponse.json();
    await page.getByText('Задание отбора остановлено сервером', { exact: false }).waitFor({
      timeout: 5000,
    }).catch(() => undefined);
    await page.locator('.pick-flow .error, .pick-action .error, p.error').first().waitFor();
    const after = await snapshot(`${scenario}-after`);
    const notice = await page.locator('p.ok').allTextContents();
    const errors = await page.locator('p.error').allTextContents();

    result.rawConfirm = {
      httpStatus: confirmResponse.status(),
      status: confirmBody.status,
      moved: confirmBody.moved,
      exceptionCode: confirmBody.exceptionCode ?? null,
      exceptionMessage: confirmBody.exceptionMessage ?? null,
    };
    result.ui = { notice, errors, ux };
    result.postconditions = {
      orderStatus: after.pick.body.order?.status,
      taskStatus: after.pick.body.task?.status,
      exceptionCode: after.pick.body.task?.exceptionCode ?? null,
      pickable: after.pick.body.pickable,
      packSku1: stockQty(after.stock.body, 'SKU-TEST-001', 'PACK-01'),
      packSku2: stockQty(after.stock.body, 'SKU-TEST-002', 'PACK-01'),
      pickSku1: stockQty(after.stock.body, 'SKU-TEST-001', 'LOC-PICK-A'),
      pickSku2: stockQty(after.stock.body, 'SKU-TEST-002', 'LOC-PICK-A'),
      pickOps: pickOps(after.operations.body).length,
      reservedPick1: (after.stock.body.items ?? []).find(
        (row) => row.skuCode === 'SKU-TEST-001' && row.locationCode === 'LOC-PICK-A',
      )?.reservedQty,
      reservedPick2: (after.stock.body.items ?? []).find(
        (row) => row.skuCode === 'SKU-TEST-002' && row.locationCode === 'LOC-PICK-A',
      )?.reservedQty,
    };
    result.reservedBefore = {
      pick1: stockQty(reserved.stock.body, 'SKU-TEST-001', 'LOC-PICK-A'),
      pick2: stockQty(reserved.stock.body, 'SKU-TEST-002', 'LOC-PICK-A'),
    };

    const movedOk = confirmBody.moved === movedExpected;
    const shortageOk =
      confirmBody.status === 'exception' && confirmBody.exceptionCode === 'pick_shortage';
    const notReady = after.pick.body.order?.status !== 'ready_to_pack';
    const exceptionTask = after.pick.body.task?.status === 'exception';
    let stockOk = false;
    if (!movedExpected) {
      stockOk =
        result.postconditions.packSku1 === 0 &&
        result.postconditions.packSku2 === 0 &&
        result.postconditions.pickSku1 === result.reservedBefore.pick1 &&
        result.postconditions.pickSku2 === result.reservedBefore.pick2 &&
        result.postconditions.pickOps === 0;
    } else {
      stockOk =
        result.postconditions.packSku1 === 4 &&
        result.postconditions.packSku2 === 0 &&
        result.postconditions.pickSku1 === result.reservedBefore.pick1 - 4 &&
        result.postconditions.pickSku2 === result.reservedBefore.pick2 &&
        result.postconditions.pickOps === 1;
    }
    result.passed = movedOk && shortageOk && notReady && exceptionTask && stockOk;

    if (result.passed) {
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByText('FBS-PICK-001').waitFor();
      const reloadText = await page.locator('body').innerText();
      result.reload = {
        detailsUnavailable: reloadText.includes(
          'Детали недобора и история строк недоступны после обновления.',
        ),
        stillException: reloadText.includes('Статус: reserved') || reloadText.includes('исключен'),
        noReadyToPack: !reloadText.includes('Статус: ready_to_pack'),
        noShortageButton: (await page.getByRole('button', { name: /Сообщить о недоборе/ }).count()) === 0,
        bodyExcerpt: reloadText.slice(0, 2500),
      };
      await page.screenshot({
        path: path.join(outDir, `${scenario}-reload.png`),
        fullPage: true,
      });
      const mobileReload = await layoutEvidence(page, { width: 390, height: 844 });
      await page.screenshot({
        path: path.join(outDir, `${scenario}-reload-390.png`),
        fullPage: true,
      });
      const desktopReload = await layoutEvidence(page, { width: 1440, height: 900 });
      await page.screenshot({
        path: path.join(outDir, `${scenario}-reload-1440.png`),
        fullPage: true,
      });
      result.reload.responsive = { mobileReload, desktopReload };
      result.passed =
        result.passed &&
        result.reload.detailsUnavailable &&
        result.reload.noReadyToPack &&
        result.reload.noShortageButton &&
        mobileReload.overflowX === false &&
        desktopReload.overflowX === false;
    }
  } else {
    fail(result, `unknown scenario ${scenario}`);
  }

  result.confirms = confirms;
  result.finishedAt = new Date().toISOString();
  writeJson(`${scenario}.json`, result);
  if (!result.passed) {
    console.error(`${scenario} FAILED`);
    await browser.close();
    process.exit(1);
  }
  console.log(`${scenario} PASSED`);
} catch (error) {
  result.error = String(error && error.stack ? error.stack : error);
  writeJson(`${scenario}-failure.json`, result);
  console.error(result.error);
  await browser.close();
  process.exit(1);
}

await browser.close();
