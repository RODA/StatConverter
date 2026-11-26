const path = require('node:path');
const { execFileSync } = require('node:child_process');

function runtimeR(directory) {
    const binary = process.platform === 'win32' ? 'bin/Rscript.exe'
        : process.platform === 'darwin' ? 'bin/exec/R' : 'bin/R';
    return path.join(directory, binary);
}

function evaluate(directory, expression) {
    const lib = path.join(directory, 'library');
    const env = { ...process.env, R_HOME: directory, R_LIBS: lib, R_LIBS_USER: lib, R_LIBS_SITE: lib,
        PATH: path.join(directory, 'bin') + path.delimiter + process.env.PATH };
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = path.join(directory, 'lib') + ':' + (env.LD_LIBRARY_PATH || '');
    const args = process.platform === 'win32' ? ['--vanilla', '-'] : ['--vanilla', '--slave'];
    return execFileSync(runtimeR(directory), args,
        { env, input: expression + '\n', encoding: 'utf8', timeout: 60000 }).trim();
}

const conversionPackageCheck = `packageVersion("DDIwR") >= "0.24.2" && local({
    file <- tempfile(fileext = ".por")
    on.exit(unlink(file))
    DDIwR::convert(data.frame(answer = c(1, 2)), file)
    result <- DDIwR::convert(file)
    identical(names(result), "ANSWER") && identical(as.numeric(result[[1]]), c(1, 2))
})`;

function verifyRuntime(directory, arch = process.arch) {
    const packages = ['DDIwR', 'declared', 'admisc', 'readxl', 'writexl', 'tibble', 'jsonlite'];
    const expression = 'lib <- file.path(Sys.getenv("R_HOME"),"library"); stopifnot(' +
        'normalizePath(R.home()) == normalizePath(Sys.getenv("R_HOME")), ' +
        'all(vapply(c(' + packages.map(p => JSON.stringify(p)).join(',') +
        '), function(p) requireNamespace(p,quietly=TRUE) && normalizePath(dirname(find.package(p))) == normalizePath(lib),logical(1))), ' +
        conversionPackageCheck + '); cat(jsonlite::toJSON(list(version=as.character(packageVersion("DDIwR")), loaded=unname(vapply(getLoadedDLLs(),function(d) d[["path"]],character(1))))))';
    const { version, loaded } = JSON.parse(evaluate(directory, expression));
    if (process.platform === 'darwin') {
        const machine = arch === 'x64' ? 'x86_64' : arch;
        execFileSync('lipo', [runtimeR(directory), '-verify_arch', machine]);
        const files = new Set([runtimeR(directory), ...loaded.filter(Boolean)]);
        for (const file of files) {
            if (file === 'base') continue;
            const deps = execFileSync('otool', ['-arch', machine, '-L', file], { encoding: 'utf8' }).split('\n').slice(1);
            for (const entry of deps) {
                const library = entry.trim().split(' (compatibility version')[0];
                if (!library || library === path.basename(file) || library.startsWith('/usr/lib/') || library.startsWith('/System/Library/')) continue;
                let resolved;
                if (library.startsWith('@rpath/')) resolved = path.join(directory, 'lib', library.slice(7));
                if (library.startsWith('@loader_path/')) resolved = path.resolve(path.dirname(file), library.slice(13));
                if (library.startsWith('@executable_path/')) resolved = path.resolve(path.dirname(runtimeR(directory)), library.slice(17));
                if (!resolved || !resolved.startsWith(directory + path.sep)) throw new Error(file + ' depends on ' + library);
                files.add(resolved);
            }
        }
    }
    console.log('Verified bundled DDIwR ' + version[0] + ' in ' + directory);
}

// electron-builder verifies the exact staged resources before signing or distribution.
async function afterPack(context) {
    const resources = context.electronPlatformName === 'darwin'
        ? path.join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
        : path.join(context.appOutDir, 'resources');
    verifyRuntime(path.join(resources, 'R-runtime'), { 1: 'x64', 3: 'arm64' }[context.arch] || process.arch);
}

module.exports = afterPack;
module.exports.verifyRuntime = verifyRuntime;
module.exports.evaluate = evaluate;
module.exports.conversionPackageCheck = conversionPackageCheck;
