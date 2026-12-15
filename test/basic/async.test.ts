import { expect, test } from '@rstest/playwright';
import { logger } from '@rsbuild/core';
import {
  delay,
  getRandomPort,
  gotoPage,
  proxyConsole,
  proxyPageConsole,
} from './helper';
import {
  count404Response,
  createBlockMiddleware,
  createRsbuildWithMiddleware,
} from './helper';

test('should work when blocking async chunk', async ({ page }) => {
  logger.level = 'verbose';
  const { logs, restore } = proxyConsole();
  const blockedMiddleware = createBlockMiddleware({
    blockNum: 3,
    urlPrefix: '/static/js/async/src_AsyncCompTest_tsx.js',
  });
  const rsbuild = await createRsbuildWithMiddleware(blockedMiddleware, {});

  await gotoPage(page, rsbuild);
  const compTestElement = page.locator('#async-comp-test');
  await expect(compTestElement).toHaveText('Hello AsyncCompTest');
  const blockedResponseCount = count404Response(
    logs,
    '/static/js/async/src_AsyncCompTest_tsx.js',
  );
  expect(blockedResponseCount).toBe(3);
  await rsbuild.server.close();
  restore();
  logger.level = 'log';
});

test('should work when blocking async css chunk`', async ({ page }) => {
  logger.level = 'verbose';
  const { logs, restore } = proxyConsole();
  const blockedMiddleware = createBlockMiddleware({
    blockNum: 3,
    urlPrefix: '/static/css/async/src_AsyncCompTest_tsx.css',
  });
  const rsbuild = await createRsbuildWithMiddleware(blockedMiddleware, {});

  await gotoPage(page, rsbuild);
  const compTestElement = page.locator('#async-comp-test');
  await expect(compTestElement).toHaveText('Hello AsyncCompTest');
  await expect(compTestElement).toHaveCSS('background-color', 'rgb(0, 0, 139)');
  const blockedResponseCount = count404Response(
    logs,
    '/static/css/async/src_AsyncCompTest_tsx.css',
  );
  expect(blockedResponseCount).toBe(3);
  await rsbuild.server.close();
  restore();
  logger.level = 'log';
});

for (const runtimeMode of ['webpack', 'rspack'] as const) {
  test(`should retry async CSS from the backup domain in ${runtimeMode} runtime mode`, async ({
    page,
  }) => {
    const port = await getRandomPort();
    const origin = `http://localhost:${port}`;
    const backup = 'http://backup-cdn.test';
    const cssPath = '/static/css/async/src_AsyncCompTest_tsx.css';
    const requests: string[] = [];

    await page.route(
      (url) => url.pathname === cssPath,
      async (route) => {
        const url = route.request().url();
        requests.push(url);
        if (url === `${backup}${cssPath}`) {
          const response = await route.fetch({ url: `${origin}${cssPath}` });
          await route.fulfill({ response });
        } else {
          await route.fulfill({ status: 404 });
        }
      },
    );

    const rsbuild = await createRsbuildWithMiddleware(
      [],
      { domain: [origin, backup], max: 2 },
      undefined,
      port,
      undefined,
      runtimeMode,
    );
    try {
      await gotoPage(page, rsbuild);
      await expect(page.locator('#async-comp-test')).toHaveCSS(
        'background-color',
        'rgb(0, 0, 139)',
      );
      expect(requests).toEqual([
        `${origin}${cssPath}`,
        `${origin}${cssPath}`,
        `${backup}${cssPath}`,
      ]);
    } finally {
      await rsbuild.server.close();
    }
  });
}

test('should work with minified runtime code when blocking async chunk', async ({
  page,
}) => {
  logger.level = 'verbose';
  const { logs, restore } = proxyConsole();
  const blockedMiddleware = createBlockMiddleware({
    blockNum: 3,
    urlPrefix: '/static/js/async/src_AsyncCompTest_tsx.js',
  });
  const rsbuild = await createRsbuildWithMiddleware(blockedMiddleware, {
    minify: true,
  });

  await gotoPage(page, rsbuild);
  const compTestElement = page.locator('#async-comp-test');
  await expect(compTestElement).toHaveText('Hello AsyncCompTest');
  const blockedResponseCount = count404Response(
    logs,
    '/static/js/async/src_AsyncCompTest_tsx.js',
  );
  expect(blockedResponseCount).toBe(3);
  await rsbuild.server.close();
  restore();
  logger.level = 'log';
});

