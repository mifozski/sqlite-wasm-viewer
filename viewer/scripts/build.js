/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-disable import/no-extraneous-dependencies */

const fs = require('fs');
const path = require('path');
const babel = require('@babel/core');

const viewerRoot = path.resolve(__dirname, '..');
const srcDir = path.join(viewerRoot, 'src');
const distDir = path.join(viewerRoot, 'dist');

const CJS_WORKER_BASE_URL =
    "typeof __filename === 'string' " +
    "? 'file:///' + __filename.replace(/\\\\/g, '/').replace(/^\\//, '').replace(/%/g, '%25').replace(/#/g, '%23').replace(/\\?/g, '%3F') " +
    ": (typeof self !== 'undefined' && self.location ? self.location.href : '')";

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

function resolveRelativeSpecifier(specifier, fromFile, targetExt) {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        return specifier;
    }

    if (path.extname(specifier)) {
        return specifier;
    }

    const absBase = path.resolve(path.dirname(fromFile), specifier);
    if (fs.existsSync(`${absBase}.ts`)) {
        return `${specifier}${targetExt}`;
    }
    if (fs.existsSync(path.join(absBase, 'index.ts'))) {
        return `${specifier}/index${targetExt}`;
    }

    return specifier;
}

function isImportMetaUrl(node) {
    return (
        node &&
        node.type === 'MemberExpression' &&
        !node.computed &&
        node.object.type === 'MetaProperty' &&
        node.object.meta.name === 'import' &&
        node.object.property.name === 'meta' &&
        node.property.type === 'Identifier' &&
        node.property.name === 'url'
    );
}

function createRewritePlugin(format) {
    const ext = format === 'esm' ? '.mjs' : '.cjs';

    return ({ types: t, template }) => {
        const buildCjsBaseUrl = template.expression(CJS_WORKER_BASE_URL);

        function rewriteSource(node, filename) {
            if (node && node.source && node.source.type === 'StringLiteral') {
                node.source.value = resolveRelativeSpecifier(
                    node.source.value,
                    filename,
                    ext
                );
            }
        }

        return {
            name: `rewrite-extensions-${format}`,
            visitor: {
                ImportDeclaration(nodePath, state) {
                    rewriteSource(nodePath.node, state.filename);
                },
                ExportNamedDeclaration(nodePath, state) {
                    rewriteSource(nodePath.node, state.filename);
                },
                ExportAllDeclaration(nodePath, state) {
                    rewriteSource(nodePath.node, state.filename);
                },
                CallExpression(nodePath, state) {
                    if (format !== 'cjs') {
                        return;
                    }
                    const { callee, arguments: args } = nodePath.node;
                    if (
                        t.isIdentifier(callee, { name: 'require' }) &&
                        args.length === 1 &&
                        t.isStringLiteral(args[0])
                    ) {
                        args[0].value = resolveRelativeSpecifier(
                            args[0].value,
                            state.filename,
                            ext
                        );
                    }
                },
                NewExpression(nodePath, state) {
                    const { callee, arguments: args } = nodePath.node;
                    if (!t.isIdentifier(callee, { name: 'URL' })) {
                        return;
                    }
                    if (
                        args.length === 2 &&
                        t.isStringLiteral(args[0]) &&
                        isImportMetaUrl(args[1])
                    ) {
                        // Module workers always load the ESM build.
                        args[0].value = resolveRelativeSpecifier(
                            args[0].value,
                            state.filename,
                            '.mjs'
                        );
                        if (format === 'cjs') {
                            args[1] = buildCjsBaseUrl();
                        }
                    }
                },
            },
        };
    };
}

function build() {
    fs.rmSync(distDir, { recursive: true, force: true });

    const tsFiles = collectFiles(
        srcDir,
        (file) => file.endsWith('.ts') && !file.endsWith('.d.ts')
    );
    const cssFiles = collectFiles(srcDir, (file) => file.endsWith('.css'));

    const targets = [
        { format: 'esm', ext: '.mjs', modules: false },
        { format: 'cjs', ext: '.cjs', modules: 'commonjs' },
    ];

    for (const tsFile of tsFiles) {
        const source = fs.readFileSync(tsFile, 'utf8');
        const relPath = path.relative(srcDir, tsFile);

        for (const target of targets) {
            const result = babel.transformSync(source, {
                filename: tsFile,
                presets: [
                    ['@babel/env', { modules: target.modules }],
                    '@babel/typescript',
                ],
                plugins: [createRewritePlugin(target.format)],
            });

            const outPath = path.join(
                distDir,
                relPath.replace(/\.ts$/, target.ext)
            );
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, result.code, 'utf8');
        }
    }

    for (const cssFile of cssFiles) {
        const relPath = path.relative(srcDir, cssFile);
        const outPath = path.join(distDir, relPath);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.copyFileSync(cssFile, outPath);
    }

    // eslint-disable-next-line no-console
    console.log(
        `Successfully built ${tsFiles.length} modules (.mjs + .cjs) and copied ${cssFiles.length} stylesheets.`
    );
}

build();
