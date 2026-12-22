// Full app against an isolated browser profile. Never prints passwords/cookies.
// APP_BROWSER_URL defaults to local Development. ADMIN_PASSWORD is server-only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { connectChrome, waitFor } from './browser-harness.mjs';

const base = process.env.APP_BROWSER_URL ?? 'http://localhost:3112';
const executable = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dir = await mkdtemp('/tmp/shipshop-app-browser-');
const profile = join(dir, 'profile');
const artifacts = process.env.APP_BROWSER_ARTIFACTS ?? join(dir, 'evidence');
await mkdir(artifacts, { recursive: true });
const chrome = spawn(executable, ['--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-extensions', '--no-proxy-server', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const exited = once(chrome, 'exit');
let browser;
const evidence = [];
const record = check => { evidence.push(check); console.log(JSON.stringify(check)); };
try {
  browser = await connectChrome(profile);
  await browser.send('Runtime.enable');
  if (process.env.APP_BROWSER_TRUSTED_OIDC === '1') {
    assert.ok(process.env.VERCEL_OIDC_TOKEN);
    await browser.setOriginHeaders(new URL(base).origin, { 'x-vercel-trusted-oidc-idp-token': process.env.VERCEL_OIDC_TOKEN });
  }
  const evaluate = browser.evaluate;
  const visible = selector => `(() => { const n = document.querySelector(${JSON.stringify(selector)}); return !!n && n.getBoundingClientRect().height > 0; })()`;
  const button = name => `[...document.querySelectorAll('button')].find(n => n.textContent.trim() === ${JSON.stringify(name)})`;
  const navigate = async path => {
    await browser.send('Page.navigate', { url: new URL(path, base).href });
    await browser.until("document.readyState === 'complete' && !document.querySelector('nextjs-portal [data-nextjs-dialog]')");
  };
  const activate = async expression => {
    await evaluate(`${expression}.focus()`);
    await browser.key('Enter');
  };
  const screenshot = async name => {
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, name + '.png'), Buffer.from(data, 'base64'));
  };
  const retryInBrowser = async (label, api, prompt) => {
    const composer = `[aria-label="Message the ${label} assistant"]`;
    await browser.until(`document.querySelector(${JSON.stringify(composer)}) && !document.querySelector(${JSON.stringify(composer)}).disabled`);
    await evaluate(`(() => {
      window.__retryRequests = [];
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
        if (url.pathname === ${JSON.stringify(api)}) window.__retryRequests.push({
          method: args[1]?.method ?? 'GET', runId: response.headers.get('x-workflow-run-id')
        });
        return response;
      };
    })()`);
    await evaluate(`document.querySelector(${JSON.stringify(composer)}).focus()`);
    await browser.send('Input.insertText', { text: prompt });
    await browser.key('Enter');
    await browser.until("document.body.textContent.includes('This interrupted draft will be replaced.')");
    const submissions = await evaluate('window.__retryRequests');
    assert.equal(submissions.length, 1);
    const runId = submissions[0].runId;
    assert.ok(runId);
    await screenshot(label + '-retry-partial');
    await browser.send('Page.reload');
    await browser.until(`document.readyState === 'complete' && document.querySelector(${JSON.stringify(composer)})`);
    await browser.until(`document.querySelector(${JSON.stringify(composer)}) && !document.querySelector(${JSON.stringify(composer)}).disabled`);
    assert.ok(await evaluate(`performance.getEntriesByType('resource').some(n => n.name.includes(${JSON.stringify(api + '/')} + ${JSON.stringify(runId)} + '/stream'))`), 'Page refresh resumes the original run');
    assert.ok(await evaluate(`!performance.getEntriesByType('resource').some(n => new URL(n.name).pathname === ${JSON.stringify(api)})`), 'Refresh never submits a new message');
    assert.ok(!await evaluate("document.body.textContent.includes('This interrupted draft will be replaced.')"));
    assert.ok(await evaluate(`document.body.textContent.includes(${JSON.stringify(prompt)})`));
    await assertLayout(composer);
    await screenshot(label + '-retry-recovered');
    record({ area: label + ' real browser partial failure/refresh/same-run recovery', runId, passed: true });
  };
  const assertLayout = async selector => {
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'Page must not overflow horizontally');
    await waitFor(async () => {
      const rectangle = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x:r.x, right:r.right, y:r.y, bottom:r.bottom, width:innerWidth, height:innerHeight }; })()`);
      return rectangle.x >= -1 && rectangle.right <= rectangle.width + 1 && rectangle.y >= -1 && rectangle.bottom <= rectangle.height + 1;
    }, 'the composer to fit after the sheet transition');
  };
  for (const width of [320, 375, 768, 1440]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: width < 768 ? 640 : 900, deviceScaleFactor: 1, mobile: false });
    await navigate('/');
    await browser.until(visible('[aria-controls="shopping-agent-panel"]'));
    const opener = 'document.querySelector(\'[aria-controls="shopping-agent-panel"]\')';
    assert.ok(await evaluate(`${opener}.getBoundingClientRect().width >= 44`));
    await activate(opener);
    await browser.until(visible('[aria-label="Message the shopping assistant"]'));
    await assertLayout('[aria-label="Message the shopping assistant"]');
    if (width < 768) {
      await browser.until("document.querySelector('[role=dialog]')?.textContent.includes('Shopping assistant')");
      const dialogName = await evaluate("(() => { const n=document.querySelector('[role=dialog]');return document.getElementById(n.getAttribute('aria-labelledby'))?.textContent })()");
      assert.equal(dialogName, 'Shopping assistant');
      for (let i = 0; i < 9; i++) {
        await browser.key('Tab');
        assert.ok(await evaluate("document.querySelector('[role=dialog]').contains(document.activeElement)"), 'Modal must retain keyboard focus');
      }
      await screenshot('shopping-' + width);
      await browser.key('Escape');
      await browser.until("!document.querySelector('[role=dialog]')");
      assert.ok(await evaluate(`document.activeElement === ${opener}`), 'Closing chat restores the opener');
      await activate(opener);
      await browser.until(visible('[role="dialog"] [data-slot="sidebar-header"]'));
      await activate("document.querySelector('[role=dialog] > button')");
      await browser.until("!document.querySelector('[role=dialog]')");
    } else {
      await screenshot('shopping-' + width);
      await activate(opener);
    }
    record({ area: 'shopping layout/keyboard', width, passed: true });
  }
  // Effective CSS viewport of 1280px at 200% zoom, plus a short-screen case.
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 400, deviceScaleFactor: 2, mobile: false });
  await navigate('/?chat=open');
  await browser.until(visible('[aria-label="Message the shopping assistant"]'));
  await assertLayout('[aria-label="Message the shopping assistant"]');
  record({ area: 'shopping reflow', width: 640, height: 400, passed: true, note: 'Effective viewport; not browser zoom or physical keyboard proof' });

  if (process.env.APP_BROWSER_RETRY === '1') {
    await retryInBrowser('shopping', '/api/chat', 'Call searchProducts exactly once with limit 2. Then name the two products and their prices.');
  }
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 700, deviceScaleFactor: 1, mobile: false });
  await navigate('/search');
  await browser.until("document.querySelector('main a[href^=\"/products/\"]')");
  const productPath = await evaluate("document.querySelector('main a[href^=\"/products/\"]').getAttribute('href')");
  await navigate(productPath);
  await browser.until(`${button('Add to Cart')} && !${button('Add to Cart')}.disabled`);
  await activate(button('Add to Cart'));
  await browser.until("document.querySelector('[role=dialog] [aria-label^=\"Increase quantity of\"]')");
  const cart = 'document.querySelector(\'[role="dialog"]\')';
  await browser.until(`${cart}.querySelector('ul').getAttribute('aria-busy') === 'false'`);
  const cartText = await evaluate(`${cart}.textContent`);
  const subtotal = async () => evaluate(`${cart}.querySelector('[data-slot=sheet-footer] span:last-child').textContent`);
  const initialSubtotal = await subtotal();
  assert.ok(cartText.includes('Shopping Cart (1)'));
  await activate(`${cart}.querySelector('[aria-label^="Increase quantity of"]')`);
  await browser.until(`${cart}.textContent.includes('Shopping Cart (2)')`);
  await browser.until(`${cart}.querySelector('ul').getAttribute('aria-busy') === 'false'`);
  assert.ok(await evaluate("document.activeElement.getAttribute('aria-label')?.startsWith('Increase quantity of')"), 'Quantity update retains keyboard focus');
  const increasedSubtotal = await subtotal();
  const amount = value => Number(value.replace(/[^0-9.]/g, ''));
  assert.equal(amount(increasedSubtotal), amount(initialSubtotal) * 2, 'Subtotal follows quantity');
  await activate(`${cart}.querySelector('[aria-label^="Decrease quantity of"]')`);
  await browser.until(`${cart}.textContent.includes('Shopping Cart (1)')`);
  await browser.until(`${cart}.querySelector('ul').getAttribute('aria-busy') === 'false'`);
  assert.ok(await evaluate("document.activeElement.getAttribute('aria-label')?.startsWith('Decrease quantity of')"), 'Quantity update retains keyboard focus');
  assert.equal(await subtotal(), initialSubtotal);
  assert.ok(await evaluate(`${button('Checkout')}.disabled`));
  await screenshot('cart-375');
  await browser.key('Escape');
  await browser.until("!document.querySelector('[role=dialog]')");
  assert.ok(await evaluate("document.activeElement.id === 'shopping-cart-trigger'"));
  await navigate(productPath);
  await activate("document.querySelector('#shopping-cart-trigger')");
  await browser.until(`${cart}.textContent.includes('Shopping Cart (1)')`);
  await browser.until(`${cart}.querySelector('ul').getAttribute('aria-busy') === 'false'`);
  await activate(`${cart}.querySelector('[aria-label^="Remove "]')`);
  await browser.until(`${cart}.textContent.includes('Your cart is empty')`);
  record({ area: 'real product/cart add/quantity/refresh/remove/disabled checkout', passed: true });

  assert.ok(process.env.ADMIN_PASSWORD, 'Set ADMIN_PASSWORD privately for the admin walkthrough');
  await navigate('/admin/login');
  await browser.until("document.querySelector('#password')");
  await evaluate(`document.querySelector('#password').value = ${JSON.stringify(process.env.ADMIN_PASSWORD)}`);
  await activate(button('Sign in'));
  await browser.until(visible('[aria-label="Message the admin assistant"]'));
  for (const width of [320, 375, 768, 1440]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: width < 768 ? 640 : 900, deviceScaleFactor: 1, mobile: false });
    await assertLayout('[aria-label="Message the admin assistant"]');
    await evaluate("document.querySelector('[aria-label=\"Message the admin assistant\"]').focus()");
    await browser.until("!document.querySelector('[aria-label=\"Message the admin assistant\"]').disabled");
    await browser.send('Input.insertText', { text: 'Keyboard check' });
    await browser.until("!document.querySelector('[aria-label=\"Send message\"]').disabled");
    await browser.key('Tab');
    assert.ok(await evaluate("document.activeElement.getAttribute('aria-label') === 'Send message'"));
    assert.ok(await evaluate("document.activeElement.getBoundingClientRect().width >= 44"));
    await screenshot('admin-' + width);
    record({ area: 'admin layout/keyboard', width, passed: true });
  }
  if (process.env.APP_BROWSER_RETRY === '1') {
    await activate(button('New conversation'));
    await retryInBrowser('admin', '/api/admin/chat', 'Call getInventoryStock exactly once with limit 2 page 1. Then give the product names and stock without calculations.');
  }
  await activate(button('Sign out'));
  await browser.until("location.pathname === '/admin/login'");
  record({ area: 'admin login/logout', passed: true });
  assert.deepEqual(browser.browserErrors, [], 'No uncaught browser exceptions');
  await writeFile(join(artifacts, 'results.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: true, checks: evidence, artifacts }));
} catch (error) {
  if (browser) {
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, 'failure.png'), Buffer.from(data, 'base64'));
    console.error(await browser.evaluate(`JSON.stringify([...document.querySelectorAll('textarea')].map(n => ({name:n.getAttribute('aria-label'), rectangle:n.getBoundingClientRect().toJSON(), viewport:[innerWidth,innerHeight]})))`));
  }
  throw error;
} finally {
  browser?.close();
  chrome.kill('SIGTERM');
  await exited;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
