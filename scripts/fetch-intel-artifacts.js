#!/usr/bin/env node
/**
 * Downloads the Intel macOS build so it can be notarized alongside the local Apple
 * Silicon one.
 *
 * The Intel lane runs on GitHub, so its artifacts and, more importantly, its unpacked
 * application exist only there. Stapling rebuilds the updater ZIP from the application,
 * so downloading the ZIP is not enough: it has to be expanded into the directory the
 * staple step looks in for an x64 build, which is `build/output/mac`.
 *
 * The source is the staging release, not the download release: the Intel build is
 * signed but not notarized until it has been through this machine.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { clearReceipt, rememberBuild } = require('./intel-release-source');

const { appBundleName, outputDir, productFileName, projectRoot } = require('./artifact-paths');

const { readChannel, verifyZip, verifyBundle } = require('./update-channel');

const sourceRepo = String(process.env.SC_PUBLISH_REPO || 'RODA/StatConverter').trim();
const sourceTag = String(process.env.SC_STAGING_TAG || 'macos-intel-staging').trim();
const appDir = path.join(outputDir, 'mac');

function fail(message) {
    throw new Error(message);
}

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: projectRoot, stdio: 'inherit', ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        fail(`${command} failed with exit code ${String(result.status)}.`);
    }
}

function requireGitHubCli() {
    const result = spawnSync('gh', ['--version'], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
        fail('The GitHub CLI (gh) is required. Install it and run `gh auth login`.');
    }
}

function requireStagingRelease() {
    const result = spawnSync('gh', ['release', 'view', sourceTag, '--repo', sourceRepo], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
        fail(
            `No ${sourceTag} release in ${sourceRepo}.\n`
            + 'Run the "build MacOS Intel" workflow first; it creates that release and '
            + 'uploads the signed Intel build to it.'
        );
    }
}

function fetchBuild() {
    fs.mkdirSync(outputDir, { recursive: true });
    const temporary = fs.mkdtempSync(path.join(outputDir, '.intel-'));
    const download = name => run('gh', ['release', 'download', sourceTag, '--repo', sourceRepo,
        '--dir', temporary, '--pattern', name]);
    try {
        download('latest-x64-mac.yml');
        const channel = readChannel(temporary, 'x64');
        const dmg = productFileName() + '_intel.dmg';
        download(path.basename(channel.zip));
        download(dmg);
        verifyZip(channel);
        const expanded = path.join(temporary, 'mac');
        run('ditto', ['-x', '-k', channel.zip, expanded]);
        verifyBundle(path.join(expanded, appBundleName()), 'x64');
        for (const file of [channel.zip, channel.metadata, path.join(temporary, dmg)]) {
            fs.renameSync(file, path.join(outputDir, path.basename(file)));
        }
        if (fs.existsSync(appDir)) fs.renameSync(appDir, path.join(temporary, 'previous-mac'));
        fs.renameSync(expanded, appDir);
        return { zip: path.join(outputDir, path.basename(channel.zip)), dmg: path.join(outputDir, dmg) };
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

function main() {
    if (process.platform !== 'darwin') {
        fail('The Intel macOS build can only be prepared for notarization on macOS.');
    }

    requireGitHubCli();
    clearReceipt();
    requireStagingRelease();
    const { zip, dmg } = fetchBuild();
    rememberBuild({
        repo: 'RODA/StatConverter',
        sourceRepo,
        sourceTag,
        application: path.join(appDir, appBundleName()),
        zip,
        dmg
    });

    console.log('');
    console.log('Both architectures are now present. Next: npm run submit, then npm run staple.');
}

try {
    main();
} catch (error) {
    console.error('[fetch-intel-artifacts] Failed.');
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
