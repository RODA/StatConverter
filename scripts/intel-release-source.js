const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const repoDir = path.resolve(__dirname, '..');
const outputDir = path.join(repoDir, 'build', 'output');
const receiptPath = path.join(outputDir, '.intel-release-source.json');
const workflows = {
    DialogR: ['build.yml', 'build-macos.yml'],
    DialogQCA: ['build.yml', 'build-macos.yml'],
    StatConverter: ['build-binaries.yml', 'build-macos-intel.yml'],
    MetadataPublisher: ['build-binaries.yml', 'build-macos-intel.yml']
};
const publicationSteps = new Set([
    'Upload macOS artifact to release',
    'Publish macOS Intel assets to the staging release',
    'Publish assets to the macOS Intel staging release',
    'Upload macOS files to GitHub release',
    'Upload files to GitHub release'
]);

function intelFiles(files) {
    const zips = files.filter(file => file.endsWith('-x64-mac.zip'));
    const dmgs = files.filter(file => file.endsWith('_intel.dmg'));
    if (zips.length !== 1 || dmgs.length !== 1) {
        throw new Error('Expected one Intel macOS ZIP and one Intel DMG.');
    }
    return { zip: zips[0], dmg: dmgs[0] };
}

function sha256(file) {
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(1024 * 1024);
    try {
        let count;
        while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
            hash.update(buffer.subarray(0, count));
        }
        return hash.digest('hex');
    } finally {
        fs.closeSync(fd);
    }
}

function markerName(repo) {
    return `${repo.split('/')[1]}-intel-source.json`;
}

function record(directory) {
    const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env;
    if (!repo || !/^\d+$/.test(id) || !/^\d+$/.test(attempt)) {
        throw new Error('Missing GitHub Actions run identity.');
    }
    const { zip, dmg } = intelFiles(fs.readdirSync(directory).map(file => path.join(directory, file)));
    fs.writeFileSync(path.join(directory, markerName(repo)), JSON.stringify({
        repo,
        id,
        attempt: Number(attempt),
        zip: path.basename(zip),
        zipSha256: sha256(zip),
        dmg: path.basename(dmg),
        dmgSha256: sha256(dmg)
    }) + '\n');
}

function gh(args, options = {}) {
    return execFileSync('gh', args, { cwd: repoDir, encoding: 'utf8', ...options });
}

function codeDirectoryHash(application) {
    const result = spawnSync('codesign', ['-d', '--arch', 'x86_64', '--verbose=4', application], {
        encoding: 'utf8'
    });
    if (result.error || result.status !== 0) {
        throw new Error('Could not read the Intel app signature.');
    }
    const match = /^CDHash=([0-9a-f]{40})$/mi.exec(result.stderr);
    if (!match) throw new Error('The Intel app signature has no CDHash.');
    return match[1].toLowerCase();
}

function clearReceipt() {
    fs.rmSync(receiptPath, { force: true });
}

