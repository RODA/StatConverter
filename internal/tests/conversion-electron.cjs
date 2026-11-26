// Exercise the renderer, IPC, destination dialog, native R writer and independent RDS readback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, dialog } = require('electron');
const resources = process.env.SC_TEST_RESOURCES;
const codeRoot = resources ? path.join(resources, 'app.asar') : path.resolve(__dirname, '../..');
if (resources) {
    Object.defineProperty(process, 'resourcesPath', { value: resources });
    Object.defineProperty(app, 'isPackaged', { value: true });
}
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'statconverter-test-'));
app.setPath('userData', path.join(temporary, 'profile'));
if (resources) {
    const { autoUpdater } = require(path.join(codeRoot, 'node_modules/electron-updater'));
    autoUpdater.checkForUpdates = async () => null;
}
app.disableHardwareAcceleration();
const backend = require(path.join(codeRoot, 'dist/modules/backend/embeddedR'));
const source = path.join(temporary, "study's data.sav");
const target = path.join(temporary, "study's data.rds");
let selectedSource = source;
const warnings = [];
const errors = [];
let replace = false;
let previousCsvChoice = 0;
const csvDialogs = [];
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedSource] });
dialog.showMessageBox = async (_win, options) => {
    if (options.type === 'warning') {
        warnings.push(options.detail);
        if (options.buttons.length === 3) {
            csvDialogs.push(options);
            return { response: previousCsvChoice };
        }
        return { response: replace ? 1 : 0 };
    }
    errors.push(options.message);
    return { response: 0 };
};

