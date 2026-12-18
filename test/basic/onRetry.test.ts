import { expect, test } from '@rstest/playwright';
import { getRandomPort, gotoPage } from './helper';
import {
  createBlockMiddleware,
  createRsbuildWithMiddleware,
  delay,
  proxyPageConsole,
} from './helper';

test('onRetry and onSuccess options should work when retrying initial chunk successfully', async ({
  page,
}) => {
  const blockedMiddleware = createBlockMiddleware({
    blockNum: 3,
    urlPrefix: '/static/js/index.js',
  });

  const rsbuild = await createRsbuildWithMiddleware(blockedMiddleware, {
    minify: true,
    onRetry(context) {
      console.info('onRetry', context);
    },
    onSuccess(context) {
      console.info('onSuccess', context);
    },
    onFail(context) {
      console.info('onFail', context);
    },
  });

  const { onRetryContextList, onFailContextList, onSuccessContextList } =
    await proxyPageConsole(page, rsbuild.port);
  await gotoPage(page, rsbuild);
  const compTestElement = page.locator('#comp-test');
  await expect(compTestElement).toHaveText('Hello CompTest');
  await delay();

  expect({
    onRetryContextList,
    onFailContextList,
    onSuccessContextList,
  }).toMatchObject({
    onRetryContextList: [
      {
        times: 0,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
      {
        times: 1,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
      {
        times: 2,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
    ],
    onFailContextList: [],
    onSuccessContextList: [
      {
        times: 3,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
    ],
  });
  await rsbuild.server.close();
});

test('domain, onRetry and onFail options should work when retrying initial chunk failed', async ({
  page,
}) => {
  const blockedMiddleware = createBlockMiddleware({
    blockNum: 100,
    urlPrefix: '/static/js/index.js',
  });

  const port = await getRandomPort();
  const rsbuild = await createRsbuildWithMiddleware(
    blockedMiddleware,
    {
      minify: true,
      domain: [
        `http://localhost:${port}`,
        'http://a.com/foo-path',
        'http://b.com',
      ],
      onRetry(context) {
        console.info('onRetry', context);
      },
      onSuccess(context) {
        console.info('onSuccess', context);
      },
      onFail(context) {
        console.info('onFail', context);
      },
    },
    undefined,
    port,
  );

  const { onRetryContextList, onFailContextList, onSuccessContextList } =
    await proxyPageConsole(page, rsbuild.port);

  await gotoPage(page, rsbuild);
  await delay();

  expect({
    onRetryContextList,
    onFailContextList,
    onSuccessContextList,
  }).toMatchObject({
    onRetryContextList: [
      {
        times: 0,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
      {
        times: 1,
        domain: 'http://a.com/foo-path',
        url: 'http://a.com/foo-path/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
      {
        times: 2,
        domain: 'http://b.com',
        url: 'http://b.com/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
    ],
    onFailContextList: [
      {
        times: 3,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/js/index.js',
        tagName: 'script',
        isAsyncChunk: false,
      },
    ],
    onSuccessContextList: [],
  });
  await rsbuild.server.close();
});

test('should not evaluate test or domain on successful non-retried loads', async ({
  page,
}) => {
  const rsbuild = await createRsbuildWithMiddleware([], {
    minify: true,
    test: (url) => {
      (window as unknown as { __TEST_CALLS__?: string[] }).__TEST_CALLS__ = [
        ...((window as unknown as { __TEST_CALLS__?: string[] })
          .__TEST_CALLS__ || []),
        url,
      ];
      return true;
    },
    domain: () => {
      (window as unknown as { __DOMAIN_CALLS__?: number }).__DOMAIN_CALLS__ =
        ((window as unknown as { __DOMAIN_CALLS__?: number })
          .__DOMAIN_CALLS__ || 0) + 1;
      return [window.location.origin];
    },
    onSuccess(context) {
      console.info('onSuccess', context);
    },
  });

  try {
    await gotoPage(page, rsbuild);
    await expect(page.locator('#comp-test')).toHaveText('Hello CompTest');
    await delay();

    const counts = await page.evaluate(() => ({
      testCalls:
        (window as unknown as { __TEST_CALLS__?: string[] }).__TEST_CALLS__
          ?.length || 0,
      domainCalls:
        (window as unknown as { __DOMAIN_CALLS__?: number }).__DOMAIN_CALLS__ ||
        0,
    }));

    expect(counts).toEqual({ testCalls: 0, domainCalls: 0 });
  } finally {
    await rsbuild.server.close();
  }
});

test('should read the current backup domain on the first failure after a successful load', async ({
  page,
}) => {
  type TestWindow = Window & { backup: string };
  const rsbuild = await createRsbuildWithMiddleware([], {
    minify: true,
    type: ['img'],
    domain: () => [location.origin, (window as TestWindow).backup],
    onSuccess(context) {
      console.info('onSuccess', context);
    },
  });

  try {
    await page.addInitScript(() => {
      (window as TestWindow).backup = 'https://a.test';
    });
    await page.route(/\/(first|second)\.svg/, (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'localhost' && url.pathname === '/second.svg') {
        return route.abort();
      }
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      });
    });
    await gotoPage(page, rsbuild);
    const retry = page.waitForRequest((req) =>
      new URL(req.url()).hostname.endsWith('.test'),
    );
    await page.evaluate(async () => {
      const first = new Image();
      document.body.append(first);
      await new Promise<void>((resolve, reject) => {
        first.onload = () => resolve();
        first.onerror = reject;
        first.src = '/first.svg';
      });

      (window as TestWindow).backup = 'https://b.test';
      const second = new Image();
      document.body.append(second);
      second.src = '/second.svg';
    });
    expect(new URL((await retry).url()).origin).toBe('https://b.test');
  } finally {
    await rsbuild.server.close();
  }
});

test('should skip registering document load listener when onSuccess is not configured', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const orig = Document.prototype.addEventListener;
    (window as unknown as { __DOC_LISTENERS__?: string[] }).__DOC_LISTENERS__ =
      [];
    Document.prototype.addEventListener = function (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (options === true) {
        (
          window as unknown as { __DOC_LISTENERS__?: string[] }
        ).__DOC_LISTENERS__?.push(type);
      }
      return orig.call(this, type, listener, options);
    };
  });

  const rsbuild = await createRsbuildWithMiddleware([], {
    minify: true,
    onRetry(context) {
      console.info('onRetry', context);
    },
  });

  try {
    await gotoPage(page, rsbuild);
    await expect(page.locator('#comp-test')).toHaveText('Hello CompTest');

    const listeners = await page.evaluate(
      () =>
        (window as unknown as { __DOC_LISTENERS__?: string[] })
          .__DOC_LISTENERS__ || [],
    );

    expect(listeners).toContain('error');
    expect(listeners).not.toContain('load');
  } finally {
    await rsbuild.server.close();
  }
});

test('onSuccess should fire for retried link elements and ignore rules without onSuccess', async ({
  page,
}) => {
  const cssBlocked = createBlockMiddleware({
    blockNum: 1,
    urlPrefix: '/static/css/index.css',
  });
  const jsBlocked = createBlockMiddleware({
    blockNum: 1,
    urlPrefix: '/static/js/index.js',
  });

  const rsbuild = await createRsbuildWithMiddleware([cssBlocked, jsBlocked], {
    minify: true,
    rules: [
      {
        test: /\.js$/,
        max: 2,
      },
      {
        test: /\.css$/,
        max: 2,
        onSuccess(context) {
          console.info('onSuccess', context);
        },
      },
    ],
  });

  try {
    const { onSuccessContextList } = await proxyPageConsole(page, rsbuild.port);
    await gotoPage(page, rsbuild);
    await expect(page.locator('#comp-test')).toHaveText('Hello CompTest');
    await delay();

    expect(onSuccessContextList).toMatchObject([
      {
        times: 1,
        domain: '<ORIGIN>',
        url: '<ORIGIN>/static/css/index.css',
        tagName: 'link',
        isAsyncChunk: false,
      },
    ]);
  } finally {
    await rsbuild.server.close();
  }
});