for (const runtimeMode of ['webpack', 'rspack'] as const) {
  test(`should not double-retry async CSS across multiple backup domains in ${runtimeMode} runtime mode`, async ({
    page,
  }) => {
    const port = await getRandomPort();
    const origin = `http://localhost:${port}`;
    const backup1 = 'http://backup-cdn-1.test';
    const backup2 = 'http://backup-cdn-2.test';
    const cssPath = '/static/css/async/src_AsyncCompTest_tsx.css';
    const requests: string[] = [];

    await page.route(
      (url) => url.pathname === cssPath,
      async (route) => {
        const url = route.request().url();
        requests.push(url);
        if (url === `${backup2}${cssPath}`) {
          const response = await route.fetch({ url: `${origin}${cssPath}` });
          await route.fulfill({ response });
        } else {
          await route.fulfill({ status: 404 });
        }
      },
    );

    const rsbuild = await createRsbuildWithMiddleware(
      [],
      {
        domain: [origin, backup1, backup2],
        max: 3,
        onRetry(context) {
          console.info('onRetry', context);
        },
        onSuccess(context) {
          console.info('onSuccess', context);
        },
      },
      undefined,
      port,
      undefined,
      runtimeMode,
    );
    try {
      const { onRetryContextList, onSuccessContextList } =
        await proxyPageConsole(page, rsbuild.port);
      await gotoPage(page, rsbuild);
      await expect(page.locator('#async-comp-test')).toHaveCSS(
        'background-color',
        'rgb(0, 0, 139)',
      );
      await delay();
      expect(requests).toEqual([
        `${origin}${cssPath}`,
        `${origin}${cssPath}`,
        `${backup1}${cssPath}`,
        `${backup2}${cssPath}`,
      ]);
      expect(onRetryContextList.filter((ctx) => !ctx.isAsyncChunk)).toEqual([]);
      expect(onSuccessContextList.filter((ctx) => !ctx.isAsyncChunk)).toEqual(
        [],
      );
      expect(onRetryContextList.filter((ctx) => ctx.isAsyncChunk)).toHaveLength(
        3,
      );
      expect(
        onSuccessContextList.filter((ctx) => ctx.isAsyncChunk),
      ).toHaveLength(1);
    } finally {
      await rsbuild.server.close();
    }
  });

  test(`should allow initialChunkRetry to recover an adopted in-flight host stylesheet in ${runtimeMode} runtime mode`, async ({
    page,
  }) => {
    const port = await getRandomPort();
    const origin = `http://localhost:${port}`;
    const cssPath = '/static/css/async/src_AsyncCompTest_tsx.css';
    const requests: string[] = [];

    let releaseFirstCss!: () => void;
    const firstCssReleased = new Promise<void>((resolve) => {
      releaseFirstCss = resolve;
    });
    let firstCssStarted!: () => void;
    const firstCssPending = new Promise<void>((resolve) => {
      firstCssStarted = resolve;
    });

    // Inject a non-blocking host <link rel="stylesheet" media="print"> so deferred
    // scripts run and React's lazy import adopts the in-flight <link> before it 404s.
    await page.route(
      (url) => url.pathname === '/' || url.pathname === '/index.html',
      async (route) => {
        const response = await route.fetch();
        const html = (await response.text()).replace(
          '</head>',
          `<link rel="stylesheet" media="print" href="${cssPath}"></head>`,
        );
        await route.fulfill({ response, body: html });
      },
    );

    await page.route(
      (url) => url.pathname === cssPath,
      async (route) => {
        requests.push(route.request().url());
        if (requests.length === 1) {
          firstCssStarted();
          await firstCssReleased;
          await route.fulfill({ status: 404 });
        } else {
          const response = await route.fetch({ url: `${origin}${cssPath}` });
          await route.fulfill({ response });
        }
      },
    );

    const rsbuild = await createRsbuildWithMiddleware(
      [],
      {
        max: 2,
        onRetry(context) {
          console.info('onRetry', context);
        },
        onSuccess(context) {
          console.info('onSuccess', context);
        },
      },
      undefined,
      port,
      undefined,
      runtimeMode,
    );
    try {
      const { onRetryContextList, onSuccessContextList } =
        await proxyPageConsole(page, rsbuild.port);
      await page.goto(origin, { waitUntil: 'commit' });
      await firstCssPending;
      // Wait until the async component renders, proving ensureChunk ran and
      // extractCssLoadStylesheet adopted the still-in-flight host <link>.
      await expect(page.locator('#async-comp-test')).toBeVisible();
      releaseFirstCss();

      await expect.poll(() => requests.length).toBe(2);
      await expect.poll(() => onSuccessContextList.length).toBe(1);
      expect(onRetryContextList).toMatchObject([
        {
          times: 0,
          tagName: 'link',
          isAsyncChunk: false,
        },
      ]);
      expect(onSuccessContextList).toMatchObject([
        {
          times: 1,
          tagName: 'link',
          isAsyncChunk: false,
        },
      ]);
    } finally {
      releaseFirstCss();
      await rsbuild.server.close();
    }
  });
}
