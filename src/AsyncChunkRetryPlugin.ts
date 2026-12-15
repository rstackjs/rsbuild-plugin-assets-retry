import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Rspack, rspack } from '@rsbuild/core';
import serialize from 'serialize-javascript';
import type { NormalizedRuntimeRetryOptions } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function modifyWebpackRuntimeModule(
  module: any,
  modifier: (originSource: string) => string,
) {
  try {
    const originSource = module.getGeneratedCode();
    module.getGeneratedCode = () => modifier(originSource);
  } catch (err) {
    console.error('Failed to modify webpack RuntimeModule');
    throw err;
  }
}

function modifyRspackRuntimeModule(
  module: any, // JsRuntimeModule type is not exported by Rspack temporarily */
  modifier: (originSource: string) => string,
) {
  try {
    const originSource = module.source.source.toString();
    module.source.source = Buffer.from(modifier(originSource), 'utf-8');
  } catch (err) {
    console.error('Failed to modify Rspack RuntimeModule');
    throw err;
  }
}

// https://github.com/web-infra-dev/rspack/pull/5370
function modifyRuntimeModule(
  module: any,
  modifier: (originSource: string) => string,
  isRspack: boolean,
) {
  if (isRspack) {
    modifyRspackRuntimeModule(module, modifier);
  } else {
    modifyWebpackRuntimeModule(module, modifier);
  }
}

class AsyncChunkRetryPlugin implements Rspack.RspackPluginInstance {
  readonly name = 'ASYNC_CHUNK_RETRY_PLUGIN';
  readonly isRspack: boolean;
  readonly minify: boolean;
  readonly runtimeOptions: NormalizedRuntimeRetryOptions[];

  constructor(
    options: NormalizedRuntimeRetryOptions[],
    isRspack: boolean,
    minify: boolean,
  ) {
    this.runtimeOptions = options;
    this.isRspack = isRspack;
    this.minify = minify;
  }

  getRawRuntimeRetryCode(): string {
    const { RuntimeGlobals } = rspack;
    const filename = 'asyncChunkRetry';
    const runtimeFilePath = path.join(
      __dirname,
      'runtime',
      this.minify ? `${filename}.min.js` : `${filename}.js`,
    );
    const rawText = fs.readFileSync(runtimeFilePath, 'utf-8');

    return rawText
      .replaceAll('__RUNTIME_GLOBALS_REQUIRE__', RuntimeGlobals.require)
      .replaceAll(
        '__RUNTIME_GLOBALS_ENSURE_CHUNK__',
        RuntimeGlobals.ensureChunk,
      )
      .replaceAll(
        '__RUNTIME_GLOBALS_GET_CHUNK_SCRIPT_FILENAME__',
        RuntimeGlobals.getChunkScriptFilename,
      )
      .replaceAll(
        '__RUNTIME_GLOBALS_GET_CSS_FILENAME__',
        RuntimeGlobals.getChunkCssFilename,
      )
      .replaceAll(
        '__RUNTIME_GLOBALS_GET_MINI_CSS_EXTRACT_FILENAME__',
        '__webpack_require__.miniCssF',
      )
      .replaceAll(
        '__RUNTIME_GLOBALS_RSBUILD_LOAD_STYLESHEET__',
        '__webpack_require__.rbLoadStyleSheet',
      )
      .replaceAll(
        '__RUNTIME_GLOBALS_RSBUILD_MARK_ASYNC_CHUNK__',
        '__webpack_require__.rbMarkAsyncChunk',
      )
      .replaceAll('__RUNTIME_GLOBALS_PUBLIC_PATH__', RuntimeGlobals.publicPath)
      .replaceAll('__RUNTIME_GLOBALS_LOAD_SCRIPT__', RuntimeGlobals.loadScript)
      .replaceAll('__RETRY_OPTIONS__', serialize(this.runtimeOptions));
  }

  apply(compiler: Rspack.Compiler): void {
    compiler.hooks.thisCompilation.tap(this.name, (compilation) => {
      const isRspack = this.isRspack;

      compilation.hooks.runtimeModule.tap(this.name, (module) => {
        const constructorName =
          // @ts-expect-error Rspack exposes constructorName on rendered runtime modules.
          module.constructorName || module.constructor?.name;

        const isCssLoadingRuntimeModule =
          constructorName === 'CssLoadingRuntimeModule';

        if (isCssLoadingRuntimeModule) {
          modifyRuntimeModule(
            module,
            (originSource) => {
              // Step 1: Reuse the URL computed by the CSS runtime in both runtime modes.
              const withRetryUrl = originSource.replace(
                /^([ \t]*)(var fullhref = [^\r\n]+;)$/m,
                '$1$2\n$1if (__webpack_require__.rbLoadStyleSheet) fullhref = __webpack_require__.rbLoadStyleSheet(fullhref, chunkId);',
              );

              // Step 2: Register the canonical relative CSS filename only after the
              // existing-stylesheet early return so adopted host <link> tags keep
              // initial-chunk retry ownership.
              const withRegistration = withRetryUrl.replace(
                /^([ \t]*)(if\s*\([\w$]+\(href,\s*fullhref\)\)\s*return\s+resolve\(\);)$/m,
                '$1$2\n$1if (__webpack_require__.rbMarkAsyncChunk) __webpack_require__.rbMarkAsyncChunk(href);',
              );

              const registrationMatched = withRegistration !== withRetryUrl;
              return registrationMatched
                ? `${withRegistration}\n__webpack_require__.rbCssRegistered = 1;`
                : `${withRetryUrl}\n__webpack_require__.rbCssFallback = 1;`;
            },
            isRspack,
          );
          return;
        }

        const isPublicPathModule =
          module.name === 'publicPath' ||
          constructorName === 'PublicPathRuntimeModule' ||
          constructorName === 'AutoPublicPathRuntimeModule';

        if (isPublicPathModule) {
          const runtimeCode = this.getRawRuntimeRetryCode();

          // Rspack currently does not have module.addRuntimeModule on the js side,
          // so we insert our runtime code after PublicPathRuntimeModule or AutoPublicPathRuntimeModule.
          modifyRuntimeModule(
            module,
            (originSource) => `${originSource}\n${runtimeCode}`,
            isRspack,
          );
        }
      });
    });
  }
}

export { AsyncChunkRetryPlugin };
