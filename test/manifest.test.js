import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('manifest.json matches Alma integration plugin requirements', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.id, 'dingtalk-channel');
    assert.equal(manifest.type, 'integration');
    assert.deepEqual(manifest.permissions, ['channels:register', 'network:localhost']);
    assert.deepEqual(manifest.activationEvents, ['onStartup']);
    assert.equal(manifest.main, 'main.js');
    assert.equal(manifest.engines.alma, '>=0.4.3123');
    assert.equal(manifest.license, 'MIT');
    assert.ok(await stat(join(root, manifest.main)));

    const schema = manifest.contributes.configuration;
    assert.equal(typeof schema.title, 'string');
    const prop = schema.properties.accounts;
    assert.equal(prop.type, 'string'); // Alma's dialog renders strings as a multiline textarea
    assert.deepEqual(JSON.parse(prop.default), []);
});

test('relative imports in main.js and lib/stream.js carry the version query string', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    const main = await readFile(join(root, 'main.js'), 'utf8');
    const stream = await readFile(join(root, 'lib/stream.js'), 'utf8');
    const relativeImports = (source) => [...source.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)].map((m) => m[1]);
    const mainImports = relativeImports(main);
    const streamImports = relativeImports(stream);
    assert.ok(mainImports.length > 0 && streamImports.length > 0);
    for (const specifier of [...mainImports, ...streamImports]) {
        assert.ok(
            specifier.endsWith(`?v=${manifest.version}`),
            `relative import "${specifier}" must end with ?v=${manifest.version}`,
        );
    }
});

test('package.json declares ESM, zero dependencies and a node:test script', async () => {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.version, '1.2.0');
    assert.equal(pkg.version, manifest.version);
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.match(pkg.scripts.test, /node --test/);
});