async function test() {
    const win = BrowserWindow.getAllWindows()[0];
    const js = code => win.webContents.executeJavaScript(code);
    async function until(predicate) {
        for (let n = 0; n < 250; n++) {
            if (await js(predicate)) return;
            await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw new Error('Timed out waiting for ' + predicate + ': ' + errors.join('\n'));
    }
    const click = id => js(`document.getElementById(${JSON.stringify(id)}).click()`);
    const change = (id, value) => js(`(() => {
        const el = document.getElementById(${JSON.stringify(id)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("change"));
    })()`);
    const finish = () => until('!document.body.inert');
    await until('document.getElementById("appVersion")?.textContent');
    if (resources) assert.ok(win.webContents.getURL().includes('app.asar/src/index.html'));
    await backend.evalRString(`local({d <- data.frame(id=1:3, grp=c("A","B","A"), secret=4:6);
        DDIwR::convert(d, to=${JSON.stringify(source)}); "ok"})`);
    if (resources) assert.equal(path.dirname(path.dirname(backend.getEmbeddedRscriptPath())), path.join(resources, 'R-runtime'));
    const choices = { sav: 'spss', zsav: 'zsav', por: 'por' };
    for (const [from, inputType] of Object.entries(choices)) {
        selectedSource = path.join(temporary, 'from-' + from + '.' + from);
        fs.copyFileSync(path.join(__dirname, 'fixtures', 'data.' + from), selectedSource);
        await change('inputType', inputType);
        await click('selectFileFrom');
        await finish();
        for (const [to, outputType] of Object.entries(choices)) {
            if (from === to) continue;
            await change('outputType', outputType);
            const expected = path.join(temporary, 'from-' + from + '.' + to);
            assert.equal(await js('document.getElementById("fileTo").value'), expected);
            dialog.showSaveDialog = async (_window, options) => {
                assert.equal(options.defaultPath, expected);
                assert.deepEqual(options.filters[0].extensions, [to]);
                return { canceled: false, filePath: expected };
            };
            await click('selectFileTo');
            await finish();
            await click('startConvert');
            await finish();
            assert.equal(errors.length, 0, errors.join('\n'));
            const bytes = fs.readFileSync(expected);
            if (to === 'por') assert.ok(bytes.includes(Buffer.from('SPSSPORT')));
            else assert.equal(bytes.toString('ascii', 0, 4), to === 'sav' ? '$FL2' : '$FL3');
        }
    }
    console.log('PASS all six SPSS input/output choices, save filters and file signatures');
    selectedSource = source;
    await change('inputType', 'spss');
    await change('outputType', 'r');
    await click('selectFileFrom');
    await until('!document.getElementById("startConvert").disabled');
    await js('document.querySelector("#variables input[value=secret]").click()');
    await click('recodeFALSE');
    await finish();
    await change('fileEncoding', 'windows-1252');
    await finish();
    assert.equal(await js('document.querySelector("#variables input[value=secret]").checked'), false);
    await click('startConvert');
    await finish();
    assert.equal(await backend.evalRString(`paste(names(readRDS(${JSON.stringify(target)})),collapse=",")`), 'id,grp');
    assert.equal(warnings.length, 0);

    const original = fs.readFileSync(target);
    await click('deselect-all-variables');
    await js('document.querySelector("#variables input[value=id]").click()');
    await js('document.getElementById("select_cases").value = "grp == \'A\'"');
    await click('startConvert');
    await finish();
    assert.deepEqual(warnings, [target]);
    assert.deepEqual(fs.readFileSync(target), original);
    replace = true;
    await click('startConvert');
    await finish();
    assert.deepEqual(warnings, [target, target]);
    assert.equal(await backend.evalRString(`local({d <- readRDS(${JSON.stringify(target)});
        paste(names(d), paste(d$id, collapse=","))})`), 'id 1,3');
    assert.deepEqual(errors, []);

    // An external CSV is an output in its own right, even if the XML is new.
    const companion = source.replace(/\.sav$/, '.csv');
    const xml = source.replace(/\.sav$/, '.xml');
    fs.writeFileSync(companion, 'original companion');
    await change('outputType', 'ddi');
    await js('document.getElementById("embedFALSE").click()');
    replace = false;
    await click('startConvert');
    await finish();
    assert.equal(warnings.at(-1), companion);
    assert.equal(fs.readFileSync(companion, 'utf8'), 'original companion');
    assert.equal(fs.existsSync(xml), false);
    replace = true;
    await click('startConvert');
    await finish();
    assert.equal(warnings.at(-1), companion);
    assert.equal(await backend.evalRString(`paste(names(DDIwR::convert(${JSON.stringify(xml)})),collapse=",")`), 'id');

    const { convertFile, previewSource } = require(path.join(codeRoot, 'dist/modules/conversion'));
    await click('select-all-variables');
    await click('startConvert');
    await finish();
    const externalXml = fs.readFileSync(xml);
    const externalCsv = fs.readFileSync(companion);
    assert.match(externalCsv.toString(), /secret/);
    await click('deselect-all-variables');
    await js('document.querySelector("#variables input[value=id]").click()');
    await click('embedTRUE');
    await click('startConvert');
    await finish();
    assert.deepEqual(csvDialogs.at(-1).buttons, ['Cancel', 'Replace and Keep CSV', 'Replace and Remove CSV']);
    assert.ok(csvDialogs.at(-1).detail.includes(companion));
    assert.deepEqual(fs.readFileSync(xml), externalXml);
    assert.deepEqual(fs.readFileSync(companion), externalCsv);
    previousCsvChoice = 1;
    await click('startConvert');
    await finish();
    assert.deepEqual(fs.readFileSync(companion), externalCsv);
    assert.equal(await backend.evalRString(`paste(names(DDIwR::convert(${JSON.stringify(xml)})),collapse=",")`), 'id');
    // With an already embedded XML, a same-stem CSV is independent.
    previousCsvChoice = 2;
    await click('startConvert');
    await finish();
    assert.equal(csvDialogs.length, 2);
    assert.deepEqual(fs.readFileSync(companion), externalCsv);
    const embeddedPreview = await previewSource(xml, {});
    fs.appendFileSync(companion, '\n');
    assert.equal(await convertFile(xml, path.join(temporary, 'embedded.rds'), {},
        () => { throw new Error('Unexpected prompt'); }, embeddedPreview.revision), true);

    fs.writeFileSync(xml, externalXml);
    fs.writeFileSync(companion, externalCsv);
    // A changed CSV invalidates its removal approval and restores the old XML.
    await assert.rejects(convertFile(source, xml, { embed: true }, async (_paths, csv) => {
        assert.equal(csv, companion);
        fs.appendFileSync(csv, '\n');
        return 'remove-csv';
    }), /destination changed/);
    assert.deepEqual(fs.readFileSync(xml), externalXml);
    assert.equal(fs.readFileSync(companion, 'utf8'), externalCsv.toString() + '\n');
    fs.writeFileSync(companion, externalCsv);
    const externalPreview = await previewSource(xml, {});
    fs.appendFileSync(companion, '\n');
    await assert.rejects(convertFile(xml, target, {}, () => { throw new Error('Unexpected overwrite prompt'); },
        externalPreview.revision), /source changed/);
    fs.writeFileSync(companion, externalCsv);
    await click('startConvert');
    await finish();
    assert.equal(csvDialogs.length, 3);
    assert.equal(fs.existsSync(companion), false);
    assert.equal(await backend.evalRString(`paste(names(DDIwR::convert(${JSON.stringify(xml)})),collapse=",")`), 'id');

    await assert.rejects(convertFile(source, target, {}, async () => {
        fs.writeFileSync(target, 'saved by another application');
        return true;
    }), /changed during conversion/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'saved by another application');
    await assert.rejects(convertFile(source, target, { subset: 'missing_column > 0' },
        () => { throw new Error('Unexpected overwrite prompt'); }), /missing_column/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'saved by another application');
    assert.ok(!fs.readdirSync(temporary).some(name => name.startsWith('.statconverter-')));

    selectedSource = path.join(temporary, 'invalid.sav');
    fs.writeFileSync(selectedSource, 'invalid test fixture');
    await click('selectFileFrom');
    await finish();
    assert.equal(errors.length, 1);
    assert.equal(await js('document.querySelectorAll("#variables input").length'), 0);
    assert.equal(await js('document.getElementById("startConvert").disabled'), true);

    selectedSource = path.join(temporary, 'second.rds');
    const sav = path.join(temporary, 'selected.SAV');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: sav });
    await backend.evalRString(`saveRDS(data.frame(id=1:3, private_note=4:6), ${JSON.stringify(selectedSource)})`);
    await change('inputType', 'r');
    await change('outputType', 'spss');
    await click('selectFileFrom');
    await finish();
    await click('selectFileTo');
    await finish();
    await js('document.getElementById("select_cases").value = ""');
    await js('document.querySelector("#variables input[value=private_note]").click()');
    await click('startConvert');
    await finish();
    assert.equal(await backend.evalRString(`paste(names(DDIwR::convert(${JSON.stringify(sav)})),collapse=",")`), 'id');
    assert.equal(errors.length, 1);
    // A reordered source must be previewed again, even with the same number of columns.
    const beforeReorder = fs.readFileSync(sav);
    const warningsBeforeReorder = warnings.length;
    await backend.evalRString(`saveRDS(data.frame(private_note=4:6,id=1:3), ${JSON.stringify(selectedSource)})`);
    await click('startConvert');
    await finish();
    assert.match(errors.at(-1), /source changed.*Reopen/i);
    assert.equal(await js('document.getElementById("startConvert").disabled'), true);
    assert.equal(warnings.length, warningsBeforeReorder);
    assert.deepEqual(fs.readFileSync(sav), beforeReorder);
    await click('selectFileFrom');
    await finish();
    assert.equal(await js('document.querySelector("#variables input").value'), 'private_note');

    // Copy the row-number example directly from the help and execute it.
    selectedSource = path.join(temporary, 'ages.rds');
    await backend.evalRString(`saveRDS(data.frame(id=1:105,age=rep(c(20,40,50),35)), ${JSON.stringify(selectedSource)})`);
    await click('selectFileFrom');
    await finish();
    const example = await js(`Array.from(document.querySelectorAll('#cases-selection-procedure span'))
        .find(span => span.textContent.includes('seq_along')).textContent`);
    assert.doesNotMatch(await js('document.getElementById("cases-selection-procedure").textContent'), /called "dataset"/);
    await js(`document.getElementById("select_cases").value = ${JSON.stringify(example)}`);
    await click('startConvert');
    await finish();
    const ages = path.join(temporary, 'ages.sav');
    assert.equal(await backend.evalRString(`local({ ids <- DDIwR::convert(${JSON.stringify(ages)})$id;
        identical(as.integer(ids), which(rep(c(FALSE, TRUE, TRUE), 35) & (1:105 <= 100))) })`), 'true');
    assert.equal(await backend.evalRString('nchar("' + 'a'.repeat(150000) + '")'), '150000');
    await assert.rejects(backend.evalRString('quit(save="no")'), /terminated/);
    assert.equal(await backend.evalRString('1 + 1'), '2');
    console.log('PASS settings preserve selection, source revisions, case-help example, DDI CSV retention/removal and rollback, overwrite protection and worker recovery');
}

require(path.join(codeRoot, 'dist/main'));
app.whenReady().then(async () => {
    let code = 0;
    try { await test(); } catch (error) { console.error(error); code = 1; }
    backend.shutdownEmbeddedR();
    app.exit(code);
}).catch(error => { console.error(error); app.exit(1); });
app.on('quit', () => {
    // Chromium can still hold its profile open on Windows until process exit.
    try { fs.rmSync(temporary, { recursive: true, force: true }); }
    catch (error) { if (process.platform !== 'win32') throw error; }
});
