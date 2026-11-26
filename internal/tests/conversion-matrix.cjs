// Use SC_R_RUNTIME_DIR to select the exact bundle, or --system for R on PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const resourcesArg = process.argv.indexOf('--resources');
const resources = resourcesArg === -1 ? null : path.resolve(process.argv[resourcesArg + 1]);
if (resources) {
    const asar = require('@electron/asar');
    const archive = path.join(resources, 'app.asar');
    for (const file of ['main', 'preload', 'library/formats', 'modules/appPaths',
        'modules/conversion', 'modules/backend/embeddedR']) {
        const name = 'dist/' + file + '.js';
        assert.deepEqual(asar.extractFile(archive, name), fs.readFileSync(path.join(root, name)), name);
    }
    process.resourcesPath = resources;
}
const electron = require.resolve('electron');
require.cache[electron] = { exports: { app: { isPackaged: Boolean(resources), getAppPath: () => root } } };
const paths = require('../../dist/modules/appPaths');
if (process.argv.includes('--system')) paths.resolveBundledRscriptPath = () => null;
const backend = require('../../dist/modules/backend/embeddedR');
const { previewSource, convertFile } = require('../../dist/modules/conversion');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'statconverter-matrix-'));
const results = [];
async function run() {
    await backend.initEmbeddedR();
    if (!process.argv.includes('--system')) {
        assert.equal(backend.getEmbeddedRscriptPath(), paths.resolveBundledRscriptPath(), 'Expected the bundled runtime');
        if (resources || process.env.SC_R_RUNTIME_DIR) {
            const runtime = resources ? path.join(resources, 'R-runtime') : path.resolve(process.env.SC_R_RUNTIME_DIR);
            assert.equal(path.dirname(path.dirname(backend.getEmbeddedRscriptPath())), runtime);
        }
    }
    console.log(backend.getEmbeddedRscriptPath(), await backend.evalRString('as.character(packageVersion("DDIwR"))'));
    for (const source of ['sav', 'zsav', 'por', 'dta', 'sas7bdat', 'xpt', 'xlsx', 'xml', 'rds']) {
        const input = path.join(__dirname, 'fixtures', 'data.' + source);
        const output = path.join(directory, source);
        fs.mkdirSync(output);
        let revision;
        try {
            const preview = await previewSource(input, {});
            revision = preview.revision;
            assert.deepEqual(preview.variables.map(v => v.name.toLowerCase()), source === 'por' ? ['answer'] : ['id', 'grp']);
        } catch (e) { console.error('Preview', source, e.message); process.exitCode = 1; }
        for (const target of ['sav', 'zsav', 'por', 'dta', 'xpt', 'xlsx', 'xml', 'rds']) {
            if (target === source) continue;
            const file = path.join(output, 'result.' + target);
            const options = { xmlang: 'en' };
            if (target === 'xpt') options.version = 5;
            if (target === 'dta') options.version = 14;
            try {
                await convertFile(input, file, options, () => { throw new Error('Unexpected overwrite'); }, revision);
                results.push({ source, target, file, error: '' });
            } catch (e) {
                assert.equal(fs.existsSync(file), false, 'Failed export published a file');
                results.push({ source, target, file, error: e.message.trim() });
            }
        }
    }
    assert.equal(results.length, 64);
    fs.writeFileSync(path.join(directory, 'results.json'), JSON.stringify(results));
    for (const format of ['rds', 'xml', 'dta']) {
        const intermediate = path.join(directory, 'missing.' + format);
        const output = path.join(directory, 'back-' + format + '.sav');
        const source = path.join(__dirname, 'fixtures', 'missing.sav');
        await convertFile(source, intermediate, {}, () => Promise.resolve(false));
        await convertFile(intermediate, output, {}, () => Promise.resolve(false));
    }
    // Produce the ZSAV and POR inputs from the labelled SAV fixture, then use
    // each file as an input in its own right with the default conversion options.
    const spss = { sav: path.join(__dirname, 'fixtures', 'missing.sav') };
    for (const target of ['zsav', 'por']) {
        spss[target] = path.join(directory, 'sav-to-' + target + '.' + target);
        await convertFile(spss.sav, spss[target], {}, () => { throw new Error('Unexpected overwrite'); });
    }
    for (const source of ['zsav', 'por']) {
        for (const target of Object.keys(spss).filter(type => type !== source)) {
            const file = path.join(directory, source + '-to-' + target + '.' + target);
            await convertFile(spss[source], file, {}, () => { throw new Error('Unexpected overwrite'); });
        }
    }
    const check = spawnSync('Rscript', ['--vanilla', path.join(__dirname, 'readback.R'), directory], { stdio: 'inherit' });
    if (check.error) throw check.error;
    if (check.status !== 0) process.exitCode = 1;
    await require('./spss-missing.cjs')(directory, backend, convertFile);
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
    backend.shutdownEmbeddedR();
    console.log('Results directory:', directory);
});
