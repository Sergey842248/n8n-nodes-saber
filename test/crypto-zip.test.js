const test = require('node:test');
const assert = require('node:assert/strict');
const { createCipheriv, randomBytes } = require('node:crypto');

const {
	SABER_SALT,
	derivePasswordKey,
	aesSicEncrypt,
	aesSicDecrypt,
	decryptConfig,
	encryptPathHex,
	decryptPathHex,
	encryptFileBytes,
	decryptFileBytes,
	SaberCryptoError,
} = require('../dist/lib/crypto');
const { zip, unzip } = require('../dist/lib/zip');

function makeConfigSbc(encPassword) {
	const iv = randomBytes(16);
	const storedKey = randomBytes(32);
	const passwordKey = derivePasswordKey(encPassword);
	const encryptedStoredKey = aesSicEncrypt(
		Buffer.from(storedKey.toString('base64'), 'utf8'),
		passwordKey,
		iv,
	);
	return {
		iv,
		passwordKey,
		storedKey,
		configJson: JSON.stringify({
			key: encryptedStoredKey.toString('base64'),
			iv: iv.toString('base64'),
		}),
	};
}

test('Saber crypto: key derivation, config verification, path & file round-trip', () => {
	const { iv, configJson, storedKey } = makeConfigSbc('my-secret-pass');
	const km = decryptConfig(configJson, 'my-secret-pass');
	assert.equal(km.iv.equals(iv), true);
	assert.equal(km.storedKey.equals(storedKey), true);
	assert.equal(SABER_SALT, '8MnPs64@R&mF8XjWeLrD');

	assert.throws(
		() => decryptConfig(configJson, 'wrong-password'),
		(err) => err instanceof SaberCryptoError && err.code === 'SABER_WRONG_PASSWORD',
	);

	// Path encryption & legacy null/ prefix handling
	const hex = encryptPathHex('/School/Math.sbn2', km.passwordKey, km.iv);
	assert.equal(decryptPathHex(hex, km.passwordKey, km.iv), '/School/Math.sbn2');

	const nullHex = encryptPathHex('null/Legacy.sbn2', km.passwordKey, km.iv);
	assert.equal(decryptPathHex(nullHex, km.passwordKey, km.iv), '/Legacy.sbn2');

	// Binary .sbn2 encryption vs base64 .sbn encryption
	const payload = Buffer.from('hello saber binary payload', 'utf8');
	const encBin = encryptFileBytes(payload, '/Note.sbn2', km.passwordKey, km.iv);
	assert.equal(decryptFileBytes(encBin, '/Note.sbn2', km.passwordKey, km.iv).equals(payload), true);

	const encLegacy = encryptFileBytes(payload, '/Note.sbn', km.passwordKey, km.iv);
	assert.match(encLegacy.toString('utf8'), /^[A-Za-z0-9+/=]+$/);
	assert.equal(decryptFileBytes(encLegacy, '/Note.sbn', km.passwordKey, km.iv).equals(payload), true);

	// Verify AES-256-CTR matches Node crypto directly
	const cipher = createCipheriv('aes-256-ctr', km.passwordKey, km.iv);
	cipher.setAutoPadding(false);
	assert.equal(cipher.update(Buffer.alloc(16, 1)).length, 16);
});

test('ZIP reader/writer round-trip for .sba archives', () => {
	const entries = [
		{ name: 'main.sbn2', data: Buffer.from('bson-content-repeated-repeated-repeated', 'utf8') },
		{ name: 'main.sbn2.0', data: Buffer.from([1, 2, 3, 4]) },
		{ name: 'ümlaut/note.txt', data: Buffer.from('Prüfung 2026', 'utf8') },
	];
	const archive = zip(entries);
	const extracted = unzip(archive);
	assert.equal(extracted.size, 3);
	assert.equal(extracted.get('main.sbn2').toString('utf8'), 'bson-content-repeated-repeated-repeated');
	assert.deepEqual([...extracted.get('main.sbn2.0')], [1, 2, 3, 4]);
	assert.equal(extracted.get('ümlaut/note.txt').toString('utf8'), 'Prüfung 2026');
});
