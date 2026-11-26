const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inflateRawSync } = require('node:zlib');
const { appBuilderPath } = require('app-builder-bin');
const yaml = require('js-yaml');
const { readChannel, verifyZip, sha512 } = require('../../scripts/update-channel');
const { refreshMetadata } = require('../../scripts/refresh-update-metadata');
const { getVersionInfo } = require('../../scripts/version-info');
const { productName } = require('../../scripts/artifact-paths');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'statconverter-update-'));

try {
    const version = getVersionInfo().normalizedVersion;
    const zipName = productName() + '-' + version + '-x64-mac.zip';
    const zip = path.join(directory, zipName);
    const channel = path.join(directory, 'latest-x64-mac.yml');
    fs.writeFileSync(zip, 'fixture payload');
    const entry = { url: zipName, sha512: sha512(zip), size: fs.statSync(zip).size };
    const writeChannel = files => fs.writeFileSync(channel, yaml.dump({ version, files }));
    writeChannel([{ ...entry, url: 'previous-x64-mac.zip' }]);
    assert.throws(() => readChannel(directory, 'x64'), /Expected/);
    writeChannel([entry]);
    verifyZip(readChannel(directory, 'x64'));
    fs.writeFileSync(zip, 'changed payload');
    assert.throws(() => verifyZip(readChannel(directory, 'x64')), /does not match/);

    const name = productName() + '_intel.AppImage';
    const image = path.join(directory, name);
    fs.writeFileSync(image, Buffer.alloc(512 * 1024, 15));
    execFileSync(appBuilderPath, ['blockmap', '--input', image, '--compression', 'deflate']);
    const data = fs.readFileSync(image);
    const size = data.readUInt32BE(data.length - 4);
    const linux = path.join(directory, 'latest-x64-linux.yml');
    const old = 'previous.AppImage';
    fs.writeFileSync(linux, yaml.dump({ version, path: old, files: [{ url: old, blockMapSize: size }] }));
    refreshMetadata('linux', directory);
    const [updated] = yaml.load(fs.readFileSync(linux, 'utf8')).files;
    assert.equal(updated.url, name);
    assert.equal(updated.sha512, sha512(image));
    assert.equal(updated.size, data.length);
    const offset = updated.size - updated.blockMapSize - 4;
    const map = JSON.parse(inflateRawSync(data.subarray(offset, -4)));
    assert.ok(map.files[0].checksums.length);
    console.log('PASS current macOS updater selection, ZIP digest and Linux embedded block map');
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
