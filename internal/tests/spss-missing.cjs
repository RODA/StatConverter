const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

module.exports = async function checkSpssMissing(directory, backend, convertFile) {
    const input = path.join(directory, 'definitions.rds');
    await backend.evalRString(`local({
        d <- data.frame(id = 1:7, gaps = c(1,2,3,5,7,8,9), text = LETTERS[1:7],
            mixed = 1:7, valid = 1:7, validtxt = LETTERS[1:7])
        d$declared <- declared::declared(c(7,1,7,2,3,7,4), na_values = 7)
        attr(d$gaps, "na_values") <- c(1,3,7,9)
        attr(d$text, "na_values") <- c("A","B","D","E")
        attr(d$mixed, "na_range") <- c(2,4)
        attr(d$mixed, "na_values") <- c(1,7)
        attr(d$valid, "na_range") <- c(2,4)
        attr(d$valid, "na_values") <- c(3,7)
        attr(d$validtxt, "na_values") <- c("A","D","E")
        saveRDS(d, ${JSON.stringify(input)})
    })`);
    const unexpectedPrompt = () => { throw new Error('Unexpected overwrite prompt'); };
    for (const format of ['sav', 'zsav', 'por']) {
        const existing = path.join(directory, 'previous.' + format);
        fs.writeFileSync(existing, 'original output');
        for (const name of ['gaps', 'text', 'mixed']) {
            await assert.rejects(convertFile(input, existing,
                { subset: 'id >= 2, select = ' + name }, unexpectedPrompt),
                new RegExp("SPSS cannot preserve the user-missing definition for '" + name + "'"));
            assert.equal(fs.readFileSync(existing, 'utf8'), 'original output');
        }
        const output = path.join(directory, 'representable.' + format);
        await convertFile(input, output,
            { subset: 'id >= 2, select = c(id, valid, validtxt, declared)' }, unexpectedPrompt);
        execFileSync('Rscript', ['--vanilla', path.join(__dirname, 'readback-spss.R'), output], { stdio: 'inherit' });
    }
};