function rememberBuild({ repo, sourceRepo, sourceTag, application, zip, dmg }) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-release-source-'));
    const name = markerName(repo);
    try {
        // Releases from before provenance was added can still be fetched and published.
        const { assets } = JSON.parse(gh(['release', 'view', sourceTag, '--repo', sourceRepo, '--json', 'assets']));
        if (!assets.some(asset => asset.name === name)) return;
        gh(['release', 'download', sourceTag, '--repo', sourceRepo, '--dir', temporary, '--pattern', name]);
        const source = JSON.parse(fs.readFileSync(path.join(temporary, name), 'utf8'));
        if (source.repo.toLowerCase() !== repo.toLowerCase()
            || !/^\d+$/.test(source.id) || !Number.isSafeInteger(source.attempt)
            || source.zip !== path.basename(zip) || source.zipSha256 !== sha256(zip)
            || source.dmg !== path.basename(dmg) || source.dmgSha256 !== sha256(dmg)) {
            throw new Error('The release provenance does not match the fetched Intel files.');
        }
        source.cdhash = codeDirectoryHash(application);
        fs.writeFileSync(receiptPath, JSON.stringify(source) + '\n');
        console.log(`Recorded Intel source run ${source.repo}#${source.id}.`);
    } catch (error) {
        console.warn(`Intel run cleanup unavailable for this fetch: ${error.message}`);
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

function verifyIntelPublication({ source, releaseRepo, releaseTag, uploaded, appName }) {
    const { zip, dmg } = intelFiles(uploaded);
    const feed = uploaded.find(file => path.basename(file) === 'latest-x64-mac.yml');
    if (!feed || !uploaded.includes(zip + '.blockmap')) {
        throw new Error('This publication did not include the complete Intel release.');
    }

    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-release-check-'));
    try {
        execFileSync('ditto', ['-x', '-k', zip, temporary]);
        const application = path.join(temporary, appName);
        if (source.cdhash !== codeDirectoryHash(application)) {
            throw new Error('The published Intel app does not match the app that was fetched.');
        }
        for (const file of [application, dmg]) {
            execFileSync('xcrun', ['stapler', 'validate', file]);
        }
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }

    const release = JSON.parse(gh(['api', `repos/${releaseRepo}/releases/tags/${encodeURIComponent(releaseTag)}`]));
    const assets = JSON.parse(gh(['api', '--paginate', '--slurp',
        `repos/${releaseRepo}/releases/${release.id}/assets?per_page=100`
    ])).flat();
    if (release.draft || ![zip, dmg, feed, zip + '.blockmap'].every(file => assets.some(asset =>
        asset.name === path.basename(file)
        && asset.state === 'uploaded'
        && asset.digest === `sha256:${sha256(file)}`
    ))) {
        throw new Error('GitHub did not confirm the exact uploaded Intel assets.');
    }
}

function cleanPublishedRun({ repo, releaseRepo, releaseTag, uploaded, appName }) {
    if (!fs.existsSync(receiptPath)) return;
    let runUrl = repo;
    try {
        const source = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        if (source.repo.toLowerCase() !== repo.toLowerCase() || !/^\d+$/.test(source.id)) {
            throw new Error('Invalid Intel source run identity.');
        }
        const endpoint = `repos/${repo}/actions/runs/${source.id}`;
        runUrl = `https://github.com/${repo}/actions/runs/${source.id}`;
        const run = JSON.parse(gh(['api', endpoint]));
        const workflow = (run.path || '').split('@')[0];
        const allowedPaths = workflows[repo.split('/')[1]].map(file => '.github/workflows/' + file);
        if (run.status !== 'completed' || run.conclusion !== 'success'
            || run.run_attempt !== 1 || source.attempt !== run.run_attempt
            || !allowedPaths.includes(workflow)) {
            throw new Error('The source is not a first-attempt successful Intel release run.');
        }
        const jobs = JSON.parse(gh(['api', '--paginate', '--slurp',
            endpoint + '/attempts/1/jobs?per_page=100'
        ])).flatMap(page => page.jobs);
        if (!jobs.some(job => /^(?:macos(?:-intel)?|publish-release)$/.test(job.name)
            && job.conclusion === 'success'
            && job.steps.some(step => publicationSteps.has(step.name) && step.conclusion === 'success'))) {
            throw new Error('The source run has no successful Intel Release upload step.');
        }
        verifyIntelPublication({ source, releaseRepo, releaseTag, uploaded, appName });
        const latest = JSON.parse(gh(['api', endpoint]));
        if (latest.status !== 'completed' || latest.conclusion !== 'success' || latest.run_attempt !== source.attempt) {
            throw new Error('The source run changed while verifying the release.');
        }
        gh(['api', '--method', 'DELETE', endpoint]);
        clearReceipt();
        console.log(`Deleted published Intel source run ${runUrl} and its Actions artifacts.`);
    } catch (error) {
        console.warn(`Release published. Kept source run ${runUrl}: ${error.message}`);
    }
}

if (require.main === module) {
    record(process.argv[2]);
}

module.exports = { clearReceipt, rememberBuild, cleanPublishedRun };
