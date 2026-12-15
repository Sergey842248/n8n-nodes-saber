const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PKG_ROOT = path.resolve(__dirname, '..');

test('Test A: xSaber API credential exports xsaberApi constructor and valid name', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/credentials/xsaberApi.credentials.js'));
	assert.equal(typeof mod.xsaberApi, 'function', 'saberApi export is missing or invalid');
	assert.equal(typeof mod.XsaberApi, 'function', 'XsaberApi export should remain available');
	assert.equal(mod.xsaberApi, mod.XsaberApi);

	const instance = new mod.xsaberApi();
	assert.equal(instance.name, 'xsaberApi', 'Invalid xSaber API credential name');
});

test('Test B: xSaber OCR API credential exports xsaberOcrApi constructor and valid name', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/credentials/xsaberOcrApi.credentials.js'));
	assert.equal(typeof mod.xsaberOcrApi, 'function', 'saberOcrApi export is missing or invalid');
	assert.equal(typeof mod.XsaberOcrApi, 'function', 'XsaberOcrApi export should remain available');
	assert.equal(mod.xsaberOcrApi, mod.XsaberOcrApi);

	const instance = new mod.xsaberOcrApi();
	assert.equal(instance.name, 'xsaberOcrApi', 'Invalid xSaber OCR credential name');
});

test('Test C: xSaber node loads and instantiates cleanly', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/nodes/XSaber/Xsaber.node.js'));
	assert.equal(typeof mod.Xsaber, 'function', 'Xsaber node export is missing or invalid');

	const node = new mod.Xsaber();
	assert.equal(node.description.name, 'xsaber');
	assert.equal(node.description.displayName, 'xSaber');
	assert.ok(Array.isArray(node.description.credentials));
	assert.deepEqual(
		node.description.credentials.map((c) => c.name),
		['xsaberApi', 'xsaberOcrApi'],
	);
	assert.equal(typeof node.execute, 'function');
});

test('Test D: npm pack tarball contains all declared n8n nodes/credentials and loads like n8n LoadNodesAndCredentials', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-xsaber-pack-'));
	try {
		const tgzName = execFileSync('npm', ['pack', '--silent', '--pack-destination', tmpDir], {
			cwd: PKG_ROOT,
			encoding: 'utf8',
		})
			.trim()
			.split(/\r?\n/)
			.pop();
		assert.ok(tgzName, 'npm pack did not output tarball filename');

		const tgzPath = path.join(tmpDir, tgzName);
		assert.ok(fs.existsSync(tgzPath), `Tarball not found at ${tgzPath}`);

		const extractDir = path.join(tmpDir, 'extracted');
		fs.mkdirSync(extractDir, { recursive: true });
		execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir]);

		const unpackedPkgDir = path.join(extractDir, 'package');
		// Provide runtime node_modules just like npm install inside n8n container
		fs.symlinkSync(path.join(PKG_ROOT, 'node_modules'), path.join(unpackedPkgDir, 'node_modules'));

		const pkgJson = JSON.parse(fs.readFileSync(path.join(unpackedPkgDir, 'package.json'), 'utf8'));
		assert.ok(pkgJson.n8n, 'package.json missing n8n field');
		assert.equal(pkgJson.n8n.n8nNodesApiVersion, 1);
		assert.ok(Array.isArray(pkgJson.n8n.nodes) && pkgJson.n8n.nodes.length > 0);
		assert.ok(Array.isArray(pkgJson.n8n.credentials) && pkgJson.n8n.credentials.length > 0);

		// Ensure no test/ or src clutter slipped into the tarball
		assert.equal(fs.existsSync(path.join(unpackedPkgDir, 'test')), false);
		assert.equal(fs.existsSync(path.join(unpackedPkgDir, 'nodes')), false);
		assert.equal(fs.existsSync(path.join(unpackedPkgDir, 'dist/nodes/XSaber/Xsaber.svg')), true);

		// Simulate n8n LoadNodesAndCredentials loader:
		// For each entry in n8n.nodes / n8n.credentials, n8n derives className from filename before first '.'
		for (const relPath of pkgJson.n8n.nodes) {
			const absPath = path.join(unpackedPkgDir, relPath);
			assert.ok(fs.existsSync(absPath), `Missing node file in tarball: ${relPath}`);
			const expectedExport = path.basename(relPath).split('.')[0];
			const loadedMod = require(absPath);
			assert.equal(
				typeof loadedMod[expectedExport],
				'function',
				`Node module ${relPath} does not export constructor "${expectedExport}"`,
			);
			const instance = new loadedMod[expectedExport]();
			assert.ok(instance.description && instance.description.name);
		}

		for (const relPath of pkgJson.n8n.credentials) {
			const absPath = path.join(unpackedPkgDir, relPath);
			assert.ok(fs.existsSync(absPath), `Missing credential file in tarball: ${relPath}`);
			const expectedExport = path.basename(relPath).split('.')[0];
			const loadedMod = require(absPath);
			assert.equal(
				typeof loadedMod[expectedExport],
				'function',
				`Credential module ${relPath} does not export constructor "${expectedExport}"`,
			);
			const instance = new loadedMod[expectedExport]();
			assert.equal(instance.name, expectedExport);
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
