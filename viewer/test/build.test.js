/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-disable import/no-extraneous-dependencies */

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const webpack = require('webpack');

const viewerRoot = path.resolve(__dirname, '..');
const srcDir = path.join(viewerRoot, 'src');
const distDir = path.join(viewerRoot, 'dist');
const pkg = JSON.parse(
    fs.readFileSync(path.join(viewerRoot, 'package.json'), 'utf8')
);

function collectFiles(dir, predicate, results = []) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            collectFiles(fullPath, predicate, results);
        } else if (predicate(fullPath)) {
            results.push(fullPath);
        }
    }
    return results;
}

function checkSyntax(filePath) {
    const result = cp.spawnSync(process.execPath, ['--check', filePath], {
        encoding: 'utf8',
    });
    assert.strictEqual(
        result.status,
        0,
        `Syntax check failed for ${filePath}:\n${result.stderr}`
    );
}

function runWebpack(entryContent, entryFileName) {
    const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'sqlite-wasm-viewer-test-')
    );
    const entryPath = path.join(tmpDir, entryFileName);
    const outDir = path.join(tmpDir, 'out');
    fs.writeFileSync(entryPath, entryContent, 'utf8');

    return new Promise((resolve, reject) => {
        webpack(
            {
                mode: 'production',
                target: 'web',
                entry: entryPath,
                output: { path: outDir, filename: 'bundle.js' },
                module: {
                    rules: [
                        {
                            test: /\.css$/i,
                            use: ['style-loader', 'css-loader'],
                        },
                    ],
                },
                resolve: {
                    alias: {
                        'sqlite-wasm-viewer': viewerRoot,
                    },
                },
            },
            (err, stats) => {
                try {
                    if (err) {
                        reject(err);
                        return;
                    }
                    assert.strictEqual(
                        stats.hasErrors(),
                        false,
                        `Webpack errors for ${entryFileName}:\n${stats.toString(
                            {
                                colors: false,
                                errors: true,
                            }
                        )}`
                    );
                    const assets = Object.keys(stats.compilation.assets);
                    resolve(assets);
                } finally {
                    fs.rmSync(tmpDir, { recursive: true, force: true });
                }
            }
        );
    });
}

async function run() {
    assert.strictEqual(pkg.main, 'dist/index.cjs');
    assert.strictEqual(pkg.module, 'dist/index.mjs');
    assert.strictEqual(pkg.types, 'index.d.ts');
    assert.strictEqual(pkg.exports['.'].types, './index.d.ts');
    assert.strictEqual(pkg.exports['.'].import, './dist/index.mjs');
    assert.strictEqual(pkg.exports['.'].require, './dist/index.cjs');
    assert.strictEqual(pkg.exports['.'].default, './dist/index.mjs');

    const tsFiles = collectFiles(
        srcDir,
        (file) => file.endsWith('.ts') && !file.endsWith('.d.ts')
    );
    const cssFiles = collectFiles(srcDir, (file) => file.endsWith('.css'));

    assert.ok(tsFiles.length > 0, 'Expected TypeScript source files');
    assert.ok(cssFiles.length > 0, 'Expected CSS source files');

    for (const tsFile of tsFiles) {
        const rel = path.relative(srcDir, tsFile);
        const mjsFile = path.join(distDir, rel.replace(/\.ts$/, '.mjs'));
        const cjsFile = path.join(distDir, rel.replace(/\.ts$/, '.cjs'));

        assert.ok(fs.existsSync(mjsFile), `Missing ESM output: ${mjsFile}`);
        assert.ok(fs.existsSync(cjsFile), `Missing CJS output: ${cjsFile}`);

        checkSyntax(mjsFile);
        checkSyntax(cjsFile);

        const mjsCode = fs.readFileSync(mjsFile, 'utf8');
        const cjsCode = fs.readFileSync(cjsFile, 'utf8');

        assert.strictEqual(
            /\bimport\.meta\b/.test(cjsCode),
            false,
            `Unexpected import.meta in CJS file: ${cjsFile}`
        );

        const esmImportRegex =
            /(?:import|export)\s+(?:[^'"]*from\s+)?['"](\.[^'"]+)['"]/g;
        let match = esmImportRegex.exec(mjsCode);
        while (match !== null) {
            const spec = match[1];
            assert.ok(
                spec.endsWith('.mjs') || spec.endsWith('.css'),
                `ESM specifier in ${mjsFile} missing .mjs/.css extension: ${spec}`
            );
            assert.ok(
                fs.existsSync(path.resolve(path.dirname(mjsFile), spec)),
                `Broken ESM import in ${mjsFile}: ${spec}`
            );
            match = esmImportRegex.exec(mjsCode);
        }

        const esmUrlRegex =
            /new URL\(['"](\.[^'"]+)['"],\s*import\.meta\.url\)/g;
        match = esmUrlRegex.exec(mjsCode);
        while (match !== null) {
            const spec = match[1];
            assert.ok(
                spec.endsWith('.mjs'),
                `Worker URL in ${mjsFile} must point to .mjs: ${spec}`
            );
            assert.ok(
                fs.existsSync(path.resolve(path.dirname(mjsFile), spec)),
                `Broken worker URL in ${mjsFile}: ${spec}`
            );
            match = esmUrlRegex.exec(mjsCode);
        }

        const cjsRequireRegex = /require\(['"](\.[^'"]+)['"]\)/g;
        match = cjsRequireRegex.exec(cjsCode);
        while (match !== null) {
            const spec = match[1];
            assert.ok(
                spec.endsWith('.cjs') || spec.endsWith('.css'),
                `CJS specifier in ${cjsFile} missing .cjs/.css extension: ${spec}`
            );
            assert.ok(
                fs.existsSync(path.resolve(path.dirname(cjsFile), spec)),
                `Broken CJS require in ${cjsFile}: ${spec}`
            );
            match = cjsRequireRegex.exec(cjsCode);
        }
    }

    for (const cssFile of cssFiles) {
        const rel = path.relative(srcDir, cssFile);
        const distCss = path.join(distDir, rel);
        assert.ok(fs.existsSync(distCss), `Missing CSS output: ${distCss}`);
    }

    const cjsConnector = fs.readFileSync(
        path.join(distDir, 'dbWorkerConnector.cjs'),
        'utf8'
    );
    assert.ok(
        cjsConnector.includes('./DbWorker.mjs'),
        'CJS dbWorkerConnector should reference ./DbWorker.mjs'
    );

    const esmAssets = await runWebpack(
        "import { showViewer, hideViewer, setConfig, defaultIsSqliteDatabase } from 'sqlite-wasm-viewer';\n" +
            'console.log(showViewer, hideViewer, setConfig, defaultIsSqliteDatabase);\n',
        'entry.mjs'
    );
    assert.ok(
        esmAssets.some((asset) => asset.endsWith('.wasm')),
        `Expected ESM webpack build to emit sqlite3.wasm worker asset, got: ${esmAssets.join(
            ', '
        )}`
    );

    await runWebpack(
        "const viewer = require('sqlite-wasm-viewer');\n" +
            'console.log(viewer.showViewer, viewer.hideViewer, viewer.setConfig, viewer.defaultIsSqliteDatabase);\n',
        'entry.cjs'
    );

    // eslint-disable-next-line no-console
    console.log('All CJS/ESM build verification checks passed.');
}

run().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
});
