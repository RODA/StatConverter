const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const yaml = require('js-yaml');
const { productName } = require('./artifact-paths');
const { getVersionInfo } = require('./version-info');

function sha512(file) {
    const hash = crypto.createHash('sha512');
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(1024 * 1024);
    try {
        let count;
        while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
        return hash.digest('base64');
    } finally {
        fs.closeSync(fd);
    }
}

function readChannel(directory, arch) {
    const metadata = path.join(directory, 'latest-' + arch + '-mac.yml');
    const channel = yaml.load(fs.readFileSync(metadata, 'utf8'));
    const version = getVersionInfo().normalizedVersion;
    const name = [productName(), version, arch, 'mac.zip'].join('-');
    const zips = channel.files?.filter(item => item?.url?.endsWith('.zip')) || [];
    const [entry] = zips;
    if (String(channel.version) !== version || zips.length !== 1 || entry.url !== name || !entry.sha512) {
        throw new Error('Expected ' + name + ' in ' + metadata);
    }
    return { metadata, zip: path.join(directory, name), entry };
}

function verifyZip(channel) {
    if (fs.statSync(channel.zip).size !== channel.entry.size || sha512(channel.zip) !== channel.entry.sha512) {
        throw new Error('Updater ZIP does not match its channel: ' + channel.zip);
    }
}

function verifyBundle(bundle, arch) {
    const plist = path.join(bundle, 'Contents', 'Info.plist');
    const value = key => execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim();
    if (value('CFBundleShortVersionString') !== getVersionInfo().normalizedVersion) {
        throw new Error('Unexpected application version in ' + bundle);
    }
    const binary = path.join(bundle, 'Contents', 'MacOS', value('CFBundleExecutable'));
    execFileSync('lipo', [binary, '-verify_arch', arch === 'x64' ? 'x86_64' : arch]);
}

module.exports = { sha512, readChannel, verifyZip, verifyBundle };
