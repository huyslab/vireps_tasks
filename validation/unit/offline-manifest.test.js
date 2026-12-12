import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildManifest, isOfflineFile, renderManifest } from '../../scripts/build-offline-manifest.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// The import map in the entry pages (experiment.html).
const ALIASES = {
    '@utils/': 'core/utils/',
    '@jspsych/': 'core/jspsych/',
    '@tasks/': 'tasks/',
    '@api/': 'api/',
    '@images/': 'assets/images/'
};

/** Renders the manifest and evaluates it as the service worker's importScripts would. */
function loadRenderedManifest() {
    const sandbox = { self: {} };
    vm.runInNewContext(renderManifest(buildManifest()), sandbox);
    return sandbox.self.VIREPS_OFFLINE_MANIFEST;
}

test('the offline copy takes what sessions load and leaves out tooling and documentation', () => {
    for (const path of [
        'index.html',
        'experiment.html',
        'manifest.json',
        'core/utils/offline-copy.js',
        'core/utils/app-version.js',
        'core/jspsych/jspsych.js',
        'core/jspsych/jspsych.css',
        'core/styles/theme.css',
        'tasks/go-no-go/sequences/stimuli-manifest.json',
        'tasks/reversal/sequences/trial1_wk0.js',
        'assets/sounds/go-no-go/win_large.mp3',
        'assets/icons/icon-192.png'
    ]) {
        assert.ok(isOfflineFile(path), `${path} should be in the offline copy`);
    }
    for (const path of [
        // The service worker and its manifest are fetched by the browser itself; caching
        // them in the copy would stop updates from ever being seen.
        'sw.js',
        'offline-manifest.js',
        'README.md',
        'tasks/go-no-go/README.md',
        'tasks/go-no-go/sequences/generate-sequence.mjs',
        // Never published by GitHub Pages' Jekyll build, so listing them breaks installs.
        'tasks/go-no-go/sequences/_zorowitz-runsheets.js',
        'tasks/example/_private/stimulus.js',
        'assets/images/.hidden.png',
        'tasks/example/backup.js~',
        'tasks/go-no-go/sequences/sequence-plot.txt',
        'core/jspsych/dist/jspsych.js',
        'core/jspsych/README.md',
        'assets/vireps-participant-information-sheet-v5-2026-07-22.pdf',
        'examples/PILT.html',
        'validation/unit/offline-manifest.test.js',
        'infrastructure/redcap-relay/lambda_function.py',
        'docs/connectivity-robustness-plan.md',
        'scripts/build-offline-manifest.mjs'
    ]) {
        assert.ok(!isOfflineFile(path), `${path} should not be in the offline copy`);
    }
});

test('every file the entry pages load is in the offline copy', () => {
    const { files } = buildManifest();
    for (const page of ['index.html', 'experiment.html', 'device-enrollment.html']) {
        const html = readFileSync(join(REPO_ROOT, page), 'utf8');
        const references = [...html.matchAll(/(?:src|href)="([^"#?]+)"/g)]
            .map((match) => match[1])
            .filter((reference) => !/^(https?:|mailto:|data:)/.test(reference));
        assert.ok(references.length > 0, `${page} should reference local files`);
        for (const reference of references) {
            const path = normalize(reference).replace(/^\.\//, '');
            assert.ok(path in files, `${page} loads ${reference}, which is not in the offline copy`);
        }
    }
});

test('every module a copied script imports is itself in the offline copy', () => {
    const { files } = buildManifest();
    const missing = [];
    // core/jspsych/ holds vendored classic-script bundles: no ES imports of their own, and
    // strings inside them that merely look like imports.
    const scripts = Object.keys(files).filter((file) => file.endsWith('.js') && !file.startsWith('core/jspsych/'));
    for (const path of scripts) {
        const source = readFileSync(join(REPO_ROOT, path), 'utf8');
        const specifiers = [
            ...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
            ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
            ...source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)
        ].map((match) => match[1]);
        for (const specifier of specifiers) {
            const alias = Object.keys(ALIASES).find((prefix) => specifier.startsWith(prefix));
            let target;
            if (alias) target = ALIASES[alias] + specifier.slice(alias.length);
            else if (specifier.startsWith('.')) target = join(dirname(path), specifier);
            else continue; // bare names (node:, packages) are not used by the browser code
            target = normalize(target);
            if (!(target in files)) missing.push(`${path} imports ${specifier}`);
        }
    }
    assert.deepEqual(missing, []);
});

test('the generated manifest is well formed and matches the app version', () => {
    const manifest = loadRenderedManifest();
    const appVersion = readFileSync(join(REPO_ROOT, 'core/utils/app-version.js'), 'utf8')
        .match(/APP_VERSION = "([^"]+)"/)[1];
    assert.equal(manifest.appVersion, appVersion);
    assert.match(manifest.version, /^[0-9a-f]{12}$/);
    const entries = Object.entries(manifest.files);
    assert.ok(entries.length > 100);
    for (const [path, [fingerprint, size]] of entries) {
        assert.match(fingerprint, /^[0-9a-f]{16}$/, path);
        assert.ok(Number.isInteger(size) && size >= 0, path);
        assert.ok(existsSync(join(REPO_ROOT, path)), `${path} is listed but does not exist`);
    }
});
