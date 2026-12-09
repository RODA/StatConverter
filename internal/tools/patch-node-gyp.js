const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const nodeGyp = 'node_modules/node-gyp';
if (fs.existsSync(path.join(root, nodeGyp, 'lib/install.js'))) {
    const patch = fs.readFileSync(path.join(__dirname, 'node-gyp-tar-8.patch'), 'utf8');
    const options = { cwd: root, input: patch.replaceAll('\r\n', '\n') };
    const args = ['apply', '--directory=' + nodeGyp];
    const applied = spawnSync('git', [...args, '--reverse', '--check'], options);
    if (applied.status !== 0) {
        execFileSync('git', args, options);
    }
}
