const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PKG_ROOT = path.resolve(__dirname, '..');

test('Test A: Saber API credential exports saberApi constructor and valid name', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/credentials/saberApi.credentials.js'));
	assert.equal(typeof mod.saberApi, 'function', 'saberApi export is missing or invalid');
	assert.equal(typeof mod.SaberApi, 'function', 'SaberApi export should remain available');
	assert.equal(mod.saberApi, mod.SaberApi);

	const instance = new mod.saberApi();
	assert.equal(instance.name, 'saberApi', 'Invalid Saber API credential name');
});

test('Test B: Saber OCR API credential exports saberOcrApi constructor and valid name', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/credentials/saberOcrApi.credentials.js'));
	assert.equal(typeof mod.saberOcrApi, 'function', 'saberOcrApi export is missing or invalid');
	assert.equal(typeof mod.SaberOcrApi, 'function', 'SaberOcrApi export should remain available');
	assert.equal(mod.saberOcrApi, mod.SaberOcrApi);

	const instance = new mod.saberOcrApi();
	assert.equal(instance.name, 'saberOcrApi', 'Invalid Saber OCR credential name');
});

test('Test C: Saber node loads and instantiates cleanly', () => {
	const mod = require(path.join(PKG_ROOT, 'dist/nodes/Saber/Saber.node.js'));
	assert.equal(typeof mod.Saber, 'function', 'Saber node export is missing or invalid');

	const node = new mod.Saber();
	assert.equal(node.description.name, 'saber');
	assert.equal(node.description.displayName, 'Saber');
	assert.ok(Array.isArray(node.description.credentials));
	assert.deepEqual(
		node.description.credentials.map((c) => c.name),
		['saberApi', 'saberOcrApi'],
	);
	assert.equal(typeof node.execute, 'function');
});

test('Test D: npm pack tarball contains all declared n8n nodes/credentials and loads like n8n LoadNodesAndCredentials', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-saber-pack-'));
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
		assert.equal(fs.existsSync(path.join(unpackedPkgDir, 'dist/nodes/Saber/Saber.svg')), true);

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
